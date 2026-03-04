/**
 * enrich.js — AI enrichment post-processing step.
 *
 * Reads all rows from the Google Sheet that are missing 'osszefoglalo',
 * fetches the project description from the source URL (or uses stored leiras),
 * calls GPT-4.1-mini to generate:
 *   - osszefoglalo: 1-sentence Hungarian summary of what they got funded for
 *   - fokusz_1/2/3: 3 innovation focus areas in főnévi igenév form for bullet lists
 *
 * Usage: npm run enrich
 * Optional: npm run enrich -- --limit 10   (test on first N rows)
 */

import 'dotenv/config';
import { google } from 'googleapis';
import { chromium } from 'playwright';
import fs from 'fs';
import { GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY_PATH, RECORDS_TAB, RECORDS_HEADERS } from './config.js';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const MODEL = 'gpt-4.1-mini';
const CONCURRENCY = 3; // parallel GPT calls (keep under Sheets write quota of 60/min)
const REQUEST_DELAY_MS = 1500; // delay between batches to stay under Sheets quota

// Column indices (0-based) derived from RECORDS_HEADERS
const COL = {};
RECORDS_HEADERS.forEach((h, i) => { COL[h] = i; });

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
function err(msg) { console.error(`[${new Date().toISOString()}] ERROR: ${msg}`); }

// ── Google Sheets ────────────────────────────────────────────────────────────

async function initSheets() {
  const keyPath = GOOGLE_SERVICE_ACCOUNT_KEY_PATH;
  if (!fs.existsSync(keyPath)) throw new Error(`Service account key not found: ${keyPath}`);
  const keyFile = JSON.parse(fs.readFileSync(keyPath, 'utf-8'));
  const auth = new google.auth.GoogleAuth({
    credentials: keyFile,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

/**
 * Ensure the records sheet has enough columns and the new headers are written.
 */
async function ensureSheetColumns(sheets) {
  // Get sheet metadata to check current column count
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const recordsSheet = meta.data.sheets.find(s => s.properties.title === RECORDS_TAB);
  if (!recordsSheet) throw new Error(`Sheet tab "${RECORDS_TAB}" not found`);

  const sheetId = recordsSheet.properties.sheetId;
  const currentCols = recordsSheet.properties.gridProperties.columnCount;
  const neededCols = RECORDS_HEADERS.length;

  // Expand columns if needed
  if (currentCols < neededCols) {
    log(`Expanding sheet from ${currentCols} to ${neededCols} columns...`);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: {
        requests: [{
          updateSheetProperties: {
            properties: { sheetId, gridProperties: { columnCount: neededCols + 5 } },
            fields: 'gridProperties.columnCount',
          },
        }],
      },
    });
  }

  // Write/update header row to include new columns
  await sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [RECORDS_HEADERS] },
  });
  log('Sheet columns verified and headers updated');
}

async function getAllRows(sheets) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!A:${colLetter(RECORDS_HEADERS.length)}`,
  });
  return res.data.values || [];
}

async function sheetsWriteWithRetry(fn, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt < retries && e.message?.includes('Quota exceeded')) {
        const wait = 15000 * (attempt + 1); // 15s, 30s, 45s, 60s
        warn(`Sheets quota hit, retrying in ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
      } else {
        throw e;
      }
    }
  }
}

async function writeEnrichmentToRow(sheets, rowNum, osszefoglalo, fokusz1, fokusz2, fokusz3) {
  const oszCol = colLetter(COL['osszefoglalo'] + 1);
  const f3Col = colLetter(COL['fokusz_3'] + 1);
  await sheetsWriteWithRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!${oszCol}${rowNum}:${f3Col}${rowNum}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[osszefoglalo, fokusz1, fokusz2, fokusz3]] },
  }));
}

async function writeLeirasToRow(sheets, rowNum, leiras) {
  const col = colLetter(COL['leiras'] + 1);
  await sheetsWriteWithRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${RECORDS_TAB}!${col}${rowNum}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[leiras]] },
  }));
}

