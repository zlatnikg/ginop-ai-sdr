/**
 * clear-leads-website-titles.js — Clears title column values in leads_website tab.
 *
 * Usage:
 *   node src/clear-leads-website-titles.js
 */

import 'dotenv/config';
import { GOOGLE_SHEET_ID, LEADS_HEADERS } from './config.js';
import { initSheetsClient, getAllRows, buildColIndex, colLetter, batchUpdateCells } from './sheets-utils.js';

const TAB = 'leads_website';
const COL = buildColIndex(LEADS_HEADERS);
const BATCH_SIZE = 200;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const sheets = await initSheetsClient();
  const rows = await getAllRows(sheets, TAB, LEADS_HEADERS.length);
  const data = rows.slice(1);
  const titleCol = colLetter(COL['title'] + 1);

  const updates = [];
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const title = (row[COL['title']] || '').trim();
    if (!title) continue;
    const sheetRow = i + 2;
    updates.push({ range: `${titleCol}${sheetRow}`, values: [['']] });
  }

  log(`Rows with title to clear: ${updates.length}`);
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, TAB, chunk);
    log(`  Cleared ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  log('Done.');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
