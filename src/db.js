import Database from 'better-sqlite3';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { log } from './logger.js';

const DB_PATH = path.resolve('data', 'scraper.db');

let db = null;

export function initDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      record_uid TEXT PRIMARY KEY,
      data_hash TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      sheet_row INTEGER
    )
  `);

  log(`SQLite initialized at ${DB_PATH}`);
  const count = db.prepare('SELECT COUNT(*) as cnt FROM records').get();
  log(`Existing records in DB: ${count.cnt}`);
}

export function computeHash(record) {
  // Hash all data fields except scraped_at and run_id (those change every run)
  const keys = Object.keys(record)
    .filter(k => k !== 'scraped_at' && k !== 'run_id')
    .sort();
  const payload = keys.map(k => `${k}=${record[k] ?? ''}`).join('|');
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Check if record exists and if data changed.
 * Returns: 'new' | 'updated' | 'existing'
 */
export function checkRecord(recordUid, dataHash) {
  const row = db.prepare('SELECT data_hash FROM records WHERE record_uid = ?').get(recordUid);
  if (!row) return 'new';
  if (row.data_hash !== dataHash) return 'updated';
  return 'existing';
}

/**
 * Upsert record in SQLite.
 */
export function upsertRecord(recordUid, dataHash, sheetRow) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO records (record_uid, data_hash, last_seen, sheet_row)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(record_uid) DO UPDATE SET
      data_hash = excluded.data_hash,
      last_seen = excluded.last_seen,
      sheet_row = COALESCE(excluded.sheet_row, sheet_row)
  `).run(recordUid, dataHash, now, sheetRow);
}

/**
 * Update last_seen without changing other fields.
 */
export function touchRecord(recordUid) {
  const now = new Date().toISOString();
  db.prepare('UPDATE records SET last_seen = ? WHERE record_uid = ?').run(now, recordUid);
}

/**
 * Get stored sheet_row for a record.
 */
export function getSheetRow(recordUid) {
  const row = db.prepare('SELECT sheet_row FROM records WHERE record_uid = ?').get(recordUid);
  return row?.sheet_row ?? null;
}

// ── Lead generation tables ────────────────────────────────────────────────────

