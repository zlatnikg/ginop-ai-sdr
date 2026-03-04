/**
 * instantly.js — Push verified leads to Instantly campaign.
 *
 * Uses POST /api/v2/leads/add to attach leads to the campaign (the generic
 * /api/v2/leads endpoint creates orphaned leads in "All Leads").
 *
 * Field mapping: LinkedIn, Title, Location use Instantly's likely default names
 * (linkedin, job_title, location). Grant-specific fields use (imported) suffix
 * so they don't clash with or duplicate Instantly's built-in columns.
 *
 * Usage:
 *   npm run leads:instantly
 *   npm run leads:instantly -- --limit 10
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  INSTANTLY_API_KEY, INSTANTLY_CAMPAIGN_ID,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, updateCells,
  buildColIndex, colLetter, sheetsWriteWithRetry,
} from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadStatus, closeDb } from './db.js';

const INSTANTLY_BASE = 'https://api.instantly.ai';
const DELAY_MS = 300;

const COL = buildColIndex(LEADS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Build custom_variables for Instantly.
 * - linkedin, job_title, location: use default names to map to Instantly columns
 * - Grant-specific fields: use (imported) suffix to avoid duplicate columns
 */
function buildCustomVariables(lead) {
  const vars = {};
  // Instantly default columns (try standard names)
  if (lead.linkedin_url) vars.linkedin = lead.linkedin_url;
  if (lead.title) vars.job_title = lead.title;
  if (lead.company_hq) vars.location = lead.company_hq;
  // Grant-specific / no default — use (imported) suffix
  if (lead.company_linkedin) vars['Company LinkedIn (imported)'] = lead.company_linkedin;
  if (lead.industry) vars['Industry (imported)'] = lead.industry;
  if (lead.cleaned_company_name) vars['Cleaned Company Name (imported)'] = lead.cleaned_company_name;
  if (lead.fokusz_1) vars['Fokusz 1 (imported)'] = lead.fokusz_1;
  if (lead.fokusz_2) vars['Fokusz 2 (imported)'] = lead.fokusz_2;
  if (lead.fokusz_3) vars['Fokusz 3 (imported)'] = lead.fokusz_3;
  if (lead.osszefoglalo) vars['Osszefoglalo (imported)'] = lead.osszefoglalo;
  return vars;
}

async function pushLead(lead) {
  // Use single campaign for all leads (segment tracked in sheet for future use)
  const campaignId = INSTANTLY_CAMPAIGN_ID;

  const leadPayload = {
    email: lead.email,
    first_name: lead.first_name || null,
    last_name: lead.last_name || null,
    company_name: lead.company_name || null,
    website: lead.company_website || null,
    custom_variables: buildCustomVariables(lead),
  };

  const res = await fetch(`${INSTANTLY_BASE}/api/v2/leads/add`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
    },
    body: JSON.stringify({
      campaign_id: campaignId,
      leads: [leadPayload],
    }),
  });

  if (res.status === 429) {
    warn('Instantly rate limited, waiting 30s...');
    await sleep(30000);
    return pushLead(lead);
  }

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Instantly ${res.status}: ${errBody.slice(0, 200)}`);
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

  log('=== Push to Instantly ===');
  log(`Campaign: ${INSTANTLY_CAMPAIGN_ID}`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);

  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);
  log(`Total leads: ${dataRows.length}`);

  // Filter: outreach_status = 'verified'
  const toPush = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const status = row[COL['outreach_status']] || '';
      const email = row[COL['email']] || '';
      return status === 'verified' && email && email.includes('@');
    })
    .slice(0, limit);

  // Dedup by email — keep first occurrence only
  const seenEmails = new Set();
  const dedupedPush = toPush.filter(({ row }) => {
    const email = (row[COL['email']] || '').toLowerCase();
    if (seenEmails.has(email)) return false;
    seenEmails.add(email);
    return true;
  });

  log(`Leads to push: ${dedupedPush.length} (${toPush.length - dedupedPush.length} email duplicates removed)`);
  if (dedupedPush.length === 0) {
    log('Nothing to push.');
    closeDb();
    return;
  }

  let pushed = 0, errors = 0;
  const now = new Date().toISOString();

  for (let i = 0; i < dedupedPush.length; i++) {
    const { row, sheetRowNum } = dedupedPush[i];
    const leadId = row[COL['lead_id']] || '';
    const email = row[COL['email']];

    const segment = (row[COL['segment']] || 'default').trim() || 'default';
    const lead = {
      email,
      first_name: row[COL['first_name']] || '',
      last_name: row[COL['last_name']] || '',
      company_name: row[COL['company_name']] || '',
      cleaned_company_name: row[COL['cleaned_company_name']] || '',
      company_website: row[COL['company_website']] || '',
      company_hq: row[COL['company_hq']] || '',
      fokusz_1: row[COL['fokusz_1']] || '',
      fokusz_2: row[COL['fokusz_2']] || '',
      fokusz_3: row[COL['fokusz_3']] || '',
      osszefoglalo: row[COL['osszefoglalo']] || '',
      title: row[COL['title']] || '',
      linkedin_url: row[COL['linkedin_url']] || '',
      company_linkedin: row[COL['company_linkedin']] || '',
      industry: row[COL['industry']] || '',
      segment,
    };

    try {
      const result = await pushLead(lead);
      const alreadyInInstantly = result.leads_uploaded === 0;

      // Update sheet: both newly pushed and duplicates (already in Instantly)
      const campaignId = INSTANTLY_CAMPAIGN_ID;
      const statusCol = colLetter(COL['outreach_status'] + 1);
      const campaignCol = colLetter(COL['instantly_campaign_id'] + 1);
      const addedCol = colLetter(COL['added_to_instantly_at'] + 1);
      await sheetsWriteWithRetry(() => updateCells(sheets, LEADS_TAB,
        `${statusCol}${sheetRowNum}`, [['queued_instantly']]));
      await sheetsWriteWithRetry(() => updateCells(sheets, LEADS_TAB,
        `${campaignCol}${sheetRowNum}:${addedCol}${sheetRowNum}`,
        [[campaignId, now]]));

      if (leadId) updateLeadStatus(leadId, 'queued_instantly');

      pushed++;
      if (alreadyInInstantly) {
        log(`✓ [${i + 1}/${dedupedPush.length}] ${email} — already in Instantly (duplicate), sheet synced`);
      } else {
        log(`✓ [${i + 1}/${dedupedPush.length}] ${email} (${lead.company_name.slice(0, 40)})`);
      }
    } catch (e) {
      err(`✗ ${email}: ${e.message}`);
      errors++;
    }

    await sleep(DELAY_MS);
  }

  closeDb();

  log(`\n=== Instantly Push Complete ===`);
  log(`Pushed: ${pushed} | Errors: ${errors}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
