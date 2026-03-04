/**
 * backfill-cleaned-names.js — Populate cleaned_company_name for all existing records.
 *
 * Inserts the column if missing, writes header, and batch-updates cleaned names.
 * Run once after adding the cleaned_company_name column.
 *
 * Usage: node src/backfill-cleaned-names.js
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter,
  batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);
const CLEANED_COL_IDX = REC_COL['cleaned_company_name'];
const BENEFICIARY_COL_IDX = REC_COL['beneficiary_name'];
const BATCH_SIZE = 100;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  log('=== Backfill Cleaned Company Names ===');

  const sheets = await initSheetsClient();

  // Get sheet metadata
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const recordsSheet = meta.data.sheets.find(s => s.properties.title === RECORDS_TAB);
  if (!recordsSheet) throw new Error(`Tab "${RECORDS_TAB}" not found`);
  const sheetId = recordsSheet.properties.sheetId;

  // Read current headers to check if cleaned_company_name exists
  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1:${colLetter(RECORDS_HEADERS.length)}1`,
  });
  const existingHeaders = headerRes.data.values?.[0] || [];

  if (existingHeaders[CLEANED_COL_IDX]?.trim() !== 'cleaned_company_name') {
    log('Inserting cleaned_company_name column...');
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: {
        requests: [{
          insertDimension: {
            range: { sheetId, dimension: 'COLUMNS', startIndex: CLEANED_COL_IDX, endIndex: CLEANED_COL_IDX + 1 },
          },
        }],
      },
    });
    await sheetsWriteWithRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: GOOGLE_SHEET_ID,
        range: `${RECORDS_TAB}!${colLetter(CLEANED_COL_IDX + 1)}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [['cleaned_company_name']] },
      })
    );
  }

  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1);
  log(`Records to process: ${dataRows.length}`);

  if (dataRows.length === 0) {
    log('No data rows.');
    return;
  }

  const col = colLetter(CLEANED_COL_IDX + 1);
  const updates = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const beneficiaryName = row[BENEFICIARY_COL_IDX] || '';
    const existingCleaned = row[CLEANED_COL_IDX] || '';
    const cleaned = cleanCompanyName(beneficiaryName);

    if (existingCleaned && existingCleaned === cleaned) continue;

    const sheetRow = i + 2;
    updates.push({ range: `${col}${sheetRow}`, values: [[cleaned]] });
  }

  log(`Updating ${updates.length} rows...`);

  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, RECORDS_TAB, chunk);
    log(`  ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  log('=== Backfill Complete ===');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
