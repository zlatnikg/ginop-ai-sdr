/**
 * sync-instantly-missing-cleaned-names.js — Find Instantly leads missing cleaned_company_name,
 * log them to the leads sheet with full details, then update them in Instantly.
 *
 * 1. Fetches ALL leads from the Instantly campaign (paginated)
 * 2. Identifies leads that don't have "Cleaned Company Name (imported)" in payload
 * 3. For each: gets cleaned_company_name (from sheet by email, or cleanCompanyName(company_name))
 * 4. Appends the lead to the leads sheet with all details
 * 5. PATCHes the lead in Instantly with the cleaned_company_name
 *
 * Usage: node src/sync-instantly-missing-cleaned-names.js
 *        node src/sync-instantly-missing-cleaned-names.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  INSTANTLY_API_KEY, INSTANTLY_CAMPAIGN_ID,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import { execSync } from 'child_process';
import {
  initSheetsClient, ensureTab, getAllRows, appendRow, buildColIndex,
} from './sheets-utils.js';

const INSTANTLY_BASE = 'https://api.instantly.ai';
const DELAY_MS = 400;
const PAGE_SIZE = 100;

const COL = buildColIndex(LEADS_HEADERS);
const CUSTOM_VAR = 'Cleaned Company Name (imported)';

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Fetch all leads from Instantly campaign (paginated).
 */
