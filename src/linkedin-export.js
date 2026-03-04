/**
 * linkedin-export.js — Export non-responding leads to CSV for HeyReach/Waalaxy.
 *
 * Reads leads where outreach_status = 'queued_instantly' or 'emailed'
 * and linkedin_status is empty, exports to HeyReach-compatible CSV.
 *
 * Usage:
 *   npm run leads:linkedin
 *   npm run leads:linkedin -- --limit 100
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, updateCells,
  buildColIndex, colLetter, sheetsWriteWithRetry,
} from './sheets-utils.js';

const COL = buildColIndex(LEADS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

function escapeCSV(val) {
  const s = String(val || '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;

  log('=== LinkedIn Export for HeyReach ===');

  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);

  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);
  log(`Total leads: ${dataRows.length}`);

  // Filter: emailed or queued in Instantly, not yet sent to LinkedIn, has LinkedIn URL
  const toExport = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const outreach = row[COL['outreach_status']] || '';
      const linkedin = row[COL['linkedin_status']] || '';
      const linkedinUrl = row[COL['linkedin_url']] || '';
      return ['queued_instantly', 'emailed'].includes(outreach)
        && !linkedin
        && linkedinUrl;
    })
    .slice(0, limit);

  log(`Leads to export: ${toExport.length}`);
  if (toExport.length === 0) {
    log('Nothing to export.');
    return;
  }

  // Build CSV
  const csvHeaders = [
    'firstName', 'lastName', 'linkedinUrl', 'companyName', 'title', 'email',
    'fokusz_1', 'fokusz_2', 'fokusz_3', 'industry',
  ];

  const csvRows = toExport.map(({ row }) => [
    row[COL['first_name']] || '',
    row[COL['last_name']] || '',
    row[COL['linkedin_url']] || '',
    row[COL['company_name']] || '',
    row[COL['title']] || '',
    row[COL['email']] || '',
    row[COL['fokusz_1']] || '',
    row[COL['fokusz_2']] || '',
    row[COL['fokusz_3']] || '',
    row[COL['industry']] || '',
  ].map(escapeCSV).join(','));

  const csv = [csvHeaders.join(','), ...csvRows].join('\n');

  // Write file
  const outDir = path.resolve('data');
  fs.mkdirSync(outDir, { recursive: true });
  const filename = `linkedin-export_${new Date().toISOString().slice(0, 10)}.csv`;
  const outPath = path.join(outDir, filename);
  fs.writeFileSync(outPath, csv, 'utf-8');
  log(`CSV written: ${outPath} (${toExport.length} leads)`);

  // Update sheet: linkedin_status = 'queued'
  const now = new Date().toISOString();
  for (const { sheetRowNum } of toExport) {
    const statusCol = colLetter(COL['linkedin_status'] + 1);
    const addedCol = colLetter(COL['added_to_linkedin_at'] + 1);
    await sheetsWriteWithRetry(() => updateCells(sheets, LEADS_TAB,
      `${statusCol}${sheetRowNum}`, [['queued']]));
    await sheetsWriteWithRetry(() => updateCells(sheets, LEADS_TAB,
      `${addedCol}${sheetRowNum}`, [[now]]));
  }

  log('Sheet updated: linkedin_status = queued');
  log(`\n=== LinkedIn Export Complete ===`);
  log(`Exported: ${toExport.length} leads to ${filename}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
