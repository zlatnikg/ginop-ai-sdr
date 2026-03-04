/**
 * Shared Google Sheets utilities used by pipeline scripts.
 */

import { google } from 'googleapis';
import fs from 'fs';
import { GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY_PATH } from './config.js';

export function colLetter(n) {
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function buildColIndex(headers) {
  const col = {};
  headers.forEach((h, i) => { col[h] = i; });
  return col;
}

export async function initSheetsClient() {
  const keyFile = JSON.parse(fs.readFileSync(GOOGLE_SERVICE_ACCOUNT_KEY_PATH, 'utf-8'));
  const auth = new google.auth.GoogleAuth({
    credentials: keyFile,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

export async function ensureTab(sheets, tabName, headers) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const exists = meta.data.sheets.some(s => s.properties.title === tabName);

  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: tabName } } }] },
    });
  }

  // Ensure enough columns
  const sheet = (await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID }))
    .data.sheets.find(s => s.properties.title === tabName);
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

  // Only write headers if tab is new or existing headers don't match (avoid overwriting manual edits)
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
  }
}

export async function getAllRows(sheets, tabName, numCols) {
  const range = `${tabName}!A:${colLetter(numCols)}`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range,
  });
  return res.data.values || [];
}

export async function sheetsWriteWithRetry(fn, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt < retries && e.message?.includes('Quota exceeded')) {
        const wait = 15000 * (attempt + 1);
        console.warn(`Sheets quota hit, retrying in ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
      } else {
        throw e;
      }
    }
  }
}

export async function appendRow(sheets, tabName, row) {
  return sheetsWriteWithRetry(() => sheets.spreadsheets.values.append({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${tabName}!A:A`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  }));
}

export async function updateCells(sheets, tabName, range, values) {
  return sheetsWriteWithRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${tabName}!${range}`,
    valueInputOption: 'RAW',
    requestBody: { values },
  }));
}

/** Batch update multiple cells. Each item: { range, values }. Reduces quota hits vs per-cell updates. */
export async function batchUpdateCells(sheets, tabName, updates) {
  if (updates.length === 0) return;
  const data = updates.map(({ range, values }) => ({
    range: `${tabName}!${range}`,
    values: Array.isArray(values[0]) ? values : [values],
  }));
  return sheetsWriteWithRetry(() => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: GOOGLE_SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  }));
}
