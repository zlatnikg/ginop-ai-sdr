/**
 * Reset leads from queued_instantly → verified.
 * Use after manually deleting leads from Instantly so they can be re-pushed.
 * Syncs both Google Sheet and SQLite to avoid state drift.
 *
 * Usage: node src/reset-instantly-status.js
 */

import 'dotenv/config';
import { GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS } from './config.js';
import { initSheetsClient, getAllRows, colLetter, buildColIndex, sheetsWriteWithRetry } from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadStatus, closeDb } from './db.js';

const COL = buildColIndex(LEADS_HEADERS);

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  initDb();
  initLeadsTable();

  const sheets = await initSheetsClient();
  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);

  const toReset = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => (row[COL['outreach_status']] || '').trim() === 'queued_instantly');

  if (toReset.length === 0) {
    console.log('No leads with outreach_status=queued_instantly found.');
    closeDb();
    return;
  }

  const statusCol = colLetter(COL['outreach_status'] + 1);
  const updates = toReset.map(({ sheetRowNum }) => ({
    range: `${LEADS_TAB}!${statusCol}${sheetRowNum}`,
    values: [['verified']],
  }));

  await sheetsWriteWithRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: updates,
      },
    })
  );

  for (const { row } of toReset) {
    const leadId = row[COL['lead_id']] || '';
    if (leadId) updateLeadStatus(leadId, 'verified');
  }

  closeDb();
  console.log(`Reset ${toReset.length} lead(s) from queued_instantly → verified (Sheet + SQLite).`);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
