/**
 * cleanup-company-website.js — Remove non-URL values from company_website column.
 *
 * The company_website column must contain only valid URLs. This script finds rows
 * where the value is Hungarian text, sentences, or other non-URL content and
 * clears them (writes empty string).
 *
 * Resolves the column by actual sheet header (not assumed index) to handle
 * schema drift or column misalignment.
 *
 * Usage:
 *   npm run cleanup:company-website           # fix invalid values
 *   npm run cleanup:company-website -- --dry-run   # report only, no writes
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
} from './config.js';
import {
  initSheetsClient, getAllRows, colLetter,
  batchUpdateCells,
} from './sheets-utils.js';
import { normalizeWebsite } from './website-scraper.js';

const BATCH_SIZE = 100;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Cleanup company_website column ${dryRun ? '(DRY RUN)' : ''} ===`);

  const sheets = await initSheetsClient();

  // Resolve company_website column by actual sheet header (handles column drift)
  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1:${colLetter(Math.max(RECORDS_HEADERS.length, 40))}1`,
  });
  const actualHeaders = headerRes.data.values?.[0] || [];
  const companyWebsiteColIdx = actualHeaders.findIndex((h) => (h || '').trim() === 'company_website');

  if (companyWebsiteColIdx === -1) {
    log('ERROR: No column with header "company_website" found in sheet.');
    log('Actual headers: ' + actualHeaders.map((h, i) => `[${i}]${(h || '').trim() || '(empty)'}`).join(', '));
    log('Run backfill:company-websites to add the column if missing.');
    process.exit(1);
  }

  log(`company_website column found at index ${companyWebsiteColIdx} (${colLetter(companyWebsiteColIdx + 1)})`);

  const allRows = await getAllRows(sheets, RECORDS_TAB, Math.max(actualHeaders.length, RECORDS_HEADERS.length));
  const dataRows = allRows.slice(1);

  const websiteColLetter = colLetter(companyWebsiteColIdx + 1);

  const toClear = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const raw = (row[companyWebsiteColIdx] || '').trim();
    if (!raw) continue;

    const normalized = normalizeWebsite(raw);
    if (!normalized) {
      toClear.push({
        sheetRow: i + 2,
        raw: raw.slice(0, 80) + (raw.length > 80 ? '...' : ''),
      });
    }
  }

  log(`Total rows: ${dataRows.length}`);
  log(`Invalid (non-URL) values to clear: ${toClear.length}`);

  if (toClear.length > 0) {
    log('\nSample invalid values:');
    toClear.slice(0, 10).forEach(({ sheetRow, raw }) => {
      log(`  Row ${sheetRow}: "${raw}"`);
    });
    if (toClear.length > 10) {
      log(`  ... and ${toClear.length - 10} more`);
    }
  }

  if (dryRun) {
    log('\nDry run — no changes made. Run without --dry-run to clear invalid values.');
    return;
  }

  if (toClear.length === 0) {
    log('Nothing to fix.');
    return;
  }

  const updates = toClear.map(({ sheetRow }) => ({
    range: `${websiteColLetter}${sheetRow}`,
    values: [['']],
  }));

  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const chunk = updates.slice(i, i + BATCH_SIZE);
    await batchUpdateCells(sheets, RECORDS_TAB, chunk);
    log(`  Cleared ${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length}`);
  }

  log('\n=== Cleanup Complete ===');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
