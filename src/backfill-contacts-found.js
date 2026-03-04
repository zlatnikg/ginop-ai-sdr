/**
 * backfill-contacts-found.js — Populate contacts_found in records from DB lead counts.
 *
 * Inserts the column if missing, then updates each record with the count of leads
 * (email + linkedin_only) we have for that company from Apollo.
 *
 * Usage: node src/backfill-contacts-found.js
 *        node src/backfill-contacts-found.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
} from './config.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter,
  batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';
import { initDb, initLeadsTable, getLeadCountForRecord, closeDb } from './db.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);
const BATCH_SIZE = 100;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Backfill Contacts Found to Records ${dryRun ? '(DRY RUN)' : ''} ===`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();

  const recordsRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = recordsRows.slice(1);

  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const recordsSheet = meta.data.sheets.find(s => s.properties.title === RECORDS_TAB);
  if (!recordsSheet) throw new Error(`Tab "${RECORDS_TAB}" not found`);
  const sheetId = recordsSheet.properties.sheetId;

  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1:${colLetter(Math.max(RECORDS_HEADERS.length, 45))}1`,
  });
  const existingHeaders = headerRes.data.values?.[0] || [];
  const contactsFoundColIdx = RECORDS_HEADERS.indexOf('contacts_found');
  const colLetterForContacts = colLetter(contactsFoundColIdx + 1);

  if (existingHeaders[contactsFoundColIdx]?.trim() !== 'contacts_found') {
    log('Inserting contacts_found column...');
    if (!dryRun) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: GOOGLE_SHEET_ID,
        requestBody: {
          requests: [{
            insertDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: contactsFoundColIdx, endIndex: contactsFoundColIdx + 1 },
            },
          }],
        },
      });
      await sheetsWriteWithRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: GOOGLE_SHEET_ID,
          range: `${RECORDS_TAB}!${colLetterForContacts}1`,
          valueInputOption: 'RAW',
          requestBody: { values: [['contacts_found']] },
        })
      );
    }
  }

  const updates = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const uid = (row[REC_COL['record_uid']] || '').trim();
    if (!uid) continue;

    const count = getLeadCountForRecord(uid);
    if (count === 0) continue;

    const sheetRow = i + 2;
    updates.push({ range: `${colLetterForContacts}${sheetRow}`, values: [[String(count)]] });
  }

  log(`Records to update: ${updates.length}`);

  if (dryRun) {
    updates.slice(0, 5).forEach((u, i) => log(`  ${u.range}: ${u.values[0][0]}`));
    if (updates.length > 5) log(`  ... and ${updates.length - 5} more`);
    closeDb();
    return;
  }

  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, RECORDS_TAB, chunk);
    log(`  ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  closeDb();
  log('=== Backfill Complete ===');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
