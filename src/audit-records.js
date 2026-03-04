/**
 * audit-records.js — Quick audit of records tab (decision_date distribution).
 *
 * Usage: node src/audit-records.js
 */

import 'dotenv/config';
import { GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS } from './config.js';
import { initSheetsClient, getAllRows, buildColIndex } from './sheets-utils.js';

const REC_COL = buildColIndex(RECORDS_HEADERS);

function log(msg) { console.log(msg); }

function parseDate(d) {
  if (!d || typeof d !== 'string') return null;
  const m = d.match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : null;
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const sheets = await initSheetsClient();
  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1);

  const now = new Date();
  const threeMonthsAgo = new Date(now);
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  const cutoff = threeMonthsAgo.toISOString().slice(0, 10);

  const byMonth = {};
  let recent = 0;
  let noDate = 0;
  const recentBeneficiaries = [];

  for (const row of dataRows) {
    const decisionDate = parseDate(row[REC_COL['decision_date']] || '');
    const beneficiary = row[REC_COL['beneficiary_name']] || '';
    const callCode = row[REC_COL['call_code']] || '';

    if (!decisionDate) {
      noDate++;
      continue;
    }

    const month = decisionDate.slice(0, 7);
    byMonth[month] = (byMonth[month] || 0) + 1;

    if (decisionDate >= cutoff) {
      recent++;
      recentBeneficiaries.push({ decisionDate, beneficiary: beneficiary.slice(0, 50), callCode });
    }
  }

  log('\n=== Records Tab Audit ===');
  log(`Total rows: ${dataRows.length}`);
  log(`No decision_date: ${noDate}`);
  log(`Decision date in last 3 months (>= ${cutoff}): ${recent}`);
  log('\nBy month (newest first):');
  for (const m of Object.keys(byMonth).sort().reverse().slice(0, 12)) {
    log(`  ${m}: ${byMonth[m]}`);
  }
  if (recentBeneficiaries.length > 0) {
    log(`\nRecent (last 3 months) — first 15:`);
    recentBeneficiaries.sort((a, b) => b.decisionDate.localeCompare(a.decisionDate));
    for (const r of recentBeneficiaries.slice(0, 15)) {
      log(`  ${r.decisionDate} | ${r.callCode} | ${r.beneficiary}`);
    }
  }
  log('');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
