/**
 * website-fallback.js — Apollo fallback step using company websites.
 *
 * Processes records where Apollo found org but no contacts:
 * - status = no_people
 * - status = found and people_found = 0
 *
 * Writes discovered email contacts to leads_website tab (source=website_scrape).
 *
 * Usage:
 *   npm run leads:website-fallback
 *   npm run leads:website-fallback -- --limit 50
 *   npm run leads:website-fallback -- --decision-date-months 3
 *   npm run leads:website-fallback -- --dry-run
 */

import 'dotenv/config';
import { chromium } from 'playwright';
import {
  GOOGLE_SHEET_ID, RECORDS_TAB, RECORDS_HEADERS,
  LEADS_HEADERS,
} from './config.js';
import {
  initSheetsClient, ensureTab, getAllRows, appendRow, buildColIndex,
} from './sheets-utils.js';
import {
  initDb, initLeadsTable, closeDb,
  getRecordUidsForWebsiteFallback, getLeadCountForRecord, upsertLead, computeHash,
} from './db.js';
import { scrapeOrganization, normalizeWebsite } from './website-scraper.js';
import { cleanCompanyName } from './company-name.js';

const LEADS_WEBSITE_TAB = 'leads_website';
const LIMIT_PAGES = 6;
const DELAY_MS = 2000;

