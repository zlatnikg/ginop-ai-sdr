/**
 * backfill-leads-cleaned-names.js — Populate cleaned_company_name for leads tabs and DB.
 *
 * Updates:
 * - leads tab
 * - leads_website tab
 * - SQLite leads.cleaned_company_name (and company_name if missing)
 *
 * Matching priority:
 * - records.cleaned_company_name by record_uid
 * - fallback cleanCompanyName(company_name)
 *
 * Usage: node src/backfill-leads-cleaned-names.js
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID,
  RECORDS_TAB, RECORDS_HEADERS,
  LEADS_TAB, LEADS_HEADERS,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex, colLetter, batchUpdateCells,
} from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadCompanyFields, closeDb } from './db.js';

const LEADS_WEBSITE_TAB = 'leads_website';
const REC_COL = buildColIndex(RECORDS_HEADERS);
const LEADS_COL = buildColIndex(LEADS_HEADERS);
const BATCH_SIZE = 100;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

function buildCleanedNameMap(recordsRows) {
  const map = new Map();
  for (const row of recordsRows) {
    const recordUid = (row[REC_COL['record_uid']] || '').trim();
    if (!recordUid) continue;
    const companyName = row[REC_COL['beneficiary_name']] || '';
    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
    map.set(recordUid, cleaned);
  }
  return map;
}

async function backfillLeadsTab(sheets, tabName, cleanedNameByRecordUid) {
  const rows = (await getAllRows(sheets, tabName, LEADS_HEADERS.length)).slice(1);
  const updates = [];
  const cleanedColLetter = colLetter(LEADS_COL['cleaned_company_name'] + 1);
  let dbUpdates = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sheetRow = i + 2;
    const leadId = (row[LEADS_COL['lead_id']] || '').trim();
    const recordUid = (row[LEADS_COL['record_uid']] || '').trim();
    const companyName = row[LEADS_COL['company_name']] || '';
    const existing = (row[LEADS_COL['cleaned_company_name']] || '').trim();
    const cleaned = cleanedNameByRecordUid.get(recordUid) || cleanCompanyName(companyName);

    if (existing !== cleaned) {
      updates.push({ range: `${cleanedColLetter}${sheetRow}`, values: [[cleaned]] });
    }

    if (leadId) {
      updateLeadCompanyFields(leadId, companyName, cleaned);
      dbUpdates++;
    }
  }

  log(`${tabName}: rows=${rows.length}, sheet updates=${updates.length}, db sync rows=${dbUpdates}`);
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, tabName, chunk);
    log(`  ${tabName}: ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  log('=== Backfill leads cleaned company names ===');

  initDb();
  initLeadsTable();

  const sheets = await initSheetsClient();
  await ensureTab(sheets, RECORDS_TAB, RECORDS_HEADERS);
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LEADS_WEBSITE_TAB, LEADS_HEADERS);

  const recordsRows = (await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length)).slice(1);
  const cleanedNameByRecordUid = buildCleanedNameMap(recordsRows);
  log(`Record UID -> cleaned name mappings: ${cleanedNameByRecordUid.size}`);

  await backfillLeadsTab(sheets, LEADS_TAB, cleanedNameByRecordUid);
  await backfillLeadsTab(sheets, LEADS_WEBSITE_TAB, cleanedNameByRecordUid);

  closeDb();
  log('=== Backfill complete ===');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