async function fetchAllInstantlyLeads(campaignId) {
  const all = [];
  let startingAfter = undefined;

  while (true) {
    const body = {
      campaign: campaignId,
      limit: PAGE_SIZE,
    };
    if (startingAfter) body.starting_after = startingAfter;

    const res = await fetch(`${INSTANTLY_BASE}/api/v2/leads/list`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
      },
      body: JSON.stringify(body),
    });

    if (res.status === 429) {
      warn('Instantly rate limited, waiting 30s...');
      await sleep(30000);
      continue;
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Instantly ${res.status}: ${text.slice(0, 300)}`);
    }

    const data = await res.json();
    const items = data.items || [];
    all.push(...items);

    if (items.length < PAGE_SIZE) break;
    startingAfter = items[items.length - 1].id;
    log(`  Fetched ${all.length} leads so far...`);
    await sleep(300);
  }

  return all;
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

/**
 * Build a leads sheet row from Instantly lead data.
 */
function instantlyLeadToSheetRow(lead, cleanedCompanyName) {
  const now = new Date().toISOString();
  const payload = lead.payload || {};
  const leadId = `instantly_${lead.id}`;

  return LEADS_HEADERS.map(h => {
    switch (h) {
      case 'lead_id': return leadId;
      case 'record_uid': return '';
      case 'company_name': return lead.company_name || '';
      case 'first_name': return lead.first_name || '';
      case 'last_name': return lead.last_name || '';
      case 'email': return lead.email || '';
      case 'email_status': return 'pending';
      case 'title': return payload.job_title || payload.title || '';
      case 'seniority': return '';
      case 'department': return '';
      case 'linkedin_url': return payload.linkedin || '';
      case 'company_website': return lead.website || payload.website || '';
      case 'company_linkedin': return payload['Company LinkedIn (imported)'] || '';
      case 'company_hq': return payload.location || '';
      case 'industry': return payload['Industry (imported)'] || '';
      case 'fokusz_1': return payload['Fokusz 1 (imported)'] || '';
      case 'fokusz_2': return payload['Fokusz 2 (imported)'] || '';
      case 'fokusz_3': return payload['Fokusz 3 (imported)'] || '';
      case 'osszefoglalo': return payload['Osszefoglalo (imported)'] || '';
      case 'apollo_person_id': return '';
      case 'apollo_org_id': return '';
      case 'source': return 'instantly_sync';
      case 'domain_has_mx': return '';
      case 'bouncer_status': return '';
      case 'bouncer_score': return '';
      case 'outreach_status': return 'queued_instantly';
      case 'instantly_campaign_id': return lead.campaign || INSTANTLY_CAMPAIGN_ID;
      case 'linkedin_status': return '';
      case 'added_to_instantly_at': return lead.timestamp_created || now;
      case 'added_to_linkedin_at': return '';
      case 'replied_at': return '';
      case 'reply_sentiment': return '';
      case 'notes': return 'Synced from Instantly (missing cleaned_company_name)';
      case 'created_at': return now;
      case 'updated_at': return now;
      case 'record_score': return '';
      case 'lead_score': return '';
      case 'segment': return '';
      case 'cleaned_company_name': return cleanedCompanyName;
      default: return '';
    }
  });
}

async function main() {
  if (!INSTANTLY_API_KEY) throw new Error('INSTANTLY_API_KEY not set in .env');
  if (!INSTANTLY_CAMPAIGN_ID) throw new Error('INSTANTLY_CAMPAIGN_ID not set in .env');
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const dryRun = process.argv.includes('--dry-run');

  log(`=== Sync Instantly leads missing cleaned_company_name ${dryRun ? '(DRY RUN)' : ''} ===`);
  log(`Campaign: ${INSTANTLY_CAMPAIGN_ID}`);

  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);

  // Build email -> { cleaned, inSheet } from our sheet
  const sheetRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const sheetByEmail = new Map();
  for (let i = 1; i < sheetRows.length; i++) {
    const row = sheetRows[i];
    const email = (row[COL['email']] || '').toLowerCase().trim();
    const companyName = (row[COL['company_name']] || '').trim();
    const cleaned = (row[COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
    if (email) sheetByEmail.set(email, { cleaned: cleaned || cleanCompanyName(companyName), inSheet: true });
  }
  log(`Sheet: ${sheetByEmail.size} leads`);

  // Fetch ALL leads from Instantly
  log('Fetching all leads from Instantly...');
  const instantlyLeads = await fetchAllInstantlyLeads(INSTANTLY_CAMPAIGN_ID);
  log(`Total leads in campaign: ${instantlyLeads.length}`);

  // Find those missing cleaned_company_name
  const missing = instantlyLeads.filter(lead => {
    const email = (lead.email || '').toLowerCase().trim();
    if (!email) return false;
    const payload = lead.payload || {};
    return !payload[CUSTOM_VAR];
  });

  log(`Leads missing "${CUSTOM_VAR}": ${missing.length}`);

  if (missing.length === 0) {
    log('All leads already have cleaned_company_name. Nothing to do.');
    return;
  }

  if (dryRun) {
    missing.slice(0, 15).forEach((lead, i) => {
      const sheetEntry = sheetByEmail.get((lead.email || '').toLowerCase());
      const cleaned = (sheetEntry?.cleaned ?? cleanCompanyName(lead.company_name || '')) || '';
      log(`  ${i + 1}. ${lead.email} | ${(lead.company_name || '').slice(0, 35)} → "${String(cleaned).slice(0, 35)}"`);
    });
    if (missing.length > 15) log(`  ... and ${missing.length - 15} more`);
    log('Run without --dry-run to append to sheet and update Instantly.');
    return;
  }

  let appended = 0;
  let updated = 0;
  let errors = 0;

  for (let i = 0; i < missing.length; i++) {
    const lead = missing[i];
    const email = (lead.email || '').toLowerCase().trim();
    const companyName = (lead.company_name || '').trim();
    const sheetEntry = sheetByEmail.get(email);
    const cleaned = sheetEntry?.cleaned || cleanCompanyName(companyName);
    const alreadyInSheet = !!sheetEntry?.inSheet;

    if (!cleaned) {
      warn(`  Skip ${email}: no company name to clean`);
      continue;
    }

    try {
      // 1. Append to leads sheet only if NOT already there (avoid duplicates)
      if (!alreadyInSheet) {
        const row = instantlyLeadToSheetRow(lead, cleaned);
        await appendRow(sheets, LEADS_TAB, row);
        appended++;
      }

      // 2. PATCH Instantly
      const payload = lead.payload || {};
      const merged = { ...payload, [CUSTOM_VAR]: cleaned };
      await patchLeadCustomVars(lead.id, merged);
      updated++;

      log(`  [${i + 1}/${missing.length}] ${email} → "${cleaned.slice(0, 40)}"${alreadyInSheet ? ' (sheet had it)' : ' + logged to sheet'}`);
    } catch (e) {
      err(`  ${email}: ${e.message}`);
      errors++;
    }

    await sleep(DELAY_MS);
  }

  log(`\n=== Sync Complete ===`);
  log(`Appended to sheet: ${appended} | Updated in Instantly: ${updated} | Errors: ${errors}`);

  if (appended > 0) {
    log('Syncing DB with sheet...');
    execSync('node src/sync-db-with-sheet.js', { stdio: 'inherit', cwd: process.cwd() });
  }
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
