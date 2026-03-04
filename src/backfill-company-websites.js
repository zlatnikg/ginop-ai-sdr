/**
 * backfill-company-websites.js — Populate company_website in records from Apollo data.
 *
 * Cross-checks leads and linkedin_only sheets (which have company_website from Apollo)
 * and writes those websites back to the records tab for matching record_uids.
 *
 * Usage: node src/backfill-company-websites.js
 *        node src/backfill-company-websites.js --dry-run
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
  LEADS_TAB, LEADS_HEADERS, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex, colLetter,
  batchUpdateCells, sheetsWriteWithRetry,
} from './sheets-utils.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);
const LEADS_COL = buildColIndex(LEADS_HEADERS);
const LI_COL = buildColIndex(LINKEDIN_ONLY_HEADERS);
const BATCH_SIZE = 100;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function normalizeWebsite(url) {
  if (!url || typeof url !== 'string') return '';
  let s = url.trim();
  if (!s) return '';
  if (!s.startsWith('http')) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.origin.replace(/\/$/, '');
  } catch {
    return url.trim();
  }
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Backfill Company Websites to Records ${dryRun ? '(DRY RUN)' : ''} ===`);

  const sheets = await initSheetsClient();
  // Don't ensureTab records with new headers - we insert company_website column manually to avoid shifting data
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);

  // Build record_uid -> company_website from leads + linkedin_only
  const recordToWebsite = new Map();

  const leadsRows = (await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length)).slice(1);
  for (const row of leadsRows) {
    const uid = (row[LEADS_COL['record_uid']] || '').trim();
    const website = (row[LEADS_COL['company_website']] || '').trim();
    if (uid && website) {
      const normalized = normalizeWebsite(website);
      if (normalized && !recordToWebsite.has(uid)) {
        recordToWebsite.set(uid, normalized);
      }
    }
  }

  const liRows = (await getAllRows(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS.length)).slice(1);
  for (const row of liRows) {
    const uid = (row[LI_COL['record_uid']] || '').trim();
    const website = (row[LI_COL['company_website']] || '').trim();
    if (uid && website && !recordToWebsite.has(uid)) {
      const normalized = normalizeWebsite(website);
      if (normalized) recordToWebsite.set(uid, normalized);
    }
  }

  log(`Found ${recordToWebsite.size} record_uids with website from Apollo (leads + linkedin_only)`);

  const recordsRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = recordsRows.slice(1);

  // Check if company_website column exists
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const recordsSheet = meta.data.sheets.find(s => s.properties.title === RECORDS_TAB);
  if (!recordsSheet) throw new Error(`Tab "${RECORDS_TAB}" not found`);
  const sheetId = recordsSheet.properties.sheetId;

  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1:${colLetter(Math.max(RECORDS_HEADERS.length, 40))}1`,
  });
  const existingHeaders = headerRes.data.values?.[0] || [];
  const companyWebsiteColIdx = RECORDS_HEADERS.indexOf('company_website');
  const colLetterForWebsite = colLetter(companyWebsiteColIdx + 1);

  if (existingHeaders[companyWebsiteColIdx]?.trim() !== 'company_website') {
    log('Inserting company_website column...');
    if (!dryRun) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: GOOGLE_SHEET_ID,
        requestBody: {
          requests: [{
            insertDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: companyWebsiteColIdx, endIndex: companyWebsiteColIdx + 1 },
            },
          }],
        },
      });
      await sheetsWriteWithRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: GOOGLE_SHEET_ID,
          range: `${RECORDS_TAB}!${colLetterForWebsite}1`,
          valueInputOption: 'RAW',
          requestBody: { values: [['company_website']] },
        })
      );
    }
  }

  const updates = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const uid = (row[REC_COL['record_uid']] || '').trim();
    const website = recordToWebsite.get(uid);
    const existingWebsite = (row[companyWebsiteColIdx] || '').trim();

    if (!website) continue;
    if (existingWebsite && normalizeWebsite(existingWebsite) === website) continue;

    const sheetRow = i + 2;
    updates.push({ range: `${colLetterForWebsite}${sheetRow}`, values: [[website]] });
  }

  log(`Records to update: ${updates.length}`);

  if (dryRun) {
    updates.slice(0, 5).forEach((u, i) => log(`  ${u.range}: ${u.values[0][0]}`));
    if (updates.length > 5) log(`  ... and ${updates.length - 5} more`);
    return;
  }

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
