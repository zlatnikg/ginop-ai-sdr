# GINOP Scraper — Project Handoff

## What This Is

A lead generation pipeline that:
1. Scrapes Hungarian government grant data (GINOP_PLUSZ programme) from palyazat.gov.hu
2. Uses GPT to summarise each grant project into focus keywords (fokusz_1/2/3) and a Hungarian summary
3. Finds decision-makers at each granted company via Apollo.io
4. Verifies email addresses via Bouncer
5. Pushes verified leads to an Instantly.ai outreach campaign
6. Exports LinkedIn-only leads (no email found) as CSV for HeyReach

Everything syncs to a Google Sheet (source of truth) and is also tracked in a local SQLite DB.

---

## Project Structure

```
scraper/
├── src/
│   ├── config.js           — All tab names, headers, API key exports
│   ├── db.js               — SQLite helpers (records, leads, apollo_searches tables)
│   ├── sheets-utils.js     — Google Sheets helpers (read, write, retry logic)
│   ├── logger.js           — Simple timestamp logger
│   ├── index.js            — Playwright scraper entry point
│   ├── scraper.js          — Core Playwright scraping logic
│   ├── parser.js           — HTML → structured record parser
│   ├── discovery.js        — Discovers new grant call URLs
│   ├── enrich.js           — GPT enrichment (fokusz_1/2/3, osszefoglalo)
│   ├── apollo.js           — Apollo lead search (main pipeline step)
│   ├── verify.js           — MX check + Bouncer email verification
│   ├── instantly.js        — Push verified leads to Instantly campaign
│   ├── linkedin-export.js  — Export linkedin_only tab to HeyReach CSV
│   ├── pipeline.js         — Orchestrates all steps (legacy, not primary use)
│   └── dedupe-sheet.js     — One-off dedup utility
├── data/
│   └── scraper.db          — SQLite database (gitignored)
├── credentials/
│   └── service-account.json — Google service account key (gitignored)
├── .env                    — API keys (gitignored)
└── package.json
```

---

## Environment (.env)

```
GOOGLE_SHEET_ID=<id from sheet URL>
GOOGLE_SERVICE_ACCOUNT_KEY_PATH=./credentials/service-account.json
APOLLO_API_KEY=<apollo key>
BOUNCER_API_KEY=<bouncer key>
INSTANTLY_API_KEY=<instantly bearer token>
INSTANTLY_CAMPAIGN_ID=1a516eed-a45f-468e-85f0-e83f6117c6d9   ← GINOP campaign
```

---

## Google Sheet Structure

| Tab | Purpose |
|-----|---------|
| `records` | GINOP grant records; col E = beneficiary_name, col F = cleaned_company_name (for Apollo) |
| `leads` | Email outreach leads (has email → Instantly) |
| `linkedin_only` | LI-only leads (linkedin_url but no email → HeyReach) |
| `runs` | Scraper run history |

---

## npm Scripts

```bash
npm run leads:apollo       # Step 1: Find leads on Apollo (score threshold: APOLLO_SCORE_THRESHOLD)
npm run leads:verify       # Step 2: Verify emails (MX + Bouncer, lead threshold: BOUNCER_SCORE_THRESHOLD)
npm run leads:instantly    # Step 3: Push verified leads to Instantly (single campaign; segment tracked)
npm run leads:linkedin     # Step 4: Export linkedin_only to CSV for HeyReach

npm run metrics            # Commercial metrics dashboard (funnel + costs)
npm run start              # Run weekly scraper (Playwright)
npm run enrich             # Re-run GPT enrichment on records
npm run backfill:cleaned-names  # One-off: populate cleaned_company_name for all records
npm run audit:records           # Audit decision_date distribution in records tab
```

All scripts support `-- --limit N` for testing. Apollo supports `--decision-date-months 3` to process only companies funded in the last 3 months.

---

## Google Sheets Quota

Sheets API: **300 requests/min per project**, **60/min per user**. When exceeded, you get "Quota exceeded" and the code retries with backoff (15s, 30s, 45s, 60s). Not critical—requests eventually succeed. To reduce hits: verify.js uses batch updates; instantly.js does one write per lead. Use `--include-low-score` to process records/leads below score threshold.

