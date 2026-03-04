/**
 * dedupe-sheet.js — One-time cleanup script to remove duplicate rows from Google Sheet.
 * Keeps the row with the most data (e.g., the one with AI enrichment filled in).
 * Usage: node src/dedupe-sheet.js
 */

import 'dotenv/config';
import { google } from 'googleapis';
import fs from 'fs';
import { GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY_PATH, RECORDS_TAB, RECORDS_HEADERS } from './config.js';

const COL = {};
RECORDS_HEADERS.forEach((h, i) => { COL[h] = i; });

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  const keyFile = JSON.parse(fs.readFileSync(GOOGLE_SERVICE_ACCOUNT_KEY_PATH, 'utf-8'));
  const auth = new google.auth.GoogleAuth({
    credentials: keyFile,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });

  // Read all rows
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A:AZ`,
  });

  const allRows = res.data.values || [];
  const headerRow = allRows[0];
  const dataRows = allRows.slice(1);

  log(`Total rows (including header): ${allRows.length}`);
  log(`Data rows: ${dataRows.length}`);

  // Deduplicate by record_uid, keeping the row with more filled columns
  const uidCol = COL['record_uid'];
  const seen = new Map(); // record_uid -> { row, filledCount }

  for (const row of dataRows) {
    const uid = row[uidCol] || '';
    if (!uid) continue;

    const filledCount = row.filter(cell => cell && cell.trim() !== '').length;

    if (!seen.has(uid) || filledCount > seen.get(uid).filledCount) {
      seen.set(uid, { row, filledCount });
    }
  }

  const uniqueRows = [...seen.values()].map(v => v.row);
  const dupeCount = dataRows.length - uniqueRows.length;

  log(`Unique records: ${uniqueRows.length}`);
  log(`Duplicates to remove: ${dupeCount}`);

  if (dupeCount === 0) {
    log('No duplicates found. Nothing to do.');
    return;
  }

  // Sort by record_uid to keep consistent ordering
  uniqueRows.sort((a, b) => (a[uidCol] || '').localeCompare(b[uidCol] || ''));

  // Clear the sheet and rewrite
  log('Clearing sheet...');
  await sheets.spreadsheets.values.clear({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A:AZ`,
  });

  log('Writing deduplicated data...');
  const writeData = [headerRow, ...uniqueRows];

  // Write in chunks of 500 to avoid API limits
  const CHUNK_SIZE = 500;
  for (let i = 0; i < writeData.length; i += CHUNK_SIZE) {
    const chunk = writeData.slice(i, i + CHUNK_SIZE);
    const startRow = i + 1; // 1-based
    await sheets.spreadsheets.values.update({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${RECORDS_TAB}!A${startRow}`,
      valueInputOption: 'RAW',
      requestBody: { values: chunk },
    });
    log(`Written rows ${startRow}–${startRow + chunk.length - 1}`);
  }

  log(`Done. Sheet now has ${uniqueRows.length} data rows (removed ${dupeCount} duplicates).`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
