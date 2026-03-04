/**
 * backfill-instantly-cleaned-names.js — Update existing Instantly leads with cleaned_company_name.
 *
 * For leads already pushed to Instantly (outreach_status = queued_instantly, emailed, sent, etc.),
 * fetches their Instantly lead IDs and PATCHes custom_variables to add "Cleaned Company Name (imported)".
 *
 * No need to delete or re-push — updates existing leads in place.
 *
 * Usage: node src/backfill-instantly-cleaned-names.js
 *        node src/backfill-instantly-cleaned-names.js --limit 50
 *        node src/backfill-instantly-cleaned-names.js --dry-run
 *        node src/backfill-instantly-cleaned-names.js --all   # include every lead with email (catches 259)
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  INSTANTLY_API_KEY, INSTANTLY_CAMPAIGN_ID,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex,
} from './sheets-utils.js';

const INSTANTLY_BASE = 'https://api.instantly.ai';
const DELAY_MS = 400;
const BATCH_SIZE = 50; // Instantly leads/list max is 100, we use 50 to be safe with rate limits

const COL = buildColIndex(LEADS_HEADERS);
const CUSTOM_VAR = 'Cleaned Company Name (imported)';

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Fetch leads from Instantly by campaign + emails.
 * Returns Map<email, { id, ... }>.
 */
async function fetchInstantlyLeads(campaignId, emails) {
  const res = await fetch(`${INSTANTLY_BASE}/api/v2/leads/list`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
    },
    body: JSON.stringify({
      campaign: campaignId,
      contacts: emails,
      limit: Math.min(emails.length, 100),
    }),
  });

  if (res.status === 429) {
    warn('Instantly rate limited, waiting 30s...');
    await sleep(30000);
    return fetchInstantlyLeads(campaignId, emails);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instantly ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  const byEmail = new Map();
  for (const lead of data.items || []) {
    const email = (lead.email || '').toLowerCase().trim();
    if (email) byEmail.set(email, lead);
  }
  return byEmail;
}

/**
 * PATCH lead custom_variables.
 */
async function patchLeadCustomVars(leadId, customVars) {
  const res = await fetch(`${INSTANTLY_BASE}/api/v2/leads/${leadId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
    },
    body: JSON.stringify({ custom_variables: customVars }),
  });

  if (res.status === 429) {
    warn('Instantly rate limited, waiting 30s...');
    await sleep(30000);
    return patchLeadCustomVars(leadId, customVars);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Instantly PATCH ${res.status}: ${body.slice(0, 200)}`);
  }

  return res.json();
}

async function main() {
  if (!INSTANTLY_API_KEY) throw new Error('INSTANTLY_API_KEY not set in .env');
  if (!INSTANTLY_CAMPAIGN_ID) throw new Error('INSTANTLY_CAMPAIGN_ID not set in .env');
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;
  const dryRun = args.includes('--dry-run');

  log(`=== Backfill Instantly cleaned_company_name ${dryRun ? '(DRY RUN)' : ''} ===`);
  log(`Campaign: ${INSTANTLY_CAMPAIGN_ID}`);

  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);

  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);

  // Include all leads with email (--all) or only those with Instantly-like status
  const allStatuses = args.includes('--all');
  const statuses = allStatuses
    ? null // no filter
    : ['queued_instantly', 'emailed', 'sent', 'replied', 'meeting_booked', 'qualified', 'disqualified', 'verified', 'skipped_low_score', 'email_pending_verification'];
  const toUpdate = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const status = (row[COL['outreach_status']] || '').trim();
      const email = (row[COL['email']] || '').trim().toLowerCase();
      const companyName = (row[COL['company_name']] || '').trim();
      const cleaned = (row[COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
      const hasEmail = email.includes('@');
      const hasCleaned = !!cleaned;
      const statusOk = allStatuses || statuses.includes(status);
      return hasEmail && hasCleaned && statusOk;
    });

  if (allStatuses) log('Using --all: including every lead with email + company name');

  // Dedupe by email — keep first occurrence
  const seen = new Set();
  const deduped = toUpdate.filter(({ row }) => {
    const email = (row[COL['email']] || '').toLowerCase();
    if (seen.has(email)) return false;
    seen.add(email);
    return true;
  });

  const capped = deduped.slice(0, limit);
  log(`Leads to update (in Instantly): ${capped.length}${limit < Infinity ? ` (limit ${limit})` : ''}`);

  if (capped.length === 0) {
    log('Nothing to update.');
    return;
  }

  if (dryRun) {
    capped.slice(0, 10).forEach(({ row }, i) => {
      const email = row[COL['email']] || '';
      const cleaned = row[COL['cleaned_company_name']] || '';
      log(`  ${i + 1}. ${email} → "${cleaned.slice(0, 40)}"`);
    });
    if (capped.length > 10) log(`  ... and ${capped.length - 10} more`);
    log('Run without --dry-run to apply changes.');
    return;
  }

  let updated = 0;
  let notFound = 0;
  let errors = 0;

  for (let i = 0; i < capped.length; i += BATCH_SIZE) {
    const batch = capped.slice(i, i + BATCH_SIZE);
    const emails = batch.map(({ row }) => (row[COL['email']] || '').toLowerCase().trim()).filter(Boolean);

    const instantlyByEmail = await fetchInstantlyLeads(INSTANTLY_CAMPAIGN_ID, emails);
    log(`  Batch ${Math.floor(i / BATCH_SIZE) + 1}: fetched ${instantlyByEmail.size}/${emails.length} from Instantly`);

    for (const { row } of batch) {
      const email = (row[COL['email']] || '').toLowerCase().trim();
      const companyName = (row[COL['company_name']] || '').trim();
      const cleaned = (row[COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
      if (!cleaned) continue;

      const lead = instantlyByEmail.get(email);
      if (!lead) {
        notFound++;
        continue;
      }

      try {
        const existingPayload = lead.payload || {};
        const merged = { ...existingPayload, [CUSTOM_VAR]: cleaned };
        await patchLeadCustomVars(lead.id, merged);
        updated++;
        if (updated % 20 === 0) log(`  Updated ${updated}...`);
      } catch (e) {
        err(`  ${email}: ${e.message}`);
        errors++;
      }

      await sleep(DELAY_MS);
    }

    await sleep(500);
  }

  log(`\n=== Backfill Complete ===`);
  log(`Updated: ${updated} | Not found in campaign: ${notFound} | Errors: ${errors}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
