/**
 * sync-db-with-sheet.js — Sync SQLite with Google Sheet (bidirectional).
 *
 * 1. Sheet is source of truth: remove from DB any lead_id not in sheet (orphan prune)
 * 2. Add to DB any lead_id in sheet but not in DB (e.g. Instantly-synced leads)
 *
 * Usage: node src/sync-db-with-sheet.js
 */

import 'dotenv/config';
import crypto from 'crypto';
import {
  GOOGLE_SHEET_ID, LEADS_TAB, LEADS_HEADERS,
  LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS,
} from './config.js';
import { initSheetsClient, ensureTab, getAllRows, buildColIndex } from './sheets-utils.js';
import { initDb, initLeadsTable, getAllLeadIds, deleteLead, upsertLead, closeDb } from './db.js';

const LEADS_COL = buildColIndex(LEADS_HEADERS);
const LI_COL = buildColIndex(LINKEDIN_ONLY_HEADERS);

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function simpleHash(data) {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set in .env');

  log('=== Sync DB with Sheet ===');

  initDb();
  initLeadsTable();

  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_TAB, LEADS_HEADERS);
  await ensureTab(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS);

  // Collect all lead_ids + row data from both tabs
  const sheetLeadIds = new Set();
  const sheetLeadsData = []; // { lead_id, record_uid, company_name, cleaned_company_name, email, outreach_status, tab }

  const leadsRows = (await getAllRows(sheets, LEADS_TAB, LEADS_HEADERS.length)).slice(1);
  for (const row of leadsRows) {
    const id = (row[LEADS_COL['lead_id']] || '').trim();
    if (id) {
      sheetLeadIds.add(id);
      sheetLeadsData.push({
        lead_id: id,
        record_uid: (row[LEADS_COL['record_uid']] || '').trim(),
        company_name: (row[LEADS_COL['company_name']] || '').trim(),
        cleaned_company_name: (row[LEADS_COL['cleaned_company_name']] || '').trim(),
        email: (row[LEADS_COL['email']] || '').trim(),
        outreach_status: (row[LEADS_COL['outreach_status']] || '').trim() || 'new',
        tab: LEADS_TAB,
      });
    }
  }

  const liRows = (await getAllRows(sheets, LINKEDIN_ONLY_TAB, LINKEDIN_ONLY_HEADERS.length)).slice(1);
  for (const row of liRows) {
    const id = (row[LI_COL['lead_id']] || '').trim();
    if (id) {
      sheetLeadIds.add(id);
      sheetLeadsData.push({
        lead_id: id,
        record_uid: (row[LI_COL['record_uid']] || '').trim(),
        company_name: (row[LI_COL['company_name']] || '').trim(),
        cleaned_company_name: (row[LI_COL['cleaned_company_name']] || '').trim(),
        email: '',
        outreach_status: 'linkedin_only',
        tab: LINKEDIN_ONLY_TAB,
      });
    }
  }

  log(`Lead IDs in sheet (leads + linkedin_only): ${sheetLeadIds.size}`);

  const dbLeadIds = new Set(getAllLeadIds());
  log(`Lead IDs in DB: ${dbLeadIds.size}`);

  // 1. Remove orphaned (in DB but not in sheet)
  const toDelete = [...dbLeadIds].filter(id => !sheetLeadIds.has(id));
  log(`Orphaned in DB (not in sheet): ${toDelete.length}`);
  if (toDelete.length > 0) {
    toDelete.forEach(id => log(`  - ${id}`));
  }

  let deleted = 0;
  for (const leadId of toDelete) {
    if (deleteLead(leadId)) deleted++;
  }

  // 2. Add missing (in sheet but not in DB)
  const toAdd = sheetLeadsData.filter(d => !dbLeadIds.has(d.lead_id));
  log(`In sheet but not in DB: ${toAdd.length}`);

  let added = 0;
  for (const d of toAdd) {
    upsertLead({
      lead_id: d.lead_id,
      record_uid: d.record_uid || d.lead_id,
      company_name: d.company_name || null,
      cleaned_company_name: d.cleaned_company_name || null,
      apollo_person_id: '',
      email: d.email || null,
      data_hash: simpleHash({ lead_id: d.lead_id, email: d.email, company_name: d.company_name }),
      outreach_status: d.outreach_status === 'linkedin_only' ? 'linkedin_only' : (d.outreach_status || 'new'),
    });
    added++;
  }

  closeDb();
  log(`Removed ${deleted} orphaned | Added ${added} missing`);
  log('DB synced with sheet.');
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
