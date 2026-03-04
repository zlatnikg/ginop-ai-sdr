/**
 * backfill-info-first-names.js — For leads_website rows where email starts with "info@"
 * OR where we have email but no first/last name, set first_name to "cleaned name Csapat"
 * and last_name to empty.
 *
 * Usage: node src/backfill-info-first-names.js
 *        node src/backfill-info-first-names.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_HEADERS, RECORDS_TAB, RECORDS_HEADERS,
} from './config.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter, batchUpdateCells,
} from './sheets-utils.js';
import { cleanCompanyName } from './company-name.js';

const LEADS_WEBSITE_TAB = 'leads_website';
const LEADS_COL = buildColIndex(LEADS_HEADERS);
const REC_COL = buildColIndex(RECORDS_HEADERS);
const BATCH_SIZE = 100;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Backfill first_name for info@ emails ${dryRun ? '(DRY RUN)' : ''} ===`);

  const sheets = await initSheetsClient();

  const recordsRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const recordUidToCleaned = new Map();
  for (let r = 1; r < recordsRows.length; r++) {
    const row = recordsRows[r];
    const uid = (row[REC_COL['record_uid']] || '').trim();
    const beneficiary = (row[REC_COL['beneficiary_name']] || '').trim();
    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(beneficiary);
    if (uid && cleaned) recordUidToCleaned.set(uid, cleaned);
  }

  const leadsRows = await getAllRows(sheets, LEADS_WEBSITE_TAB, LEADS_HEADERS.length);
  const dataRows = leadsRows.slice(1);
  const firstNameCol = colLetter(LEADS_COL['first_name'] + 1);
  const lastNameCol = colLetter(LEADS_COL['last_name'] + 1);

  const updates = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const email = (row[LEADS_COL['email']] || '').trim().toLowerCase();
    const firstName = (row[LEADS_COL['first_name']] || '').trim();
    const lastName = (row[LEADS_COL['last_name']] || '').trim();
    const hasName = !!firstName || !!lastName;
    const useCsapat = email.startsWith('info@') || (email && !hasName);
    if (!useCsapat) continue;

    const recordUid = (row[LEADS_COL['record_uid']] || '').trim();
    const companyName = (row[LEADS_COL['company_name']] || '').trim();
    const cleanedName = recordUidToCleaned.get(recordUid) || cleanCompanyName(companyName) || companyName;
    if (!cleanedName) continue;

    const sheetRow = i + 2;
    updates.push({ range: `${firstNameCol}${sheetRow}`, values: [[`${cleanedName} Csapat`]] });
    updates.push({ range: `${lastNameCol}${sheetRow}`, values: [['']] });
  }

  log(`Rows to update (info@ or email without name): ${updates.length}`);

  if (dryRun) {
    updates.slice(0, 5).forEach((u, i) => log(`  ${u.range}: ${u.values[0][0]}`));
    if (updates.length > 5) log(`  ... and ${updates.length - 5} more`);
    return;
  }

  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, LEADS_WEBSITE_TAB, chunk);
    log(`  Updated ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  log('Done.');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