function colLetter(n) {
  // Convert 1-based column number to A1 letter notation
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// ── Project description fetching ─────────────────────────────────────────────

async function fetchLeirasFromPage(browser, sourceUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(sourceUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Wait for __NEXT_DATA__ to be present (it's a hidden script tag, so state: 'attached')
    await page.waitForSelector('script#__NEXT_DATA__', { state: 'attached', timeout: 15000 });
    const leiras = await page.evaluate(() => {
      const el = document.querySelector('script#__NEXT_DATA__');
      if (!el) return null;
      const data = JSON.parse(el.textContent);
      return data?.props?.pageProps?.projectData?.projekt_osszefoglalas || null;
    });
    return leiras || '';
  } catch (e) {
    warn(`Failed to fetch description from ${sourceUrl}: ${e.message}`);
    return '';
  } finally {
    await context.close();
  }
}

// ── GPT enrichment ───────────────────────────────────────────────────────────

async function enrichWithGPT(leiras, beneficiaryName, projectTitle) {
  const prompt = `Te egy B2B értékesítési asszisztens vagy egy AI ügynökségnél, aki magyar nyelvű pályázati projektleírásokat elemez.

Az ügynökség KIZÁRÓLAG digitális, szoftveres és AI-alapú szolgáltatásokat nyújt, például:
- mesterséges intelligencia és gépi tanulás alkalmazása
- folyamatok digitalizálása és automatizálása szoftverrel
- weboldalak, webshopok, digitális platformok fejlesztése
- vállalatirányítási és ügyviteli rendszerek (ERP, CRM, stb.)
- adatelemzés, riportálás, üzleti intelligencia
- digitális marketing és online jelenlét

NEM nyújt az ügynökség fizikai, gyártási vagy hardveres szolgáltatásokat (gépbeszerzés, gyártósor, építkezés, anyagbeszerzés stb.).

Az alábbi szöveg egy magyar vállalkozás innovációs pályázatának leírása, amelyre EU-s támogatást nyert.
Cég neve: ${beneficiaryName}
Projekt címe: ${projectTitle}

Feladatod:
1. Írj egy tömör, 1 mondatos magyar összefoglalót arról, MIRE kapott támogatást a cég. Kezdd így: "A cég támogatást nyert..."
2. Azonosítsd azt a legfeljebb 3 területet, ahol az ügynökség TÉNYLEGESEN TUDNA SEGÍTENI ennek a cégnek — kizárólag digitális, szoftveres vagy AI-alapú megoldásokkal. Ezeket főnévi igenév formában add meg (pl. "digitális dokumentumkezelés bevezetése", "webshop fejlesztése és integrálása"), hogy természetesen illeszkedjenek egy ilyen mondatba:
"a következő innovációkkal segítjük ügyfeleinket:
• [fókusz_1]
• [fókusz_2]
• [fókusz_3]"

Fontos szabályok:
- Ha a projekt tisztán fizikai/gyártási jellegű és SEMMILYEN digitális vonatkozása nincs, akkor a fókuszokat a cég iparágából vezess le (pl. "gyártási folyamatok digitalizálása", "készletgazdálkodás automatizálása").
- Soha ne szerepeljen gépbeszerzés, hardver, fizikai infrastruktúra vagy anyagbeszerzés a fókuszokban.
- Mindig legyen mind a 3 fókusz kitöltve.

Válaszolj CSAK ebben a JSON formátumban, semmi más szöveg:
{
  "osszefoglalo": "...",
  "fokusz_1": "...",
  "fokusz_2": "...",
  "fokusz_3": "..."
}

Projektleírás:
${leiras.slice(0, 4000)}`;

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      response_format: { type: 'json_object' },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`OpenAI API error ${res.status}: ${errBody}`);
  }

  const data = await res.json();
  const parsed = JSON.parse(data.choices[0].message.content);
  return {
    osszefoglalo: parsed.osszefoglalo || '',
    fokusz_1: parsed.fokusz_1 || '',
    fokusz_2: parsed.fokusz_2 || '',
    fokusz_3: parsed.fokusz_3 || '',
    tokens: data.usage?.total_tokens || 0,
  };
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set in .env');
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;
  const reprocess = args.includes('--reprocess');

  log('=== Enrich: AI post-processing ===');
  log(`Model: ${MODEL} | Concurrency: ${CONCURRENCY}${reprocess ? ' | Mode: REPROCESS ALL' : ''}`);

  const sheets = await initSheets();
  log('Google Sheets connected');
  await ensureSheetColumns(sheets);

  const allRows = await getAllRows(sheets);
  const headerRow = allRows[0];
  const dataRows = allRows.slice(1); // skip header

  log(`Total rows in sheet: ${dataRows.length}`);

  // Find rows that need enrichment
  // --reprocess: re-enrich all rows (overwrite existing AI columns)
  // default: only rows where osszefoglalo is empty
  const osszCol = COL['osszefoglalo'];
  const toEnrich = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 })) // +2: 1 for header, 1 for 1-based
    .filter(({ row }) => reprocess || !row[osszCol] || row[osszCol].trim() === '')
    .slice(0, limit);

  log(`Rows to enrich: ${toEnrich.length}`);
  if (toEnrich.length === 0) {
    log('Nothing to enrich. All rows already have osszefoglalo. Use --reprocess to overwrite.');
    return;
  }

  // Launch browser for fetching descriptions of rows missing leiras
  const browser = await chromium.launch({ headless: true });

  let totalTokens = 0;
  let success = 0;
  let failed = 0;

  // Process in batches for concurrency
  for (let i = 0; i < toEnrich.length; i += CONCURRENCY) {
    const batch = toEnrich.slice(i, i + CONCURRENCY);

    await Promise.all(batch.map(async ({ row, sheetRowNum }) => {
      const beneficiaryName = row[COL['beneficiary_name']] || '';
      const projectTitle = row[COL['project_title']] || '';
      const sourceUrl = row[COL['source_url']] || '';
      let leiras = row[COL['leiras']] || '';

      try {
        // Fetch description from live page if not already stored
        if (!leiras) {
          leiras = await fetchLeirasFromPage(browser, sourceUrl);
          if (leiras) {
            await writeLeirasToRow(sheets, sheetRowNum, leiras);
          }
        }

        if (!leiras) {
          warn(`Row ${sheetRowNum} (${beneficiaryName}): no description available, skipping`);
          failed++;
          return;
        }

        const result = await enrichWithGPT(leiras, beneficiaryName, projectTitle);
        await writeEnrichmentToRow(sheets, sheetRowNum,
          result.osszefoglalo, result.fokusz_1, result.fokusz_2, result.fokusz_3);

        totalTokens += result.tokens;
        success++;
        log(`✓ Row ${sheetRowNum} (${beneficiaryName.slice(0, 50)})`);
      } catch (e) {
        err(`Row ${sheetRowNum} (${beneficiaryName}): ${e.message}`);
        failed++;
      }
    }));

    if (i + CONCURRENCY < toEnrich.length) {
      await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
    }

    log(`Progress: ${Math.min(i + CONCURRENCY, toEnrich.length)}/${toEnrich.length} | tokens so far: ${totalTokens}`);
  }

  await browser.close();

  const estimatedCost = (totalTokens / 1_000_000 * 0.40).toFixed(4); // $0.40/1M tokens for 4.1-mini
  log(`\n=== Enrich Complete ===`);
  log(`Success: ${success} | Failed: ${failed} | Total tokens: ${totalTokens} | Est. cost: $${estimatedCost}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