---

## Campaign Segments (Instantly)

Segment is tracked in the leads sheet for future use. **Currently all leads go to the same campaign** (INSTANTLY_CAMPAIGN_ID). To route by segment later, set env vars:

| Segment ID | Name | Keywords (Hungarian) | Env var |
|------------|------|----------------------|---------|
| `default` | Default | (fallback) | `INSTANTLY_CAMPAIGN_ID` |
| `digital` | Digital/Software | digitális, szoftver, web, automatizál, AI, gépi tanulás, ERP, CRM, platform | `INSTANTLY_CAMPAIGN_DIGITAL` |
| `manufacturing` | Manufacturing | gyártás, gyártó, termelés, automatizál, folyamat | `INSTANTLY_CAMPAIGN_MANUFACTURING` |
| `retail` | Retail/Commerce | kereskedelmi, webshop, e-commerce, forgalmaz | `INSTANTLY_CAMPAIGN_RETAIL` |

---

## Apollo API Flow (3 Steps)

**IMPORTANT: This was hard-won. Do not deviate from this flow.**

```
Step 1 — POST /api/v1/mixed_companies/search
  Body: { q_organization_name: "<cleaned name>", organization_locations: ["Hungary"] }
  Returns: org object with website_url, id, linkedin_url

Step 2 — POST /api/v1/mixed_people/api_search         ← FREE, no credits
  Body: { q_organization_domains_list: ["domain.hu"], person_seniorities: [...] }
  Returns: people with id, first_name, title, has_email (last_name obfuscated)

Step 3 — POST /api/v1/people/bulk_match?reveal_personal_emails=true   ← COSTS 1 credit/person
  Body: { details: [{ id: "person_id" }] }
  Returns: full data — last_name, email, linkedin_url, seniority, departments
```

**Why this specific flow:**
- `/mixed_people/search` is **deprecated for API callers** (returns 422) — use `api_search` instead
- `/people/match` with `first_name + org_name` returns fake placeholder IDs with null data — useless
- Must use real person IDs from Step 2 in Step 3 to get actual data

**Company name cleaning** (before Step 1):
- Strip Hungarian legal suffixes: `Kft.`, `Zrt.`, `Bt.`, `Nyrt.` and their long forms
- Strip Hungarian business descriptors: `Kereskedelmi`, `Szolgáltató`, `Építőipari`, etc.
- Strip `és` conjunctions (use space-based regex, NOT `\b` — breaks with Unicode)
- Sort descriptors longest-first to avoid partial matches (e.g. "Cukrász" inside "Cukrászati")
- Try 3 fallback queries: cleaned full name → first 2 words → brand word only
- Always include `organization_locations: ["Hungary"]` — without it, you get wrong-country matches

**Lead routing after enrichment:**
- Has email → `leads` tab → Instantly
- Has `linkedin_url` but no email → `linkedin_only` tab → HeyReach
- Neither → skip

---

## Lead Scoring & Segmentation

**Record score (before Apollo):** Industry fit + grant size + fokusz quality. Below `APOLLO_SCORE_THRESHOLD` (default 40) → skipped, marked `skipped_low_score`. Use `--include-low-score` to process anyway.

**Lead score (before Bouncer):** Title confidence + domain quality + record score. Below `BOUNCER_SCORE_THRESHOLD` (default 50) → skipped. Use `--include-low-score` to verify anyway.

**Segmentation:** Leads are assigned a segment from fokusz + industry (default, digital, manufacturing, retail). Route to segment-specific Instantly campaigns via `INSTANTLY_CAMPAIGN_<SEGMENT>` env vars.

---

## Bouncer Email Verification

```
GET https://api.usebouncer.com/v1.1/email/verify?email=...
Headers: { "x-api-key": BOUNCER_API_KEY }
Returns: { status, score (0–100), reason, dns, domain, account }
```

