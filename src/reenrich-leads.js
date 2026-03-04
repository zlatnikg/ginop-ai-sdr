/**
 * reenrich-leads.js — Re-enrich existing leads in the sheet using Apollo person ID.
 *
 * Fixes leads that only have first_name but are missing last_name, email,
 * title, seniority, linkedin_url, industry due to the original enrichment
 * not passing the person ID.
 *
 * Usage:
 *   node src/reenrich-leads.js --limit 10    # test on 10
 *   node src/reenrich-leads.js               # all leads missing data
 */

import 'dotenv/config';
import {
  LEADS_TAB, LEADS_HEADERS, APOLLO_API_KEY, GOOGLE_SHEET_ID,
} from './config.js';
import {
  initSheetsClient, getAllRows, buildColIndex, colLetter, sheetsWriteWithRetry,
} from './sheets-utils.js';

const LCOL = buildColIndex(LEADS_HEADERS);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

async function enrichById(personId) {
  const res = await fetch('https://api.apollo.io/api/v1/people/match', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': APOLLO_API_KEY,
    },
    body: JSON.stringify({ id: personId }),
  });

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('retry-after') || '60', 10);
    log(`Rate limited, waiting ${retryAfter}s...`);
    await sleep(retryAfter * 1000);
    return enrichById(personId);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Apollo ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  return data.person || null;
}

async function main() {
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;

  log(`=== Re-enrich Leads (limit: ${limit === Infinity ? 'all' : limit}) ===`);

  const sheets = await initSheetsClient();
  const allRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const dataRows = allRows.slice(1); // skip header

  log(`Total leads in sheet: ${dataRows.length}`);

  // Find leads missing key data (last_name or email empty) but have apollo_person_id
  const toEnrich = [];
  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const personId = row[LCOL['apollo_person_id']] || '';
    const lastName = row[LCOL['last_name']] || '';
    const email = row[LCOL['email']] || '';

    if (personId && (!lastName || !email)) {
      toEnrich.push({ rowIdx: i + 2, row, personId }); // +2 for header + 1-indexed
    }
  }

  log(`Leads needing re-enrichment: ${toEnrich.length}`);
  const batch = toEnrich.slice(0, limit);
  log(`Processing: ${batch.length}`);

  let stats = { enriched: 0, withEmail: 0, noEmail: 0, errors: 0 };

  for (let i = 0; i < batch.length; i++) {
    const { rowIdx, row, personId } = batch[i];
    const firstName = row[LCOL['first_name']] || '';
    const companyName = row[LCOL['company_name']] || '';

    try {
      const p = await enrichById(personId);
      if (!p) {
        log(`  ✗ [${i + 1}/${batch.length}] ${firstName} @ ${companyName.slice(0, 30)} — no data returned`);
        stats.errors++;
        await sleep(800);
        continue;
      }

      // Build update values for the specific cells that need fixing
      const updates = {
        last_name: p.last_name || '',
        email: p.email || '',
        email_status: p.email ? 'pending' : 'no_email',
        title: p.title || '',
        seniority: p.seniority || '',
        department: (p.departments || []).join(', '),
        linkedin_url: p.linkedin_url || '',
        industry: p.organization?.industry || row[LCOL['industry']] || '',
        updated_at: new Date().toISOString(),
      };

      // Update each field in the sheet
      for (const [field, value] of Object.entries(updates)) {
        const colIdx = LCOL[field];
        if (colIdx === undefined) continue;
        const cell = `${colLetter(colIdx + 1)}${rowIdx}`;
        await sheetsWriteWithRetry(() =>
          sheets.spreadsheets.values.update({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: `${LEADS_TAB}!${cell}`,
            valueInputOption: 'RAW',
            requestBody: { values: [[value]] },
          })
        );
      }

      stats.enriched++;
      if (p.email) stats.withEmail++;
      else stats.noEmail++;

      const emailStatus = p.email ? `✉ ${p.email}` : '(no email)';
      log(`  ✓ [${i + 1}/${batch.length}] ${p.first_name} ${p.last_name || '?'} @ ${companyName.slice(0, 30)} — ${p.title || '?'} — ${emailStatus}`);

    } catch (e) {
      log(`  ✗ [${i + 1}/${batch.length}] ${firstName} @ ${companyName.slice(0, 30)} — ERROR: ${e.message}`);
      stats.errors++;
    }

    await sleep(1000);
  }

  log(`\n=== Re-enrichment Complete ===`);
  log(`Enriched: ${stats.enriched} | With email: ${stats.withEmail} | No email: ${stats.noEmail} | Errors: ${stats.errors}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
