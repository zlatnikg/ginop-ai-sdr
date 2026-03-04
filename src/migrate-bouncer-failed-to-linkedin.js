/**
 * migrate-bouncer-failed-to-linkedin.js — Move existing Bouncer-failed leads to linkedin_only.
 *
 * Finds leads with status 'new' and bouncer_score < 70 (already verified, failed),
 * moves them to linkedin_only sheet, removes from leads sheet, updates DB.
 *
 * Usage: node src/migrate-bouncer-failed-to-linkedin.js
 *        node src/migrate-bouncer-failed-to-linkedin.js --dry-run  # preview only
 */

import 'dotenv/config';
import {
  RECORDS_TAB, RECORDS_HEADERS,
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
} from './config.js';
import { cleanCompanyName } from './company-name.js';
import {
  initSheetsClient, ensureTab, getAllRows, appendRow,
  buildColIndex, sheetsWriteWithRetry,
} from './sheets-utils.js';
import { initDb, initLeadsTable, updateLeadStatus, closeDb } from './db.js';

const COL = buildColIndex(LEADS_HEADERS);
const REC_COL = buildColIndex(RECORDS_HEADERS);
const MIN_SCORE_FOR_OUTREACH = 70;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function leadsRowToLinkedInOnlyRow(row, cleanedNameByRecordUid, bouncerNote = '') {
  const now = new Date().toISOString();
  const recordUid = (row[COL['record_uid']] || '').trim();
  const companyName = row[COL['company_name']] || '';
  const cleanedCompanyName = cleanedNameByRecordUid.get(recordUid) || cleanCompanyName(companyName);
  return LINKEDIN_ONLY_HEADERS.map(h => {
    switch (h) {
      case 'lead_id': return row[COL['lead_id']] || '';
      case 'record_uid': return row[COL['record_uid']] || '';
      case 'company_name': return row[COL['company_name']] || '';
      case 'first_name': return row[COL['first_name']] || '';
      case 'last_name': return row[COL['last_name']] || '';
      case 'title': return row[COL['title']] || '';
      case 'seniority': return row[COL['seniority']] || '';
      case 'linkedin_url': return row[COL['linkedin_url']] || '';
      case 'company_website': return row[COL['company_website']] || '';
      case 'company_linkedin': return row[COL['company_linkedin']] || '';
      case 'industry': return row[COL['industry']] || '';
      case 'fokusz_1': return row[COL['fokusz_1']] || '';
      case 'fokusz_2': return row[COL['fokusz_2']] || '';
      case 'fokusz_3': return row[COL['fokusz_3']] || '';
      case 'osszefoglalo': return row[COL['osszefoglalo']] || '';
      case 'apollo_person_id': return row[COL['apollo_person_id']] || '';
      case 'apollo_org_id': return row[COL['apollo_org_id']] || '';
      case 'linkedin_status': return '';
      case 'added_to_linkedin_at': return '';
      case 'notes': return bouncerNote;
      case 'created_at': return row[COL['created_at']] || now;
      case 'updated_at': return now;
      case 'cleaned_company_name': return cleanedCompanyName;
      default: return '';
    }
  });
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const dryRun = process.argv.includes('--dry-run');
  log(`=== Migrate Bouncer-failed leads to linkedin_only ${dryRun ? '(DRY RUN)' : ''} ===`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);

  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1);
  const recordsRows = (await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length)).slice(1);
  const cleanedNameByRecordUid = new Map();
  for (const row of recordsRows) {
    const recordUid = (row[REC_COL['record_uid']] || '').trim();
    const companyName = row[REC_COL['beneficiary_name']] || '';
    if (!recordUid) continue;
    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
    cleanedNameByRecordUid.set(recordUid, cleaned);
  }

  const toMove = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const status = (row[COL['outreach_status']] || '').trim();
      const bouncerScore = row[COL['bouncer_score']];
      const score = parseInt(bouncerScore, 10);
      return status === 'new' && bouncerScore !== undefined && bouncerScore !== '' && score < MIN_SCORE_FOR_OUTREACH;
    });

  log(`Found ${toMove.length} Bouncer-failed leads to move`);
  if (toMove.length === 0) {
    closeDb();
    return;
  }

  if (dryRun) {
    toMove.slice(0, 5).forEach(({ row }, i) => {
      log(`  ${i + 1}. ${row[COL['email']]} | ${(row[COL['company_name']] || '').slice(0, 40)} | score: ${row[COL['bouncer_score']]}`);
    });
    if (toMove.length > 5) log(`  ... and ${toMove.length - 5} more`);
    closeDb();
    return;
  }

  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const leadsSheetId = meta.data.sheets.find(s => s.properties.title === LEADS_TAB)?.properties?.sheetId;
  if (leadsSheetId == null) throw new Error('Could not get leads sheet ID');

  for (const { row, sheetRowNum } of toMove) {
    const score = row[COL['bouncer_score']] || '0';
    const status = row[COL['bouncer_status']] || 'unknown';
    const bouncerNote = `Bouncer failed (score: ${score}, ${status})`;
    const liRow = leadsRowToLinkedInOnlyRow(row, cleanedNameByRecordUid, bouncerNote);
    await appendRow(sheets, LINKEDIN_ONLY_TAB, liRow);
    const leadId = row[COL['lead_id']];
    if (leadId) updateLeadStatus(leadId, 'linkedin_only');
  }

  const deleteRequests = toMove
    .map(({ sheetRowNum }) => ({ sheetId: leadsSheetId, row: sheetRowNum }))
    .sort((a, b) => b.row - a.row)
    .map(({ sheetId, row }) => ({
      deleteDimension: {
        range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
      },
    }));

  await sheetsWriteWithRetry(() => sheets.spreadsheets.batchUpdate({
    spreadsheetId: GOOGLE_SHEET_ID,
    requestBody: { requests: deleteRequests },
  }));

  closeDb();
  log(`Moved ${toMove.length} leads to linkedin_only.`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
