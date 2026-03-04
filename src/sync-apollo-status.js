/**
 * sync-apollo-status.js — Sync apollo_status from SQLite (apollo_searches) to records tab.
 *
 * Adds apollo_status column if missing, then updates all records that have been
 * searched in Apollo with their status (found, not_found, no_people, etc.).
 *
 * Usage: node src/sync-apollo-status.js
 *        node src/sync-apollo-status.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
} from './config.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter,
  batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';
import { initDb, getAllApolloSearches, closeDb } from './db.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);
const BATCH_SIZE = 100;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Sync Apollo Status to Records ${dryRun ? '(DRY RUN)' : ''} ===`);

  initDb();
  const apolloRows = getAllApolloSearches();
  closeDb();

  log(`Apollo searches in DB: ${apolloRows.length}`);

  const sheets = await initSheetsClient();

  // Ensure apollo_status column exists
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const recordsSheet = meta.data.sheets.find(s => s.properties.title === RECORDS_TAB);
  if (!recordsSheet) throw new Error(`Tab "${RECORDS_TAB}" not found`);
  const sheetId = recordsSheet.properties.sheetId;

  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1:${colLetter(Math.max(RECORDS_HEADERS.length, 40))}1`,
  });
  const existingHeaders = headerRes.data.values?.[0] || [];
  const apolloStatusColIdx = RECORDS_HEADERS.indexOf('apollo_status');
  const colLetterForStatus = colLetter(apolloStatusColIdx + 1);

  if (existingHeaders[apolloStatusColIdx]?.trim() !== 'apollo_status') {
    log('Inserting apollo_status column...');
    if (!dryRun) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: GOOGLE_SHEET_ID,
        requestBody: {
          requests: [{
            insertDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: apolloStatusColIdx, endIndex: apolloStatusColIdx + 1 },
            },
          }],
        },
      });
      await sheetsWriteWithRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: GOOGLE_SHEET_ID,
          range: `${RECORDS_TAB}!${colLetterForStatus}1`,
          valueInputOption: 'RAW',
          requestBody: { values: [['apollo_status']] },
        })
      );
    }
  }

  // Build record_uid -> sheet row number
  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1);
  const uidToRow = new Map();
  for (let i = 0; i < dataRows.length; i++) {
    const uid = (dataRows[i][REC_COL['record_uid']] || '').trim();
    if (uid) uidToRow.set(uid, i + 2); // sheet row (1-based, +1 for header)
  }

  const apolloByUid = new Map(apolloRows.map(r => [r.record_uid, r.status]));
  const updates = [];

  for (const [uid, status] of apolloByUid) {
    const sheetRow = uidToRow.get(uid);
    if (!sheetRow) continue;
    updates.push({ range: `${colLetterForStatus}${sheetRow}`, values: [[status]] });
  }

  log(`Records to update: ${updates.length}`);

  if (dryRun) {
    updates.slice(0, 10).forEach((u, i) => log(`  ${u.range}: ${u.values[0][0]}`));
    if (updates.length > 10) log(`  ... and ${updates.length - 10} more`);
    return;
  }

  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, RECORDS_TAB, chunk);
    log(`  ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  log('=== Sync Complete ===');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
