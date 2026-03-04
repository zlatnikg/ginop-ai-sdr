/**
 * dedupe-leads-website.js — Remove duplicate rows from leads_website tab.
 * Dedupes by record_uid + email (case-insensitive). Keeps first occurrence.
 *
 * Usage: node src/dedupe-leads-website.js
 *        node src/dedupe-leads-website.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_HEADERS,
} from './config.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter, sheetsWriteWithRetry,
} from './sheets-utils.js';

const TAB = 'leads_website';
const COL = buildColIndex(LEADS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Dedupe leads_website ${dryRun ? '(DRY RUN)' : ''} ===`);

  const sheets = await initSheetsClient();
  const allRows = await getAllRows(sheets, TAB, LEADS_HEADERS.length);
  const headerRow = allRows[0];
  const dataRows = allRows.slice(1);

  log(`Total data rows: ${dataRows.length}`);

  const seen = new Map();
  const uniqueRows = [];

  for (const row of dataRows) {
    const uid = (row[COL['record_uid']] || '').trim();
    const email = (row[COL['email']] || '').trim().toLowerCase();
    const key = `${uid}|${email}`;

    if (!seen.has(key)) {
      seen.set(key, true);
      uniqueRows.push(row);
    }
  }

  const dupeCount = dataRows.length - uniqueRows.length;
  log(`Unique rows: ${uniqueRows.length}`);
  log(`Duplicates to remove: ${dupeCount}`);

  if (dupeCount === 0) {
    log('No duplicates found.');
    return;
  }

  if (dryRun) {
    log('Dry run — no changes made.');
    return;
  }

  const lastCol = colLetter(LEADS_HEADERS.length);
  const range = `${TAB}!A2:${lastCol}`;

  await sheetsWriteWithRetry(() => sheets.spreadsheets.values.clear({
    spreadsheetId: GOOGLE_SHEET_ID,
    range,
  }));

  if (uniqueRows.length > 0) {
    await sheetsWriteWithRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${TAB}!A2`,
      valueInputOption: 'RAW',
      requestBody: { values: uniqueRows },
    }));
  }

  log(`Done. Removed ${dupeCount} duplicates.`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
