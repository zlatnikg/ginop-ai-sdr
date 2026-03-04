/**
 * dedupe-leads-by-seniority.js — For orgs with >5 leads, keep top 5 by seniority, remove the rest.
 *
 * Seniority (keep): founder, CEO, CTO, CFO, COO, CMO, owner, tulajdonos, ügyvezető,
 * VP, Director, Igazgató, IT, informatikai, manager, head, lead, senior.
 *
 * Usage:
 *   npm run dedupe:seniority              # dry run (log only)
 *   npm run dedupe:seniority -- --apply   # actually delete rows from sheet + DB
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
} from './config.js';
import { initSheetsClient, getAllRows, buildColIndex, sheetsWriteWithRetry } from './sheets-utils.js';
import { initDb, initLeadsTable, closeDb, deleteLead } from './db.js';

const MAX_LEADS_PER_ORG = 5;

const L = buildColIndex(LEADS_HEADERS);
const LI = buildColIndex(LINKEDIN_ONLY_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }

/**
 * Score by title/seniority. Higher = keep. Prioritize: founder, CEO, VP, Director,
 * Igazgató, Tulajdonos, Ügyvezető, IT, informatikai, manager, head, lead, senior.
 */
function scoreSeniority(title, seniority) {
  const t = (title || '').toLowerCase();
  const s = (seniority || '').toLowerCase();
  const combined = `${t} ${s}`;

  let score = 0;
  // Top tier: C-suite, founder, owner
  if (/\b(ceo|cto|cfo|coo|cmo|founder|owner|tulajdonos|ügyvezető|president)\b/.test(combined)) score = 100;
  else if (/\b(vp|vice president|director|igazgató|head of)\b/.test(combined)) score = 80;
  else if (/\b(manager|vezető|lead)\b/.test(combined)) score = 60;
  else if (/\b(senior|sr\.)\b/.test(combined)) score = 40;
  // Keep IT / informatikai (user requested)
  if (/\b(it|informatikai|informatika|developer|fejlesztő)\b/.test(combined)) score = Math.max(score, 50);
  return score;
}

async function main() {
  const apply = process.argv.includes('--apply');
  if (!apply) log('DRY RUN — use --apply to actually delete rows');

  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();

  const leadRows = (await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length)).slice(1);
  const liRows = (await getAllRows(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS.length)).slice(1);

  // Build unified list with tab, sheetRow (1-based), org_id, title, seniority, lead_id
  const all = [];
  leadRows.forEach((row, i) => {
    const oid = (row[L.apollo_org_id] || '').trim();
    if (!oid) return;
    all.push({
      tab: LEADS_TAB,
      sheetRow: i + 2,
      orgId: oid,
      title: row[L.title] || '',
      seniority: row[L.seniority] || '',
      leadId: row[L.lead_id] || '',
      company: row[L.company_name] || '',
      name: [row[L.first_name], row[L.last_name]].filter(Boolean).join(' '),
    });
  });
  liRows.forEach((row, i) => {
    const oid = (row[LI.apollo_org_id] || '').trim();
    if (!oid) return;
    all.push({
      tab: LINKEDIN_ONLY_TAB,
      sheetRow: i + 2,
      orgId: oid,
      title: row[LI.title] || '',
      seniority: row[LI.seniority] || '',
      leadId: row[LI.lead_id] || '',
      company: row[LI.company_name] || '',
      name: [row[LI.first_name], row[LI.last_name]].filter(Boolean).join(' '),
    });
  });

  // Group by org
  const byOrg = {};
  for (const item of all) {
    if (!byOrg[item.orgId]) byOrg[item.orgId] = [];
    byOrg[item.orgId].push(item);
  }

  const orgsOver5 = Object.entries(byOrg).filter(([, items]) => items.length > MAX_LEADS_PER_ORG);
  log(`Orgs with >${MAX_LEADS_PER_ORG} leads: ${orgsOver5.length} — keeping top ${MAX_LEADS_PER_ORG} by seniority per org`);

  const toDelete = []; // { tab, sheetRow, leadId, company, name, title, score }

  for (const [orgId, items] of orgsOver5) {
    const scored = items.map(it => ({
      ...it,
      score: scoreSeniority(it.title, it.seniority),
    }));
    scored.sort((a, b) => b.score - a.score);
    const keep = scored.slice(0, MAX_LEADS_PER_ORG);
    const remove = scored.slice(MAX_LEADS_PER_ORG);
    for (const r of remove) {
      toDelete.push({ ...r, keptCount: keep.length });
    }
  }

  log(`Rows to remove: ${toDelete.length}`);

  if (toDelete.length === 0) {
    log('Nothing to remove.');
    closeDb();
    return;
  }

  // Log sample
  log('\nSample removals (first 10):');
  toDelete.slice(0, 10).forEach((r, i) => {
    log(`  ${i + 1}. [${r.tab}] row ${r.sheetRow} | ${r.company?.slice(0, 35)} | ${r.title?.slice(0, 40)} | score=${r.score}`);
  });

  if (!apply) {
    log('\nRun with --apply to delete these rows.');
    closeDb();
    return;
  }

  // Get sheet IDs for deleteDimension
  const meta = await sheets.spreadsheets.get({ spreadsheetId: GOOGLE_SHEET_ID });
  const leadsSheetId = meta.data.sheets.find(s => s.properties.title === LEADS_TAB)?.properties?.sheetId;
  const liSheetId = meta.data.sheets.find(s => s.properties.title === LINKEDIN_ONLY_TAB)?.properties?.sheetId;
  if (leadsSheetId == null || liSheetId == null) throw new Error('Could not get sheet IDs');

  // Build delete requests. Must delete in descending row order per sheet.
  const leadsDeletes = toDelete.filter(d => d.tab === LEADS_TAB).map(d => ({ sheetId: leadsSheetId, row: d.sheetRow }));
  const liDeletes = toDelete.filter(d => d.tab === LINKEDIN_ONLY_TAB).map(d => ({ sheetId: liSheetId, row: d.sheetRow }));

  const sortDesc = (a, b) => b.row - a.row;
  leadsDeletes.sort(sortDesc);
  liDeletes.sort(sortDesc);

  const requests = [
    ...leadsDeletes.map(({ sheetId, row }) => ({
      deleteDimension: {
        range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
      },
    })),
    ...liDeletes.map(({ sheetId, row }) => ({
      deleteDimension: {
        range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
      },
    })),
  ];

  if (requests.length > 0) {
    await sheetsWriteWithRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: GOOGLE_SHEET_ID,
      requestBody: { requests },
    }));
    log(`Deleted ${requests.length} rows from sheet.`);
  }

  // Remove from SQLite leads table
  let deletedFromDb = 0;
  for (const d of toDelete) {
    if (deleteLead(d.leadId)) deletedFromDb++;
  }
  log(`Deleted ${deletedFromDb} rows from SQLite leads.`);

  closeDb();
  log('Done.');
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