const REC_COL = buildColIndex(RECORDS_HEADERS);
const LEADS_COL = buildColIndex(LEADS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function generateLeadId(recordUid, email, index) {
  const slug = String(email || `idx${index}`)
    .replace(/[^a-zA-Z0-9@._-]/g, '_')
    .slice(0, 40);
  return `${recordUid}_website_${slug}`;
}

function buildLeadRow(contact, row, recordUid, leadId) {
  const now = new Date().toISOString();
  const companyName = row[REC_COL['beneficiary_name']] || '';
  const cleanedName = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
  const fokusz1 = row[REC_COL['fokusz_1']] || '';
  const fokusz2 = row[REC_COL['fokusz_2']] || '';
  const fokusz3 = row[REC_COL['fokusz_3']] || '';
  const osszefoglalo = row[REC_COL['osszefoglalo']] || '';

  const email = (contact.email || '').trim().toLowerCase();
  const hasName = !!(contact.first_name || '').trim() || !!(contact.last_name || '').trim();
  const useCsapat = email.startsWith('info@') || (email && !hasName);
  const firstName = useCsapat ? `${cleanedName} Csapat` : (contact.first_name || '');
  const lastName = useCsapat ? '' : (contact.last_name || '');

  return LEADS_HEADERS.map(h => {
    switch (h) {
      case 'lead_id': return leadId;
      case 'record_uid': return recordUid;
      case 'company_name': return companyName;
      case 'first_name': return firstName;
      case 'last_name': return lastName;
      case 'email': return contact.email || '';
      case 'email_status': return 'pending';
      case 'title': return '';
      case 'seniority': return '';
      case 'department': return '';
      case 'linkedin_url': return contact.linkedin_url || '';
      case 'company_website': return contact.company_website || '';
      case 'company_linkedin': return '';
      case 'company_hq': return '';
      case 'industry': return '';
      case 'fokusz_1': return fokusz1;
      case 'fokusz_2': return fokusz2;
      case 'fokusz_3': return fokusz3;
      case 'osszefoglalo': return osszefoglalo;
      case 'apollo_person_id': return '';
      case 'apollo_org_id': return '';
      case 'source': return 'website_scrape';
      case 'domain_has_mx': return '';
      case 'bouncer_status': return '';
      case 'bouncer_score': return '';
      case 'outreach_status': return 'new';
      case 'instantly_campaign_id': return '';
      case 'linkedin_status': return '';
      case 'added_to_instantly_at': return '';
      case 'added_to_linkedin_at': return '';
      case 'replied_at': return '';
      case 'reply_sentiment': return '';
      case 'notes': return '';
      case 'created_at': return now;
      case 'updated_at': return now;
      case 'record_score': return '';
      case 'lead_score': return '';
      case 'segment': return '';
      case 'cleaned_company_name': return cleanedName;
      default: return '';
    }
  });
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : Infinity;
  const monthsIdx = args.indexOf('--decision-date-months');
  const decisionDateMonths = monthsIdx !== -1 ? parseInt(args[monthsIdx + 1], 10) : null;
  const dryRun = args.includes('--dry-run');
  const dateCutoff = decisionDateMonths
    ? new Date(Date.now() - decisionDateMonths * 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : null;

  log('=== Website Fallback ===');
  log(`Limit: ${limit === Infinity ? 'all' : limit}${decisionDateMonths ? ` | Decision date: last ${decisionDateMonths} months` : ''}${dryRun ? ' | Dry run' : ''}`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();
  await ensureTab(sheets, LEADS_WEBSITE_TAB, LEADS_HEADERS);

  const fallbackUids = new Set(getRecordUidsForWebsiteFallback());
  log(`Fallback-eligible records (from Apollo statuses): ${fallbackUids.size}`);
  if (fallbackUids.size === 0) {
    closeDb();
    return;
  }

  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1);
  const toProcess = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => {
      const uid = (row[REC_COL['record_uid']] || '').trim();
      if (!uid || !fallbackUids.has(uid)) return false;
      if (dateCutoff) {
        const decisionDate = row[REC_COL['decision_date']] || '';
        if (decisionDate < dateCutoff) return false;
      }
      if (getLeadCountForRecord(uid) > 0) return false;
      const website = normalizeWebsite(row[REC_COL['company_website']] || '');
      return !!website;
    })
    .sort((a, b) => {
      const dateA = a.row[REC_COL['decision_date']] || '';
      const dateB = b.row[REC_COL['decision_date']] || '';
      return dateB.localeCompare(dateA);
    })
    .slice(0, limit);

  log(`Records to process: ${toProcess.length}`);
  if (toProcess.length === 0) {
    closeDb();
    return;
  }

  if (dryRun) {
    toProcess.slice(0, 20).forEach(({ row }, i) => {
      log(`  ${i + 1}. ${(row[REC_COL['beneficiary_name']] || '').slice(0, 60)} | ${row[REC_COL['company_website']] || ''}`);
    });
    closeDb();
    return;
  }

  const existingWebsiteLeads = await getAllRows(sheets, LEADS_WEBSITE_TAB, LEADS_HEADERS.length);
  const existingKeys = new Set();
  for (let r = 1; r < existingWebsiteLeads.length; r++) {
    const row = existingWebsiteLeads[r];
    const uid = (row[LEADS_COL['record_uid']] || '').trim();
    const email = (row[LEADS_COL['email']] || '').trim().toLowerCase();
    if (uid && email) existingKeys.add(`${uid}|${email}`);
  }

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== 'false' });
  let totalWritten = 0;
  let companiesWithEmails = 0;

  try {
    for (let i = 0; i < toProcess.length; i++) {
      const { row, sheetRowNum } = toProcess[i];
      const recordUid = (row[REC_COL['record_uid']] || '').trim();
      const companyName = (row[REC_COL['beneficiary_name']] || '').trim();
      const website = normalizeWebsite(row[REC_COL['company_website']] || '');

      log(`[${i + 1}/${toProcess.length}] ${companyName.slice(0, 60)} (${website})`);
      const result = await scrapeOrganization(browser, { company_name: companyName, website }, LIMIT_PAGES);

      const emailContacts = result.contacts.filter(c => !!(c.email || '').trim());
      if (emailContacts.length === 0) {
        log('  -> 0 contacts with email');
        await sleep(DELAY_MS);
        continue;
      }

      let writtenForCompany = 0;
      const seenEmails = new Set();

      for (let j = 0; j < emailContacts.length; j++) {
        const c = emailContacts[j];
        const email = (c.email || '').trim().toLowerCase();
        if (!email || seenEmails.has(email)) continue;
        seenEmails.add(email);
        if (existingKeys.has(`${recordUid}|${email}`)) continue;

        const leadId = generateLeadId(recordUid, email, j);
        const leadRow = buildLeadRow(c, row, recordUid, leadId);
        await appendRow(sheets, LEADS_WEBSITE_TAB, leadRow);
        upsertLead({
          lead_id: leadId,
          record_uid: recordUid,
          company_name: companyName,
          cleaned_company_name: (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName),
          apollo_person_id: '',
          email: c.email || '',
          data_hash: computeHash({ source: 'website_scrape', recordUid, email: c.email || '', linkedin_url: c.linkedin_url || '' }),
          outreach_status: 'new',
        });
        existingKeys.add(`${recordUid}|${email}`);
        writtenForCompany++;
      }

      if (writtenForCompany > 0) {
        companiesWithEmails++;
        totalWritten += writtenForCompany;
      }

      log(`  -> ${writtenForCompany} email leads written`);
      await sleep(DELAY_MS);
    }
  } finally {
    await browser.close();
  }

  closeDb();
  log('\n=== Website Fallback Complete ===');
  log(`Companies with emails: ${companiesWithEmails}/${toProcess.length} | Leads written: ${totalWritten}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