export function initLeadsTable() {
  if (!db) throw new Error('DB not initialized. Call initDb() first.');

  db.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      lead_id TEXT PRIMARY KEY,
      record_uid TEXT NOT NULL,
      company_name TEXT,
      cleaned_company_name TEXT,
      apollo_person_id TEXT,
      email TEXT,
      data_hash TEXT NOT NULL,
      outreach_status TEXT DEFAULT 'new',
      sheet_row INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  try {
    db.exec('ALTER TABLE leads ADD COLUMN company_name TEXT');
  } catch (_) {}
  try {
    db.exec('ALTER TABLE leads ADD COLUMN cleaned_company_name TEXT');
  } catch (_) {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_record ON leads(record_uid)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_email ON leads(email)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_leads_apollo_person ON leads(apollo_person_id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS apollo_searches (
      record_uid TEXT PRIMARY KEY,
      searched_at TEXT NOT NULL,
      status TEXT NOT NULL,
      org_id TEXT,
      people_found INTEGER DEFAULT 0,
      search_query TEXT
    )
  `);
  try {
    db.exec('ALTER TABLE apollo_searches ADD COLUMN record_score INTEGER');
  } catch (_) {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      stats_json TEXT,
      error TEXT
    )
  `);

  const cnt = db.prepare('SELECT COUNT(*) as c FROM leads').get();
  log(`Leads in DB: ${cnt.c}`);
}

export function checkLeadExists(leadId) {
  return !!db.prepare('SELECT 1 FROM leads WHERE lead_id = ?').get(leadId);
}

/** Get all lead_ids in the DB. */
export function getAllLeadIds() {
  const rows = db.prepare('SELECT lead_id FROM leads').all();
  return rows.map(r => r.lead_id);
}

/** Count leads (email + linkedin_only) for a record. */
export function getLeadCountForRecord(recordUid) {
  const row = db.prepare('SELECT COUNT(*) as c FROM leads WHERE record_uid = ?').get(recordUid);
  return row?.c ?? 0;
}

/** Delete a lead by lead_id. Returns true if a row was deleted. */
export function deleteLead(leadId) {
  const r = db.prepare('DELETE FROM leads WHERE lead_id = ?').run(leadId);
  return r.changes > 0;
}

/** True if this Apollo person is already a lead for any record (dedup across orgs). */
export function personExistsAsLead(apolloPersonId) {
  if (!apolloPersonId) return false;
  return !!db.prepare('SELECT 1 FROM leads WHERE apollo_person_id = ?').get(apolloPersonId);
}

export function upsertLead(lead) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO leads (lead_id, record_uid, company_name, cleaned_company_name, apollo_person_id, email, data_hash,
      outreach_status, sheet_row, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lead_id) DO UPDATE SET
      company_name = COALESCE(excluded.company_name, company_name),
      cleaned_company_name = COALESCE(excluded.cleaned_company_name, cleaned_company_name),
      email = COALESCE(excluded.email, email),
      data_hash = excluded.data_hash,
      sheet_row = COALESCE(excluded.sheet_row, sheet_row),
      updated_at = excluded.updated_at
  `).run(
    lead.lead_id, lead.record_uid, lead.company_name || null, lead.cleaned_company_name || null, lead.apollo_person_id || null,
    lead.email || null, lead.data_hash,
    lead.outreach_status || 'new', lead.sheet_row || null, now, now
  );
}

export function isRecordApolloSearched(recordUid) {
  return !!db.prepare('SELECT 1 FROM apollo_searches WHERE record_uid = ?').get(recordUid);
}

/** True if record was skipped due to low score (can be retried with --include-low-score). */
export function isRecordSkippedLowScore(recordUid) {
  const row = db.prepare('SELECT status FROM apollo_searches WHERE record_uid = ?').get(recordUid);
  return row?.status === 'skipped_low_score';
}

/** Record UIDs that had org found but 0 leads (no_people or no_domain). For --re-search-no-leads. */
export function getRecordUidsWithNoLeads() {
  const rows = db.prepare(`
    SELECT record_uid FROM apollo_searches
    WHERE status IN ('no_people', 'no_domain')
  `).all();
  return rows.map(r => r.record_uid);
}

/**
 * Record UIDs eligible for website fallback:
 * - Apollo org found but no people
 * - Apollo search marked found but wrote 0 contacts
 */
export function getRecordUidsForWebsiteFallback() {
  const rows = db.prepare(`
    SELECT record_uid
    FROM apollo_searches
    WHERE status = 'no_people'
       OR (status = 'found' AND COALESCE(people_found, 0) = 0)
  `).all();
  return rows.map(r => r.record_uid);
}

/** True if this record already has a lead with this email. */
export function recordHasEmailLead(recordUid, email) {
  if (!recordUid || !email) return false;
  const row = db.prepare(`
    SELECT 1 FROM leads
    WHERE record_uid = ? AND lower(email) = lower(?)
    LIMIT 1
  `).get(recordUid, email);
  return !!row;
}

/** All apollo_searches for syncing to sheet. Returns [{ record_uid, status }]. */
export function getAllApolloSearches() {
  return db.prepare('SELECT record_uid, status FROM apollo_searches').all();
}

export function markApolloSearched(recordUid, status, orgId, peopleFound, searchQuery, recordScore = null) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO apollo_searches (record_uid, searched_at, status, org_id, people_found, search_query, record_score)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(record_uid) DO UPDATE SET
      searched_at = excluded.searched_at, status = excluded.status,
      org_id = excluded.org_id, people_found = excluded.people_found,
      record_score = COALESCE(excluded.record_score, record_score)
  `).run(recordUid, now, status, orgId || null, peopleFound, searchQuery, recordScore);
}

export function startJob(type) {
  const now = new Date().toISOString();
  const r = db.prepare('INSERT INTO jobs (type, status, started_at) VALUES (?, ?, ?)')
    .run(type, 'running', now);
  return r.lastInsertRowid;
}

export function finishJob(jobId, stats = null, error = null) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE jobs SET status = ?, finished_at = ?, stats_json = ?, error = ?
    WHERE id = ?
  `).run(error ? 'failed' : 'success', now, stats ? JSON.stringify(stats) : null, error, jobId);
}

export function getLeadsByStatus(status) {
  return db.prepare('SELECT * FROM leads WHERE outreach_status = ?').all(status);
}

export function updateLeadStatus(leadId, status) {
  const now = new Date().toISOString();
  db.prepare('UPDATE leads SET outreach_status = ?, updated_at = ? WHERE lead_id = ?')
    .run(status, now, leadId);
}

export function updateLeadCompanyFields(leadId, companyName, cleanedCompanyName) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE leads
    SET company_name = COALESCE(?, company_name),
        cleaned_company_name = COALESCE(?, cleaned_company_name),
        updated_at = ?
    WHERE lead_id = ?
  `).run(companyName || null, cleanedCompanyName || null, now, leadId);
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

export function getApolloStats() {
  if (!db) return null;
  const found = db.prepare("SELECT COUNT(*) as c FROM apollo_searches WHERE status = 'found'").get();
  const total = db.prepare('SELECT COUNT(*) as c FROM apollo_searches').get();
  const skipped = db.prepare("SELECT COUNT(*) as c FROM apollo_searches WHERE status = 'skipped_low_score'").get();
  return { found: found?.c ?? 0, total: total?.c ?? 0, skipped: skipped?.c ?? 0 };
}
