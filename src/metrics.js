/**
 * metrics.js — Commercial metrics dashboard (CLI output).
 *
 * Funnel: records → Apollo found → verified → sent → replied → meetings → SQL
 * Costs: Apollo credits (est.), Bouncer spend (est.), cost per meeting
 *
 * Usage: npm run metrics
 *        node src/metrics.js
 */

import 'dotenv/config';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
  LEADS_TAB, LEADS_HEADERS,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, buildColIndex,
} from './sheets-utils.js';
import { initDb, initLeadsTable, closeDb, getApolloStats } from './db.js';

const COL = buildColIndex(LEADS_HEADERS);

// Cost assumptions (update as needed)
const APOLLO_CREDIT_COST = 0.01; // ~$0.01/credit (bulk_match)
const BOUNCER_VERIFY_COST = 0.002; // ~$0.002/verify (check Bouncer pricing)

function log(msg) { console.log(msg); }

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  initDb();
  initLeadsTable();

  const sheets = await initSheetsClient();
  await ensureTab(sheets, RECORDS_TAB, RECORDS_HEADERS);
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);

  const recordsRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const leadsRows = await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length);
  const recordsCount = Math.max(0, recordsRows.length - 1);
  const leadsData = leadsRows.slice(1);

  const byStatus = (status) =>
    leadsData.filter(row => (row[COL['outreach_status']] || '').trim() === status).length;

  const hasReplied = leadsData.filter(row => (row[COL['replied_at']] || '').trim()).length;
  const meetingBooked = leadsData.filter(row =>
    ['meeting_booked', 'qualified'].includes((row[COL['outreach_status']] || '').trim())
  ).length;
  const qualified = byStatus('qualified');

  const apolloStats = getApolloStats();
  const apolloCompaniesFound = apolloStats?.found ?? 0;
  const apolloCompaniesSkipped = apolloStats?.skipped ?? 0;
  const verified = byStatus('verified') + byStatus('queued_instantly') + byStatus('sent') +
    byStatus('replied') + byStatus('meeting_booked') + byStatus('qualified');
  const sent = byStatus('queued_instantly') + byStatus('sent') + byStatus('replied') +
    byStatus('meeting_booked') + byStatus('qualified');

  const apolloCreditsUsed = leadsData.length; // 1 credit per bulk_match reveal
  const bouncerVerifies = leadsData.filter(row =>
    (row[COL['bouncer_score']] || '').trim() !== ''
  ).length;
  const apolloCost = apolloCreditsUsed * APOLLO_CREDIT_COST;
  const bouncerCost = bouncerVerifies * BOUNCER_VERIFY_COST;
  const totalCost = apolloCost + bouncerCost;
  const costPerMeeting = meetingBooked > 0 ? (totalCost / meetingBooked).toFixed(2) : '—';

  log('');
  log('╔══════════════════════════════════════════════════════════════╗');
  log('║              GINOP OUTBOUND — COMMERCIAL METRICS            ║');
  log('╚══════════════════════════════════════════════════════════════╝');
  log('');
  log('  FUNNEL');
  log('  ─────────────────────────────────────────────────────────');
  log(`  Records (enriched)     ${String(recordsCount).padStart(6)}`);
  log(`  Apollo companies found${String(apolloCompaniesFound).padStart(6)}`);
  log(`  Apollo skipped (score) ${String(apolloCompaniesSkipped).padStart(6)}`);
  log(`  Leads (email)          ${String(leadsData.length).padStart(6)}`);
  log(`  Verified (Bouncer)     ${String(verified).padStart(6)}`);
  log(`  Sent (Instantly)       ${String(sent).padStart(6)}`);
  log(`  Replied                ${String(hasReplied).padStart(6)}`);
  log(`  Meeting booked         ${String(meetingBooked).padStart(6)}`);
  log(`  Qualified / SQL        ${String(qualified).padStart(6)}`);
  log('');
  log('  COSTS (estimated)');
  log('  ─────────────────────────────────────────────────────────');
  log(`  Apollo credits used    ${String(apolloCreditsUsed).padStart(6)}  (~$${apolloCost.toFixed(2)})`);
  log(`  Bouncer verifies       ${String(bouncerVerifies).padStart(6)}  (~$${bouncerCost.toFixed(2)})`);
  log(`  Total spend            —        ~$${totalCost.toFixed(2)}`);
  log(`  Cost per meeting       —        $${costPerMeeting}`);
  log('');
  log('  Run: npm run metrics');
  log('');

  closeDb();
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
