import { google } from 'googleapis';
import fs from 'fs';
import { log, warn, error } from './logger.js';
import {
  GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY_PATH,
  RECORDS_TAB, RUNS_TAB, RECORDS_HEADERS, RUNS_HEADERS,
} from './config.js';
import { colLetter } from './sheets-utils.js';
import { normalizeWebsite } from './website-scraper.js';

let sheets = null;
let sheetsAuth = null;

export async function initSheets() {
  if (!GOOGLE_SHEET_ID) {
    warn('GOOGLE_SHEET_ID not set - sheets integration disabled');
    return false;
  }

  try {
    const keyPath = GOOGLE_SERVICE_ACCOUNT_KEY_PATH;
    if (!fs.existsSync(keyPath)) {
      warn(`Service account key not found at ${keyPath} - sheets integration disabled`);
      return false;
    }

    const keyFile = JSON.parse(fs.readFileSync(keyPath, 'utf-8'));
    sheetsAuth = new google.auth.GoogleAuth({
      credentials: keyFile,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    sheets = google.sheets({ version: 'v4', auth: sheetsAuth });
    log('Google Sheets initialized');

    // Ensure tabs exist with headers
    await ensureTab(RECORDS_TAB, RECORDS_HEADERS);
    await ensureTab(RUNS_TAB, RUNS_HEADERS);

    return true;
  } catch (e) {
    error(`Sheets init failed: ${e.message}`);
    return false;
  }
}

async function ensureTab(tabName, headers) {
  try {
    // Check if tab exists
    const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
    const exists = meta.data.sheets.some(s => s.properties.title === tabName);

    if (!exists) {
      // Create tab
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: GOOGLE_SHEET_ID,
        requestBody: {
          requests: [{ addSheet: { properties: { title: tabName } } }],
        },
      });
      log(`Created tab: ${tabName}`);

      // Add headers
      await sheets.spreadsheets.values.update({
        spreadsheetId: GOOGLE_SHEET_ID,
        range: `${tabName}!A1`,
        valueInputOption: 'RAW',
        requestBody: { values: [headers] },
      });
      log(`Added headers to ${tabName}`);
    } else {
      // Ensure enough columns and verify headers
      const sheet = meta.data.sheets.find(s => s.properties.title === tabName);
      const currentCols = sheet?.properties?.gridProperties?.columnCount || 26;
      if (currentCols < headers.length + 5) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: GOOGLE_SHEET_ID,
          requestBody: {
            requests: [{
              updateSheetProperties: {
                properties: {
                  sheetId: sheet.properties.sheetId,
                  gridProperties: { columnCount: headers.length + 5 },
                },
                fields: 'gridProperties.columnCount',
              },
            }],
          },
        });
      }
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId: GOOGLE_SHEET_ID,
        range: `${tabName}!A1:${colLetter(headers.length)}1`,
      });
      const existingHeaders = res.data.values?.[0] || [];
      const headersMatch = existingHeaders.length >= headers.length &&
        headers.every((h, i) => (existingHeaders[i] || '').trim() === (h || '').trim());
      if (!headersMatch) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: GOOGLE_SHEET_ID,
          range: `${tabName}!A1`,
          valueInputOption: 'RAW',
          requestBody: { values: [headers] },
        });
        log(`Added missing headers to ${tabName}`);
      }
    }
  } catch (e) {
    error(`ensureTab(${tabName}) failed: ${e.message}`);
  }
}

/**
 * Build index of record_uid -> row number from the records sheet.
 * Row numbers are 1-indexed (row 1 = headers, row 2 = first data).
 */
export async function buildRowIndex() {
  if (!sheets) return new Map();

  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${RECORDS_TAB}!A:A`,
    });

    const index = new Map();
    const rows = res.data.values || [];
    for (let i = 1; i < rows.length; i++) { // skip header
      const uid = rows[i]?.[0];
      if (uid) {
        index.set(uid, i + 1); // 1-indexed, +1 because sheets rows start at 1
      }
    }

    log(`Sheet row index built: ${index.size} existing records`);
    return index;
  } catch (e) {
    error(`buildRowIndex failed: ${e.message}`);
    return new Map();
  }
}

/** Pipeline-populated columns: scraper must not overwrite these on update. */
const PIPELINE_COLUMNS = ['company_website', 'contacts_found', 'apollo_status'];

/**
 * Sanitize company_website: only URLs or empty — never project titles or other text.
 */
function sanitizeCompanyWebsite(val) {
  const normalized = normalizeWebsite(val || '');
  return normalized || '';
}

/**
 * Convert a record object to a row array matching RECORDS_HEADERS order.
 * company_website: only URLs or empty — never project titles or other text.
 */
function recordToRow(record, existingRow = null) {
  return RECORDS_HEADERS.map((h, i) => {
    if (h === 'company_website') {
      const fromRecord = sanitizeCompanyWebsite(record[h]);
      if (existingRow && fromRecord === '') {
        const existing = sanitizeCompanyWebsite(existingRow[i]);
        return existing || '';
      }
      return fromRecord;
    }
    if (existingRow && PIPELINE_COLUMNS.includes(h)) {
      const existing = (existingRow[i] || '').trim();
      if (existing) return existing;
    }
    const val = record[h];
    return val !== undefined && val !== null ? String(val) : '';
  });
}

/**
 * Append a new record row.
 * Returns the row number where it was appended.
 */
export async function appendRecord(record) {
  if (!sheets) return null;

  try {
    const row = recordToRow(record);
    const res = await sheets.spreadsheets.values.append({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${RECORDS_TAB}!A:A`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });

    // Parse the updated range to get row number
    const updatedRange = res.data.updates?.updatedRange || '';
    const rowMatch = updatedRange.match(/!A(\d+)/);
    const rowNum = rowMatch ? parseInt(rowMatch[1], 10) : null;

    return rowNum;
  } catch (e) {
    error(`appendRecord failed: ${e.message}`);
    return null;
  }
}

/**
 * Update an existing record row.
 * Preserves company_website, contacts_found, apollo_status (pipeline-populated).
 */
export async function updateRecord(record, rowNum) {
  if (!sheets) return;

  try {
    const numCols = RECORDS_HEADERS.length;
    const rangeForRow = `${RECORDS_TAB}!A${rowNum}:${colLetter(numCols)}${rowNum}`;
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: rangeForRow,
    });
    const existingRow = (res.data.values || [])[0] || [];
    const row = recordToRow(record, existingRow);
    await sheets.spreadsheets.values.update({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${RECORDS_TAB}!A${rowNum}`,
      valueInputOption: 'RAW',
      requestBody: { values: [row] },
    });
  } catch (e) {
    error(`updateRecord row ${rowNum} failed: ${e.message}`);
  }
}

/**
 * Append a run log entry to the runs tab.
 */
export async function appendRunLog(runData) {
  if (!sheets) return;

  try {
    const row = RUNS_HEADERS.map(h => {
      const val = runData[h];
      return val !== undefined && val !== null ? String(val) : '';
    });

    await sheets.spreadsheets.values.append({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${RUNS_TAB}!A:A`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });

    log('Run log appended to sheet');
  } catch (e) {
    error(`appendRunLog failed: ${e.message}`);
  }
}

export function isSheetsEnabled() {
  return sheets !== null;
}
