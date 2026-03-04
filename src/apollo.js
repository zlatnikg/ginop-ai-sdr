/**
 * apollo.js — Search Apollo for contacts at GINOP-funded companies.
 *
 * For each company in the records tab:
 *   1. Search Apollo org by company name
 *   2. Find ALL people at org (org_id only; no domain fallback)
 *   3. Prioritize by title, enrich top N to get emails (costs credits)
 *   4. Write to leads tab + SQLite
 *
 * Usage:
 *   npm run leads:apollo                         # process all unprocessed companies
 *   npm run leads:apollo -- --limit 100          # first 100 newest
 *   npm run leads:apollo -- --re-search           # re-process already-searched companies
 *   npm run leads:apollo -- --re-search-no-leads  # re-try only "org found but no people" (with no filter)
 *   npm run leads:apollo -- --decision-date-months 3  # only companies funded in last 3 months
 *   npm run leads:apollo -- --newest 300  # only consider newest N companies by decision_date
 *   npm run leads:apollo -- --newest 300 --no-website --re-search  # 300 newest with no website, re-run Apollo
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
  LEADS_TAB, LEADS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
  APOLLO_API_KEY, APOLLO_SCORE_THRESHOLD,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import { normalizeWebsite } from './website-scraper.js';
import { scoreRecord, scoreLead, assignSegment } from './scoring.js';
import {
  initSheetsClient, ensureTab, getAllRows, appendRow, buildColIndex,
  colLetter, updateCells, batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';
import {
  initDb, initLeadsTable, checkLeadExists, personExistsAsLead, upsertLead,
  isRecordApolloSearched, isRecordSkippedLowScore, markApolloSearched, computeHash, closeDb,
  getRecordUidsWithNoLeads, getLeadCountForRecord,
} from './db.js';

const APOLLO_BASE = 'https://api.apollo.io';
const DELAY_MS = 2000;
// No seniority/role filter — search ALL people at org
const MAX_PEOPLE_PER_ORG = 5; // top contacts per company (email + LinkedIn-only)

const REC_COL = buildColIndex(RECORDS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function updateRecordsAfterApollo(sheets, recordUid, sheetRowNum, apolloStatus) {
  const count = getLeadCountForRecord(recordUid);
  const updates = [
    { range: `${colLetter(REC_COL['contacts_found'] + 1)}${sheetRowNum}`, values: [[String(count)]] },
    { range: `${colLetter(REC_COL['apollo_status'] + 1)}${sheetRowNum}`, values: [[apolloStatus]] },
  ];
  await sheetsWriteWithRetry(() => batchUpdateCells(sheets, RECORDS_TAB, updates));
}

// ── Apollo API ────────────────────────────────────────────────────────────────

async function apolloFetch(endpoint, body, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(`${APOLLO_BASE}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': APOLLO_API_KEY,
      },
      body: JSON.stringify(body),
    });

    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get('retry-after') || '60', 10);
      warn(`Apollo rate limited. Waiting ${retryAfter}s...`);
      await sleep(retryAfter * 1000);
      continue;
    }

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`Apollo ${res.status} on ${endpoint}: ${errBody.slice(0, 200)}`);
    }

    return res.json();
  }
  throw new Error(`Apollo: max retries exceeded on ${endpoint}`);
}

async function searchOrganization(companyName, cleanedFromSheet = null) {
  // Single API call with cleaned name only — no retries to avoid credit waste
  const cleaned = (cleanedFromSheet && cleanedFromSheet.trim()) || cleanCompanyName(companyName) || companyName;
  log(`  Search: "${cleaned}"`);

  const data = await apolloFetch('/api/v1/mixed_companies/search', {
    q_organization_name: cleaned,
    organization_locations: ['Hungary'],
    page: 1,
    per_page: 3,
  });

  // One attempt only — no shorter/brand retries
  if (data.organizations?.length > 0) return { org: data.organizations[0], query: cleaned };
  return { org: null, query: cleaned };
}

async function searchPeopleAtOrg(orgId) {
  // Search by org ID only (more reliable than website/domain).
  // Free endpoint (api_search) gives id, first_name, title, has_email.
  // Last name is obfuscated; full data comes from bulk_match enrichment.
  if (!orgId) return [];
  const byOrgId = await apolloFetch('/api/v1/mixed_people/api_search', {
    organization_ids: [orgId],
    page: 1,
    per_page: 25,
  });
  return byOrgId.people || [];
}

async function bulkEnrichPeople(people) {
  // Bulk match by person ID — returns full data: last_name, email, title,
  // seniority, linkedin_url, departments. Costs 1 credit per person revealed.
  const details = people.map(p => ({ id: p.id }));
  const data = await apolloFetch(
    '/api/v1/people/bulk_match?reveal_personal_emails=true&reveal_phone_number=false',
    { details },
  );
  return data.matches || [];
}

// ── Priority scoring ──────────────────────────────────────────────────────────

function scorePerson(person) {
  // Rank by title/seniority signals, but do not filter people out by these fields.
  const title = (person.title || '').toLowerCase();
  const seniority = (person.seniority || '').toLowerCase();
  let score = 0;
  if (/\b(ceo|cto|cfo|coo|cmo|founder|owner|tulajdonos|ügyvezető)\b/.test(title)) score = 5;
  else if (/\b(vp|vice president)\b/.test(title)) score = 4;
  else if (/\b(director|igazgató|head)\b/.test(title)) score = 3;
  else if (/\b(manager|vezető|lead)\b/.test(title)) score = 2;
  else if (/\b(senior|sr\.)\b/.test(title)) score = 1;

  if (/\b(c_suite|c-level|owner|founder|partner|president|vp|head)\b/.test(seniority)) score += 3;
  else if (/\b(director)\b/.test(seniority)) score += 2;
  else if (/\b(manager)\b/.test(seniority)) score += 1;

  // Prefer people with email available (has_email from free search)
  if (person.has_email) score += 1;
  return score;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  if (!APOLLO_API_KEY) throw new Error('APOLLO_API_KEY not set in .env');
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;
  const monthsIdx = args.indexOf('--decision-date-months');
  const decisionDateMonths = monthsIdx !== -1 ? parseInt(args[monthsIdx + 1], 10) : null;
  const newestIdx = args.indexOf('--newest');
  const newestN = newestIdx !== -1 ? parseInt(args[newestIdx + 1], 10) : null;
  const includeLowScore = args.includes('--include-low-score');
  const reSearch = args.includes('--re-search');
  const reSearchNoLeads = args.includes('--re-search-no-leads');
  const noWebsite = args.includes('--no-website');

  const maxPeople = MAX_PEOPLE_PER_ORG;
  const dateCutoff = decisionDateMonths
    ? new Date(Date.now() - decisionDateMonths * 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : null;
  log('=== Apollo Lead Search ===');
  log(`Limit: ${limit === Infinity ? 'all' : limit} | People: all (top ${maxPeople}) | Re-search: ${reSearch} | Re-search no-leads: ${reSearchNoLeads}${decisionDateMonths ? ` | Decision date: last ${decisionDateMonths} months` : ''}${newestN ? ` | Newest: ${newestN}` : ''}${noWebsite ? ' | No-website only' : ''}${includeLowScore ? ' | Including low-score' : ''}`);

  // Init
  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);
  log('Sheets + DB initialized');

  // Read records (sorted by decision_date desc = newest first in the sheet)
  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1); // skip header
  log(`Total companies in records: ${dataRows.length}`);

  // Filter: not searched (unless --re-search), or no-leads to re-try (--re-search-no-leads)
  const noLeadRecordUids = reSearchNoLeads ? getRecordUidsWithNoLeads() : [];
  let pool = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .sort((a, b) => {
      const dateA = a.row[REC_COL['decision_date']] || '';
      const dateB = b.row[REC_COL['decision_date']] || '';
      return dateB.localeCompare(dateA); // newest first
    });
  if (newestN) pool = pool.slice(0, newestN);
  const toProcess = pool
    .filter(({ row }) => {
      const uid = row[REC_COL['record_uid']] || '';
      if (!uid) return false;
      if (dateCutoff) {
        const decisionDate = row[REC_COL['decision_date']] || '';
        if (decisionDate < dateCutoff) return false;
      }
      if (noWebsite) {
        const website = (row[REC_COL['company_website']] || '').trim();
        if (website) return false; // skip companies that already have a website
      }
      if (reSearch) return true; // re-process all previously searched
      if (reSearchNoLeads && noLeadRecordUids.includes(uid)) return true; // re-try org found but no people
      if (!isRecordApolloSearched(uid)) return true;
      if (includeLowScore && isRecordSkippedLowScore(uid)) return true;
      return false;
    })
    .slice(0, limit);

  log(`Companies to search: ${toProcess.length}`);

  let stats = { searched: 0, found: 0, notFound: 0, leads: 0, skipped: 0, errors: 0 };

  for (let i = 0; i < toProcess.length; i++) {
    const { row } = toProcess[i];
    const recordUid = row[REC_COL['record_uid']];
    const companyName = row[REC_COL['beneficiary_name']] || '';
    const cleanedName = row[REC_COL['cleaned_company_name']] || '';
    const fokusz1 = row[REC_COL['fokusz_1']] || '';
    const fokusz2 = row[REC_COL['fokusz_2']] || '';
    const fokusz3 = row[REC_COL['fokusz_3']] || '';
    const osszefoglalo = row[REC_COL['osszefoglalo']] || '';

    // Score record before spend — skip if below threshold
    const record = {
      economic_activity: row[REC_COL['economic_activity']],
      fokusz_1: fokusz1, fokusz_2: fokusz2, fokusz_3: fokusz3,
      awarded_amount_huf: row[REC_COL['awarded_amount_huf']],
      contract_awarded_amount_huf: row[REC_COL['contract_awarded_amount_huf']],
    };
    const { score: recordScore } = scoreRecord(record);
    if (!includeLowScore && recordScore < APOLLO_SCORE_THRESHOLD) {
      markApolloSearched(recordUid, 'skipped_low_score', null, 0, '', recordScore);
      await updateRecordsAfterApollo(sheets, recordUid, toProcess[i].sheetRowNum, 'skipped_low_score');
      stats.skipped++;
      log(`○ [${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} — score ${recordScore} < ${APOLLO_SCORE_THRESHOLD}, skipped`);
      await sleep(200);
      continue;
    }

    try {
      // Step 1: Search org (use cleaned_company_name from sheet when available)
      const { org, query } = await searchOrganization(companyName, cleanedName);

      if (!org) {
        markApolloSearched(recordUid, 'not_found', null, 0, query, recordScore);
        await updateRecordsAfterApollo(sheets, recordUid, toProcess[i].sheetRowNum, 'not_found');
        stats.notFound++;
        log(`✗ [${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} — not found in Apollo`);
        await sleep(DELAY_MS);
        continue;
      }

      // Update records tab with company_website from Apollo (only valid URLs)
      const websiteUrl = normalizeWebsite(org.website_url || '');
      if (websiteUrl) {
        const sheetRowNum = toProcess[i].sheetRowNum;
        const websiteCol = colLetter(REC_COL['company_website'] + 1);
        await sheetsWriteWithRetry(() => updateCells(sheets, RECORDS_TAB, `${websiteCol}${sheetRowNum}`, [[websiteUrl]]));
      }

      // Step 2: Find people at org by Apollo org_id only
      await sleep(500);
      const people = await searchPeopleAtOrg(org.id);

      if (people.length === 0) {
        markApolloSearched(recordUid, 'no_people', org.id, 0, query, recordScore);
        await updateRecordsAfterApollo(sheets, recordUid, toProcess[i].sheetRowNum, 'no_people');
        stats.found++;
        log(`○ [${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} — org found but no people (search: org_id)`);
        await sleep(DELAY_MS);
        continue;
      }

      // Step 3: Prioritize by title and enrich top N (needed for email + LinkedIn-only flows).
      // Efficiency: skip IDs already saved for this record; also skip if person already a lead for any org (dedup).
      const ranked = people
        .sort((a, b) => scorePerson(b) - scorePerson(a))
        .filter(p => !checkLeadExists(`${recordUid}_${p.id}`) && !personExistsAsLead(p.id))
        .slice(0, maxPeople);

      if (ranked.length === 0) {
        markApolloSearched(recordUid, 'found', org.id, 0, query, recordScore);
        await updateRecordsAfterApollo(sheets, recordUid, toProcess[i].sheetRowNum, 'found');
        stats.found++;
        stats.searched++;
        log(`○ [${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} — no new people to enrich`);
        await sleep(DELAY_MS);
        continue;
      }

      // Step 4: Bulk enrich selected people
      await sleep(800);
      let enrichedPeople;
      try {
        enrichedPeople = await bulkEnrichPeople(ranked);
      } catch (e) {
        err(`  Bulk enrich failed for ${companyName.slice(0, 40)}: ${e.message}`);
        stats.errors++;
        await sleep(DELAY_MS);
        continue;
      }

      let leadsForCompany = 0;
      let liOnlyForCompany = 0;
      for (const enriched of enrichedPeople) {
        try {
          const leadId = `${recordUid}_${enriched.id}`;
          if (checkLeadExists(leadId) || personExistsAsLead(enriched.id)) continue;

          const now = new Date().toISOString();
          const hasEmail = !!enriched.email;
          const hasLinkedin = !!enriched.linkedin_url;

          if (hasEmail) {
            const leadData = {
              title: enriched.title,
              company_website: org.website_url,
              email: enriched.email,
              fokusz_1: fokusz1, fokusz_2: fokusz2, fokusz_3: fokusz3,
              industry: org.industry,
            };
            const { score: leadScore } = scoreLead(leadData, recordScore);
            const segment = assignSegment({ ...leadData, economic_activity: row[REC_COL['economic_activity']] });

            // → leads tab (email outreach pipeline)
            const leadRow = LEADS_HEADERS.map(h => {
              switch (h) {
                case 'lead_id': return leadId;
                case 'record_uid': return recordUid;
                case 'company_name': return companyName;
                case 'first_name': return enriched.first_name || '';
                case 'last_name': return enriched.last_name || '';
                case 'email': return enriched.email || '';
                case 'email_status': return 'pending';
                case 'title': return enriched.title || '';
                case 'seniority': return enriched.seniority || '';
                case 'department': return (enriched.departments || []).join(', ');
                case 'linkedin_url': return enriched.linkedin_url || '';
                case 'company_website': return org.website_url || '';
                case 'company_linkedin': return org.linkedin_url || '';
                case 'company_hq': return [org.city, org.country].filter(Boolean).join(', ');
                case 'industry': return org.industry || '';
                case 'fokusz_1': return fokusz1;
                case 'fokusz_2': return fokusz2;
                case 'fokusz_3': return fokusz3;
                case 'osszefoglalo': return osszefoglalo;
                case 'apollo_person_id': return enriched.id || '';
                case 'apollo_org_id': return org.id || '';
                case 'source': return 'apollo';
                case 'record_score': return String(recordScore);
                case 'lead_score': return String(leadScore);
                case 'segment': return segment;
                case 'cleaned_company_name': return (cleanedName || '').trim() || cleanCompanyName(companyName);
                case 'outreach_status': return 'new';
                case 'created_at': return now;
                case 'updated_at': return now;
                default: return '';
              }
            });
            await appendRow(sheets, LEADS_TAB, leadRow);
            leadsForCompany++;
            stats.leads++;
          } else if (hasLinkedin) {
            // → linkedin_only tab (LI campaign only, no email)
            const liRow = LINKEDIN_ONLY_HEADERS.map(h => {
              switch (h) {
                case 'lead_id': return leadId;
                case 'record_uid': return recordUid;
                case 'company_name': return companyName;
                case 'first_name': return enriched.first_name || '';
                case 'last_name': return enriched.last_name || '';
                case 'title': return enriched.title || '';
                case 'seniority': return enriched.seniority || '';
                case 'linkedin_url': return enriched.linkedin_url || '';
                case 'company_website': return org.website_url || '';
                case 'company_linkedin': return org.linkedin_url || '';
                case 'industry': return org.industry || '';
                case 'fokusz_1': return fokusz1;
                case 'fokusz_2': return fokusz2;
                case 'fokusz_3': return fokusz3;
                case 'osszefoglalo': return osszefoglalo;
                case 'apollo_person_id': return enriched.id || '';
                case 'apollo_org_id': return org.id || '';
                case 'created_at': return now;
                case 'updated_at': return now;
                case 'cleaned_company_name': return (cleanedName || '').trim() || cleanCompanyName(companyName);
                default: return '';
              }
            });
            await appendRow(sheets, LINKEDIN_ONLY_TAB, liRow);
            liOnlyForCompany++;
            stats.linkedinOnly = (stats.linkedinOnly || 0) + 1;
          }
          // Skip people with neither email nor linkedin

          upsertLead({
            lead_id: leadId,
            record_uid: recordUid,
            company_name: companyName || '',
            cleaned_company_name: (cleanedName || '').trim() || cleanCompanyName(companyName),
            apollo_person_id: enriched.id || '',
            email: enriched.email || '',
            data_hash: computeHash({ ...enriched, recordUid }),
            outreach_status: hasEmail ? 'new' : 'linkedin_only',
          });

        } catch (e) {
          err(`  Lead write failed for ${enriched.first_name} ${enriched.last_name}: ${e.message}`);
          stats.errors++;
        }
      }

      markApolloSearched(recordUid, 'found', org.id, leadsForCompany + liOnlyForCompany, query, recordScore);
      await updateRecordsAfterApollo(sheets, recordUid, toProcess[i].sheetRowNum, 'found');
      stats.found++;
      stats.searched++;
      log(`✓ [${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} — ${leadsForCompany} email leads, ${liOnlyForCompany} LI-only (search: org_id)`);

    } catch (e) {
      err(`Failed on ${companyName}: ${e.message}`);
      stats.errors++;
    }

    await sleep(DELAY_MS);

    // Progress every 10
    if ((i + 1) % 10 === 0) {
      log(`--- Progress: ${i + 1}/${toProcess.length} | found: ${stats.found} | not_found: ${stats.notFound} | leads: ${stats.leads} ---`);
    }
  }

  closeDb();

  log(`\n=== Apollo Search Complete ===`);
  log(`Searched: ${stats.searched + stats.notFound} | Found: ${stats.found} | Not found: ${stats.notFound} | Skipped (low score): ${stats.skipped}`);
  log(`Email leads: ${stats.leads} | LinkedIn-only: ${stats.linkedinOnly || 0} | Errors: ${stats.errors}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
