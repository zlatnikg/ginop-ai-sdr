/**
 * website-contacts-batch.js — Find companies with no contacts, scrape their websites,
 * and write results to a new sheet tab (leads_website).
 *
 * Targets: newest 300 records that have company_website but 0 leads (Apollo no_people,
 * no_domain with domain from elsewhere, etc.). Scrapes first N (default 20) and
 * appends to leads_website tab in leads format.
 *
 * Usage:
 *   npm run leads:website-batch              # 20 companies
 *   npm run leads:website-batch -- --limit 50
 *   npm run leads:website-batch -- --dry-run # list candidates only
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
import { initDb, initLeadsTable, getLeadCountForRecord, closeDb, upsertLead, computeHash } from './db.js';
import { scrapeOrganization, normalizeWebsite } from './website-scraper.js';
import { cleanCompanyName } from './company-name.js';

const LEADS_WEBSITE_TAB = 'leads_website';
const DEFAULT_LIMIT = 20;
const LIMIT_PAGES = 6;
const DELAY_BETWEEN_ORGS_MS = 2000;

const REC_COL = buildColIndex(RECORDS_HEADERS);

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function generateLeadId(recordUid, contact, index) {
  const base = (contact.email || contact.linkedin_url || '').replace(/[^a-zA-Z0-9@._-]/g, '_').slice(0, 30);
  const slug = base ? `${base}_${index}` : `idx${index}`;
  return `${recordUid}_website_${slug}`;
}

function buildLeadRow(contact, recordUid, companyName, cleanedCompanyName, fokusz1, fokusz2, fokusz3, osszefoglalo, index) {
  const now = new Date().toISOString();
  const email = (contact.email || '').trim().toLowerCase();
  const hasName = !!(contact.first_name || '').trim() || !!(contact.last_name || '').trim();
  const useCsapat = email.startsWith('info@') || (email && !hasName);
  const firstName = useCsapat ? `${cleanedCompanyName} Csapat` : (contact.first_name || '');
  const lastName = useCsapat ? '' : (contact.last_name || '');

  return LEADS_HEADERS.map(h => {
    switch (h) {
      case 'lead_id': return generateLeadId(recordUid, contact, index);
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
      case 'fokusz_1': return fokusz1 || '';
      case 'fokusz_2': return fokusz2 || '';
      case 'fokusz_3': return fokusz3 || '';
      case 'osszefoglalo': return osszefoglalo || '';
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
      case 'cleaned_company_name': return cleanedCompanyName;
      default: return '';
    }
  });
}

async function main() {
  if (!GOOGLE_SHEET_ID) throw new Error('GOOGLE_SHEET_ID not set');

  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : DEFAULT_LIMIT;
  const dryRun = args.includes('--dry-run');

  log('=== Website Contacts Batch ===');
  log(`Limit: ${limit} | Dry run: ${dryRun}`);

  initDb();
  initLeadsTable();
  const sheets = await initSheetsClient();

  // Ensure leads_website tab exists with same headers as leads
  await ensureTab(sheets, LEADS_WEBSITE_TAB, LEADS_HEADERS);

  // Read records (newest 300 by decision_date desc)
  const allRows = await getAllRows(sheets, RECORDS_TAB, RECORDS_HEADERS.length);
  const dataRows = allRows.slice(1);
  log(`Total records in sheet: ${dataRows.length}`);

  // Sort by decision_date desc (newest first)
  const sorted = dataRows
    .map((row, idx) => ({ row, sheetRowNum: idx + 2 }))
    .filter(({ row }) => (row[REC_COL['record_uid']] || '').trim())
    .sort((a, b) => {
      const dA = a.row[REC_COL['decision_date']] || '';
      const dB = b.row[REC_COL['decision_date']] || '';
      return dB.localeCompare(dA);
    })
    .slice(0, 300);

  // Filter: no leads + has domain. Prefer company_website from sheet (Apollo) over guessed.
  const withKnownDomain = [];
  const withGuessedDomain = [];
  for (const { row, sheetRowNum } of sorted) {
    const recordUid = (row[REC_COL['record_uid']] || '').trim();
    if (!recordUid) continue;
    if (getLeadCountForRecord(recordUid) > 0) continue;

    const knownWebsite = normalizeWebsite((row[REC_COL['company_website']] || '').trim());
    if (knownWebsite) {
      withKnownDomain.push({ row, sheetRowNum, recordUid, website: knownWebsite });
      continue;
    }

    const cleaned = (row[REC_COL['cleaned_company_name']] || '').trim()
      || cleanCompanyName(row[REC_COL['beneficiary_name']] || '');
    if (cleaned) {
      const slug = cleaned
        .toLowerCase()
        .replace(/[\s\u00a0]+/g, '-')
        .replace(/[^a-z0-9-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      if (slug.length >= 3) {
        withGuessedDomain.push({
          row, sheetRowNum, recordUid,
          website: normalizeWebsite(`https://${slug}.hu`),
        });
      }
    }
  }
  const candidates = [...withKnownDomain, ...withGuessedDomain];

  log(`Candidates: ${withKnownDomain.length} with known domain, ${withGuessedDomain.length} with guessed domain`);
  if (candidates.length === 0) {
    log('No companies with domain and no contacts. Exiting.');
    closeDb();
    return;
  }

  const toProcess = candidates.slice(0, limit);
  if (dryRun) {
    log('Dry run — would process:');
    toProcess.forEach((c, i) => {
      const name = (c.row[REC_COL['beneficiary_name']] || '').slice(0, 50);
      log(`  ${i + 1}. ${name} | ${c.website}`);
    });
    closeDb();
    return;
  }

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== 'false' });
  let totalLeads = 0;

  try {
    for (let i = 0; i < toProcess.length; i++) {
      const { row, recordUid, website } = toProcess[i];
      const companyName = (row[REC_COL['beneficiary_name']] || '').trim();
      const cleanedCompanyName = (row[REC_COL['cleaned_company_name']] || '').trim() || cleanCompanyName(companyName);
      const fokusz1 = (row[REC_COL['fokusz_1']] || '').trim();
      const fokusz2 = (row[REC_COL['fokusz_2']] || '').trim();
      const fokusz3 = (row[REC_COL['fokusz_3']] || '').trim();
      const osszefoglalo = (row[REC_COL['osszefoglalo']] || '').trim();

      log(`[${i + 1}/${toProcess.length}] ${companyName.slice(0, 50)} (${website})`);

      const result = await scrapeOrganization(browser, {
        company_name: companyName,
        website,
      }, LIMIT_PAGES);

      const contactsToWrite = result.contacts.filter(c => !!(c.email || '').trim());
      if (contactsToWrite.length === 0) {
        log('  -> 0 contacts with email');
        await sleep(DELAY_BETWEEN_ORGS_MS);
        continue;
      }

      const rowsToAppend = [];
      const seenIds = new Set();
      for (let j = 0; j < contactsToWrite.length; j++) {
        const c = contactsToWrite[j];
        const leadId = generateLeadId(recordUid, c, j);
        if (seenIds.has(leadId)) continue;
        seenIds.add(leadId);
        rowsToAppend.push(buildLeadRow(c, recordUid, companyName, cleanedCompanyName, fokusz1, fokusz2, fokusz3, osszefoglalo, j));
      }

      if (rowsToAppend.length > 0) {
        for (const [idx, leadRow] of rowsToAppend.entries()) {
          await appendRow(sheets, LEADS_WEBSITE_TAB, leadRow);
          const leadId = leadRow[LEADS_HEADERS.indexOf('lead_id')] || '';
          const email = leadRow[LEADS_HEADERS.indexOf('email')] || '';
          const linkedinUrl = leadRow[LEADS_HEADERS.indexOf('linkedin_url')] || '';
          upsertLead({
            lead_id: leadId,
            record_uid: recordUid,
            company_name: companyName,
            cleaned_company_name: cleanedCompanyName,
            apollo_person_id: '',
            email,
            data_hash: computeHash({ source: 'website_scrape', recordUid, email, linkedin_url: linkedinUrl, idx }),
            outreach_status: 'new',
          });
        }
        totalLeads += rowsToAppend.length;
        log(`  -> ${rowsToAppend.length} contacts written`);
      }

      await sleep(DELAY_BETWEEN_ORGS_MS);
    }
  } finally {
    await browser.close();
  }

  closeDb();
  log(`\n=== Done ===`);
  log(`Total leads written to ${LEADS_WEBSITE_TAB}: ${totalLeads}`);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
