/**
 * verify.js — Domain MX check + Bouncer email verification.
 *
 * Phase 1: Free DNS MX lookup — skip domains with no mail server (saves Bouncer credits)
 * Phase 2: Bouncer GET /v1.1/email/verify — score each email concurrently
 *
 * Only leads with bouncer_score >= 70 get outreach_status = 'verified'.
 * Leads that fail Bouncer (score < 70) are moved to linkedin_only for LinkedIn campaigns.
 *
 * Usage:
 *   node src/verify.js              # all pending leads
 *   node src/verify.js --limit 20   # test on 20
 */

import 'dotenv/config';
import dns from 'dns/promises';
import {
  RECORDS_TAB, RECORDS_HEADERS,
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
  BOUNCER_API_KEY, BOUNCER_SCORE_THRESHOLD,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import { scoreLead } from './scoring.js';
import {
  initSheetsClient, ensureTab, getAllRows, appendRow,
  buildColIndex, colLetter, batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadStatus, closeDb } from './db.js';

/** Build linkedin_only row from leads row (for Bouncer-failed leads). */
function leadsRowToLinkedInOnlyRow(row, cleanedNameByRecordUid, bouncerNote = '') {
  const now = new Date().toISOString();
  const recordUid = (row[COL['record_uid']] || '').trim();
  const companyName = row[COL['company_name']] || '';
  const cleanedCompanyName = cleanedNameByRecordUid.get(recordUid) || cleanCompanyName(companyName);
  return LINKEDIN_ONLY_HEADERS.map(h => {
    switch (h) {
      case 'lead_id': return row[COL['lead_id']] || '';
      case 'record_uid': return row[COL['record_uid']] || '';
      case 'company_name': return row[COL['company_name']] || '';
      case 'first_name': return row[COL['first_name']] || '';
      case 'last_name': return row[COL['last_name']] || '';
      case 'title': return row[COL['title']] || '';
      case 'seniority': return row[COL['seniority']] || '';
      case 'linkedin_url': return row[COL['linkedin_url']] || '';
      case 'company_website': return row[COL['company_website']] || '';
      case 'company_linkedin': return row[COL['company_linkedin']] || '';
      case 'industry': return row[COL['industry']] || '';
      case 'fokusz_1': return row[COL['fokusz_1']] || '';
      case 'fokusz_2': return row[COL['fokusz_2']] || '';
      case 'fokusz_3': return row[COL['fokusz_3']] || '';
      case 'osszefoglalo': return row[COL['osszefoglalo']] || '';
      case 'apollo_person_id': return row[COL['apollo_person_id']] || '';
      case 'apollo_org_id': return row[COL['apollo_org_id']] || '';
      case 'linkedin_status': return '';
      case 'added_to_linkedin_at': return '';
      case 'notes': return bouncerNote;
      case 'created_at': return row[COL['created_at']] || now;
      case 'updated_at': return now;
      case 'cleaned_company_name': return cleanedCompanyName;
      default: return '';
    }
  });
}

const MIN_SCORE_FOR_OUTREACH = 70;
const MX_CONCURRENCY = 20;   // free DNS, run in parallel
const BOUNCER_CONCURRENCY = 5; // paid API, be gentle

const COL = buildColIndex(LEADS_HEADERS);
const REC_COL = buildColIndex(RECORDS_HEADERS);

function log(msg)  { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg)  { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── MX Check (free DNS, no credits) ──────────────────────────────────────────

async function checkMx(email) {
  if (!email?.includes('@')) return false;
  const domain = email.split('@')[1];
  try {
    const records = await dns.resolveMx(domain);
    return records?.length > 0;
  } catch {
    return false;
  }
}

// ── Bouncer single-email verify ───────────────────────────────────────────────

async function bouncerVerify(email, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const url = `https://api.usebouncer.com/v1.1/email/verify?${new URLSearchParams({ email })}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-api-key': BOUNCER_API_KEY,
        'Content-Type': 'application/json',
      },
    });

    if (res.status === 429) {
      warn(`Bouncer rate limited, waiting 60s...`);
      await sleep(60000);
      continue;
    }

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Bouncer ${res.status}: ${body.slice(0, 200)}`);
    }

    return res.json();
  }
  throw new Error(`Bouncer: max retries exceeded for ${email}`);
}

// ── Concurrent runner helper ──────────────────────────────────────────────────

async function runConcurrent(items, concurrency, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map(fn));
    results.push(...batchResults);
  }
  return results;
}

// ── Batch updates (reduces Sheets quota hits) ─────────────────────────────────

const BATCH_SIZE = 100; // max updates per batchUpdate call

function pushUpdate(updates, row, field, value) {
  const col = colLetter(COL[field] + 1);
  updates.push({ range: `${col}${row}`, values: [[String(value)]] });
}

