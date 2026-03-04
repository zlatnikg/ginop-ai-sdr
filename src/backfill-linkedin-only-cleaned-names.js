/**
 * backfill-linkedin-only-cleaned-names.js — Populate cleaned_company_name on linkedin_only.
 *
 * Source of truth:
 * - records.cleaned_company_name by matching record_uid
 * Fallback:
 * - cleanCompanyName(company_name)
 *
 * Also syncs the same values into SQLite leads.cleaned_company_name to keep DB aligned.
 *
 * Usage: node src/backfill-linkedin-only-cleaned-names.js
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID,
  RECORDS_TAB, RECORDS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex, colLetter, batchUpdateCells,
} from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadCompanyFields, closeDb } from './db.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);
const LI_COL = buildColIndex(LINKEDIN_ONLY_HEADERS);
const BATCH_SIZE = 100;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  log('=== Backfill linkedin_only cleaned company names ===');

  initDb();
  initLeadsTable();

  const sheets = await initSheetsClient();
  await ensureTab(sheets, RECORDS_TAB, RECORDS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);

  const recordsRows = (await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length)).slice(1);
  const cleanedNameByRecordUid = new Map();
  for (const row of recordsRows) {
    const recordUid = (row[REC_COL['record_uid']] || '').trim();
    if (!recordUid) continue;
    const companyName = row[REC_COL['beneficiary_name']] || '';
    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
    cleanedNameByRecordUid.set(recordUid, cleaned);
  }
  log(`Record UID -> cleaned name mappings: ${cleanedNameByRecordUid.size}`);

  const liRows = (await getAllRows(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS.length)).slice(1);
  log(`linkedin_only rows: ${liRows.length}`);

  const cleanedColLetter = colLetter(LI_COL['cleaned_company_name'] + 1);
  const updates = [];
  let dbUpdates = 0;

  for (let i = 0; i < liRows.length; i++) {
    const row = liRows[i];
    const sheetRow = i + 2;
    const leadId = (row[LI_COL['lead_id']] || '').trim();
    const recordUid = (row[LI_COL['record_uid']] || '').trim();
    const companyName = row[LI_COL['company_name']] || '';
    const existing = (row[LI_COL['cleaned_company_name']] || '').trim();
    const cleaned = cleanedNameByRecordUid.get(recordUid) || cleanCompanyName(companyName);

    if (existing !== cleaned) {
      updates.push({ range: `${cleanedColLetter}${sheetRow}`, values: [[cleaned]] });
    }
    if (leadId) {
      updateLeadCompanyFields(leadId, companyName, cleaned);
      dbUpdates++;
    }
  }

  log(`Rows to update in sheet: ${updates.length}`);
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, LINKEDIN_ONLY_TAB, chunk);
    log(`  ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  closeDb();
  log(`SQLite leads rows synced: ${dbUpdates}`);
  log('=== Backfill complete ===');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