- Phase 1: Free DNS MX check (concurrency 20) — drops dead domains before spending credits
- Phase 2: Bouncer (concurrency 5) — only on emails that passed MX
- Threshold: `score >= 70` → `outreach_status = 'verified'`
- **Do not use the batch endpoint** — use single-email GET, it works correctly

---

## Instantly API — KNOWN ISSUE (UNRESOLVED)

**The problem:** `POST /api/v2/leads` with `campaign_id` in the body is NOT attaching leads to the campaign. They appear in "All Leads" in the CRM but not in the specific sequence.

**What we know:**
- The endpoint returns `200 OK` regardless
- The `campaign` field on the created lead is `undefined`
- The GINOP campaign (`1a516eed...`) is confirmed to exist with sending accounts connected and `status: 2`
- The same code worked when campaign was `56bb443c` (Autoflow), suggesting the issue may be campaign-specific config or an API quirk
- Attempted: `POST /api/v2/leads/list` with campaign_id filter doesn't actually filter — returns all account leads

**What to investigate next:**
- Check if the correct field is `campaign_id` or just `campaign` in the POST body
- Try `POST /api/v2/campaigns/{campaign_id}/leads` (URL-based instead of body param)
- Check Instantly community/docs for the correct v2 lead creation + campaign assignment flow
- The 11 leads are currently in Instantly's "All Leads" (orphaned, no campaign) — need to move or re-push once fixed

**Current state:** 11 leads are pushed but orphaned (no campaign). The sheet marks them as `queued_instantly` but they're not in the sequence.

---

## Current Pipeline State (as of 2026-03-04)

| Stage | Count | Notes |
|-------|-------|-------|
| Records in sheet | 1213 | All enriched with fokusz/osszefoglalo |
| Apollo searched | 25 | Only 25 companies done so far |
| Email leads | 13 | In `leads` tab |
| LinkedIn-only | 12 | In `linkedin_only` tab |
| Bouncer verified | 11 | score ≥ 70 |
| Pushed to Instantly | 11 | But orphaned — not in campaign sequence (see above) |

**Apollo credit usage:** ~300+ credits burned during debugging. **Always test with `--limit 10` first.**

---

## Next Steps (in order)

1. **Fix Instantly campaign assignment** — figure out correct API call to attach leads to the GINOP campaign sequence
2. **Re-attach or re-push the 11 orphaned leads** once the API issue is solved
3. **Scale Apollo** — run `npm run leads:apollo -- --limit 100` to test, then scale to all ~1188 remaining companies
4. **Run verify.js** on all new email leads after scaling
5. **Run instantly.js** on all verified leads
6. **Export linkedin_only** to HeyReach CSV with `npm run leads:linkedin`

---

## Key Gotchas & Lessons Learned

1. **Apollo credits are expensive** — always `--limit 10` before any full run. `bulk_match` costs 1 credit per person.
2. **Hungary filter is mandatory** — `organization_locations: ["Hungary"]` on every org search. Without it, Apollo matches same-name companies in other countries.
3. **`\b` word boundary is broken with Hungarian Unicode** — use space-based patterns like `(?:^|\s)és(?:\s|$)` instead of `\bés\b`.
4. **Instantly campaign must have sending accounts connected** before leads can be attached. Even then, the API may not attach them correctly (see known issue above).
5. **Google Sheets quota** — handled via `sheetsWriteWithRetry` with exponential backoff. Don't remove this.
6. **SQLite is the dedup layer** — `apollo_searches` table prevents re-searching companies. `leads` table prevents duplicate lead rows. Both are checked before any API calls.
7. **`/mixed_people/search` is deprecated** — the error message from Apollo is "This endpoint is deprecated for API callers. Please use the new mixed_people/api_search endpoint".

---

## Running for the First Time in a New Environment

```bash
npm install
npx playwright install chromium   # for the scraper (not needed for lead pipeline)
# Add .env with all keys
# Add credentials/service-account.json
node src/apollo.js --limit 5      # test Apollo with 5 companies
node src/verify.js --limit 5      # test verification
node src/instantly.js --limit 3   # test push (fix campaign issue first!)
```