async function flushBatch(sheets, updates) {
  while (updates.length > 0) {
    const chunk = updates.splice(0, BATCH_SIZE);
    await batchUpdateCells(sheets, LEADS_TAB, chunk);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  if (!BOUNCER_API_KEY) throw new Error('BOUNCER_API_KEY not set in .env');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;
  const includeLowScore = args.includes('--include-low-score');

  log(`=== Email Verification (min Bouncer score: ${MIN_SCORE_FOR_OUTREACH}, lead threshold: ${BOUNCER_SCORE_THRESHOLD}${includeLowScore ? ' | Including low-score' : ''}) ===`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);

  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);
  log(`Total leads in sheet: ${dataRows.length}`);
  const recordsRows = (await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length)).slice(1);
  const cleanedNameByRecordUid = new Map();
  for (const row of recordsRows) {
    const recordUid = (row[REC_COL['record_uid']] || '').trim();
    const companyName = row[REC_COL['beneficiary_name']] || '';
    if (!recordUid) continue;
    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
    cleanedNameByRecordUid.set(recordUid, cleaned);
  }

  // Process: has email, status 'new' or ('skipped_low_score' with --include-low-score)
  // Skip if already verified (bouncer_score present) — avoid re-verifying same email
  const toVerifyRaw = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const email = row[COL['email']] || '';
      const outreachStatus = (row[COL['outreach_status']] || '').trim();
      const bouncerScore = row[COL['bouncer_score']];
      if (!email.includes('@')) return false;
      if (bouncerScore !== undefined && bouncerScore !== '' && bouncerScore !== null) return false; // already verified
      if (outreachStatus === 'new') return true;
      if (includeLowScore && outreachStatus === 'skipped_low_score') return true;
      return false;
    })
    .slice(0, limit);

  // Dedupe by email — verify each unique email ONCE, then apply result to all rows with that email
  const emailToRows = new Map(); // email -> [{ row, sheetRowNum, leadId }]
  for (const item of toVerifyRaw) {
    const email = (item.row[COL['email']] || '').toLowerCase().trim();
    if (!emailToRows.has(email)) emailToRows.set(email, []);
    emailToRows.get(email).push(item);
  }
  const uniqueEmails = [...emailToRows.keys()];
  const dupesRemoved = toVerifyRaw.length - uniqueEmails.length;
  if (dupesRemoved > 0) log(`Email duplicates removed: ${dupesRemoved} (saves Bouncer credits)`);
  log(`Leads to verify: ${uniqueEmails.length} unique emails`);
  if (uniqueEmails.length === 0) { log('Nothing to verify.'); closeDb(); return; }

  // ── Phase 1: Free MX check ────────────────────────────────────────────────

  log('--- Phase 1: MX domain check (free DNS) ---');

  const mxResults = await runConcurrent(uniqueEmails, MX_CONCURRENCY, async (email) => {
    const hasMx = await checkMx(email);
    return { email, hasMx };
  });

  const mxByEmail = new Map(mxResults.map(r => [r.email, r.hasMx]));
  const mxUpdates = [];
  for (const [email, rows] of emailToRows) {
    const hasMx = mxByEmail.get(email);
    for (const { sheetRowNum } of rows) {
      pushUpdate(mxUpdates, sheetRowNum, 'domain_has_mx', hasMx ? 'true' : 'false');
    }
  }
  await flushBatch(sheets, mxUpdates);

  const mxPass = mxResults.filter(r => r.hasMx).length;
  log(`MX: ${mxPass} pass, ${mxResults.length - mxPass} fail — skipping failed domains (no Bouncer credit used)`);

  // ── Phase 2: Lead score filter (skip low-score before Bouncer) ────────────

  const mxPassedEmails = uniqueEmails.filter(email => mxByEmail.get(email));
  const withScores = mxPassedEmails.map(email => {
    const rows = emailToRows.get(email);
    const { row } = rows[0]; // use first row for score
    const recordScore = parseInt(row[COL['record_score']] || '50', 10);
    const existingLeadScore = row[COL['lead_score']];
    const leadData = {
      title: row[COL['title']],
      company_website: row[COL['company_website']],
      email: row[COL['email']],
    };
    const { score: leadScore } = scoreLead(leadData, recordScore);
    return { email, rows, leadScore: existingLeadScore ? parseInt(existingLeadScore, 10) : leadScore };
  });

  const toBouncerVerify = includeLowScore
    ? withScores
    : withScores.filter(({ leadScore }) => leadScore >= BOUNCER_SCORE_THRESHOLD);

  const skippedLowScore = withScores.length - toBouncerVerify.length;
  if (skippedLowScore > 0) {
    const skipUpdates = [];
    for (const { email, rows, leadScore } of withScores.filter(({ leadScore }) => leadScore < BOUNCER_SCORE_THRESHOLD)) {
      for (const { row, sheetRowNum } of rows) {
        pushUpdate(skipUpdates, sheetRowNum, 'lead_score', String(leadScore));
        pushUpdate(skipUpdates, sheetRowNum, 'outreach_status', 'skipped_low_score');
        const leadId = row[COL['lead_id']];
        if (leadId) updateLeadStatus(leadId, 'skipped_low_score');
      }
    }
    await flushBatch(sheets, skipUpdates);
    log(`Skipped ${skippedLowScore} leads with score < ${BOUNCER_SCORE_THRESHOLD} (no Bouncer credit used)`);
  }

  log(`--- Phase 3: Bouncer verification (${toBouncerVerify.length} emails) ---`);

  if (toBouncerVerify.length === 0) {
    log('No emails to verify (MX pass + score threshold).');
    closeDb();
    return;
  }

  let verified = 0, passedScore = 0, failed = 0;

  // Verify each unique email ONCE, then apply to all rows with that email
  const bouncerResults = await runConcurrent(
    toBouncerVerify,
    BOUNCER_CONCURRENCY,
    async ({ email, rows }) => {
      try {
        const r = await bouncerVerify(email);

        const score = r.score ?? 0;
        const status = r.status || 'unknown';
        const passes = score >= MIN_SCORE_FOR_OUTREACH;
        const newOutreachStatus = passes ? 'verified' : 'new';

        for (const { row } of rows) {
          const leadId = row[COL['lead_id']];
          if (passes && leadId) updateLeadStatus(leadId, 'verified');
        }

        const icon = passes ? '✓' : '✗';
        log(`  ${icon} ${email} — ${status} (score: ${score}) ${passes ? '→ verified' : '→ linkedin_only'}`);

        return { rows, score, status, passes, newOutreachStatus };
      } catch (e) {
        err(`  Bouncer failed for ${email}: ${e.message}`);
        return { rows, score: 0, status: 'error', passes: false, newOutreachStatus: 'new' };
      }
    }
  );

  const bouncerUpdates = [];
  const toMoveToLinkedIn = [];

  for (const r of bouncerResults) {
    if (r.passes) {
      for (const { sheetRowNum } of r.rows) {
        pushUpdate(bouncerUpdates, sheetRowNum, 'bouncer_status', r.status);
        pushUpdate(bouncerUpdates, sheetRowNum, 'bouncer_score', String(r.score));
        pushUpdate(bouncerUpdates, sheetRowNum, 'email_status', r.status);
        pushUpdate(bouncerUpdates, sheetRowNum, 'outreach_status', r.newOutreachStatus);
      }
    } else if (r.status === 'error') {
      // API/network error — do NOT move to linkedin_only; leave in leads for retry
      for (const { sheetRowNum } of r.rows) {
        pushUpdate(bouncerUpdates, sheetRowNum, 'bouncer_status', 'error');
        pushUpdate(bouncerUpdates, sheetRowNum, 'notes', 'Bouncer API error — retry later');
      }
    } else {
      // Bouncer returned score < threshold — move to linkedin_only
      for (const { row, sheetRowNum } of r.rows) {
        toMoveToLinkedIn.push({ row, sheetRowNum, score: r.score, status: r.status });
      }
    }
  }

  await flushBatch(sheets, bouncerUpdates);

  // Move Bouncer-failed leads to linkedin_only (for LinkedIn campaigns)
  if (toMoveToLinkedIn.length > 0) {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
    const leadsSheetId = meta.data.sheets.find(s => s.properties.title === LEADS_TAB)?.properties?.sheetId;
    if (leadsSheetId == null) throw new Error('Could not get leads sheet ID');

    for (const { row, sheetRowNum, score, status } of toMoveToLinkedIn) {
      const bouncerNote = `Bouncer failed (score: ${score}, ${status})`;
      const liRow = leadsRowToLinkedInOnlyRow(row, cleanedNameByRecordUid, bouncerNote);
      await appendRow(sheets, LINKEDIN_ONLY_TAB, liRow);
      const leadId = row[COL['lead_id']];
      if (leadId) updateLeadStatus(leadId, 'linkedin_only');
    }

    const deleteRequests = toMoveToLinkedIn
      .map(({ sheetRowNum }) => ({ sheetId: leadsSheetId, row: sheetRowNum }))
      .sort((a, b) => b.row - a.row)
      .map(({ sheetId, row }) => ({
        deleteDimension: {
          range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
        },
      }));

    await sheetsWriteWithRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: { requests: deleteRequests },
    }));
    log(`Moved ${toMoveToLinkedIn.length} Bouncer-failed leads to linkedin_only`);
  }

  for (const r of bouncerResults) {
    if (r.status === 'error') failed++;
    else if (r.passes) { verified++; passedScore++; }
    else verified++;
  }

  closeDb();

  log(`\n=== Verification Complete ===`);
  log(`Verified: ${verified} | Score >= ${MIN_SCORE_FOR_OUTREACH}: ${passedScore} | MX fail: ${mxResults.length - mxPass} | Errors: ${failed}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
