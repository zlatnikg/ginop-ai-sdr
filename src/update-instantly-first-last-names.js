/**
 * update-instantly-first-last-names.js — Update all Instantly leads with first_name and last_name.
 *
 * Source priority:
 * 1. Sheet (leads tab) — match by email, use first_name + last_name
 * 2. Instantly payload "contact" (or "Contact", "full_name") — split into first/last
 * 3. Instantly first_name + last_name if already set — skip
 *
 * Usage: node src/update-instantly-first-last-names.js
 *        node src/update-instantly-first-last-names.js --dry-run
 *        node src/update-instantly-first-last-names.js --force   # overwrite all from contact/sheet
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  INSTANTLY_API_KEY, INSTANTLY_CAMPAIGN_ID,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex,
} from './sheets-utils.js';

const INSTANTLY_BASE = 'https://api.instantly.ai';
const DELAY_MS = 400;
const PAGE_SIZE = 100;

const COL = buildColIndex(LEADS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first_name: parts[0] || '', last_name: '' };
  return { first_name: parts[0], last_name: parts.slice(1).join(' ') };
}

function getContactFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return payload.contact || payload.Contact || payload.full_name || payload.fullName || '';
}

async function fetchAllInstantlyLeads(campaignId) {
  const all = [];
  let startingAfter = undefined;

  while (true) {
    const body = { campaign: campaignId, limit: PAGE_SIZE };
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
    if (!res.ok) throw new Error(`Instantly ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const data = await res.json();
    const items = data.items || [];
    all.push(...items);
    if (items.length < PAGE_SIZE) break;
    startingAfter = items[items.length - 1].id;
    log(`  Fetched ${all.length} leads...`);
    await sleep(300);
  }
  return all;
}

async function patchLead(leadId, body) {
  const res = await fetch(`${INSTANTLY_BASE}/api/v2/leads/${leadId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (res.status === 429) {
    warn('Instantly rate limited, waiting 30s...');
    await sleep(30000);
    return patchLead(leadId, body);
  }
  if (!res.ok) throw new Error(`Instantly PATCH ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function main() {
  if (!INSTANTLY_API_KEY) throw new Error('INSTANTLY_API_KEY not set in .env');
  if (!INSTANTLY_CAMPAIGN_ID) throw new Error('INSTANTLY_CAMPAIGN_ID not set in .env');

  const dryRun = process.argv.includes('--dry-run');
  const force = process.argv.includes('--force');
  log(`=== Update Instantly first_name / last_name ${dryRun ? '(DRY RUN)' : ''} ${force ? '(FORCE: use contact/sheet even if names exist)' : ''} ===`);
  log(`Campaign: ${INSTANTLY_CAMPAIGN_ID}`);

  // Build email -> { first_name, last_name } from sheet
  let sheetByEmail = new Map();
  if (GOOGLE_SHEET_ID) {
    const sheets = await initSheetsClient();
    await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
    const rows = (await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length)).slice(1);
    for (const row of rows) {
      const email = (row[COL['email']] || '').toLowerCase().trim();
      const fn = (row[COL['first_name']] || '').trim();
      const ln = (row[COL['last_name']] || '').trim();
      if (email && (fn || ln)) sheetByEmail.set(email, { first_name: fn, last_name: ln });
    }
    log(`Sheet: ${sheetByEmail.size} leads with names`);
  }

  log('Fetching all leads from Instantly...');
  const leads = await fetchAllInstantlyLeads(INSTANTLY_CAMPAIGN_ID);
  log(`Total: ${leads.length}`);

  const toUpdate = [];
  for (const lead of leads) {
    const email = (lead.email || '').toLowerCase().trim();
    const hasBoth = !!(lead.first_name || '').trim() && !!(lead.last_name || '').trim();
    if (hasBoth && !force) continue;

    let first_name = (lead.first_name || '').trim();
    let last_name = (lead.last_name || '').trim();

    // Prefer sheet
    const fromSheet = sheetByEmail.get(email);
    if (fromSheet && (fromSheet.first_name || fromSheet.last_name)) {
      first_name = fromSheet.first_name;
      last_name = fromSheet.last_name;
    } else {
      // Parse from contact field
      const contact = getContactFromPayload(lead.payload);
      if (contact) {
        const split = splitName(contact);
        first_name = split.first_name;
        last_name = split.last_name;
      }
    }

    if (!first_name && !last_name) continue;
    toUpdate.push({ lead, first_name, last_name });
  }

  log(`Leads to update (missing or partial first/last name): ${toUpdate.length}`);

  if (toUpdate.length === 0) {
    log('All leads already have first_name and last_name.');
    return;
  }

  if (dryRun) {
    toUpdate.slice(0, 15).forEach(({ lead, first_name, last_name }, i) => {
      log(`  ${i + 1}. ${lead.email} → "${first_name}" "${last_name}"`);
    });
    if (toUpdate.length > 15) log(`  ... and ${toUpdate.length - 15} more`);
    log('Run without --dry-run to apply.');
    return;
  }

  let updated = 0;
  let errors = 0;
  for (let i = 0; i < toUpdate.length; i++) {
    const { lead, first_name, last_name } = toUpdate[i];
    try {
      await patchLead(lead.id, { first_name: first_name || null, last_name: last_name || null });
      updated++;
      if (updated % 25 === 0) log(`  Updated ${updated}/${toUpdate.length}...`);
    } catch (e) {
      err(`  ${lead.email}: ${e.message}`);
      errors++;
    }
    await sleep(DELAY_MS);
  }

  log(`\n=== Complete ===`);
  log(`Updated: ${updated} | Errors: ${errors}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
