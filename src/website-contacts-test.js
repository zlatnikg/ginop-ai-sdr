/**
 * website-contacts-test.js — Standalone website contact scraper for fallback testing.
 *
 * Usage examples:
 *   npm run leads:website-test -- --org "Example Kft|https://example.com"
 *   npm run leads:website-test -- --org "Org A|https://orga.hu" --org "Org B|https://orgb.hu"
 *   npm run leads:website-test -- --website https://example.com --limit-pages 8
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright';
import { scrapeOrganization, normalizeWebsite } from './website-scraper.js';

const DEFAULT_LIMIT_PAGES = 6;

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[${new Date().toISOString()}] WARN: ${msg}`); }

function inferCompanyFromUrl(website) {
  try {
    const host = new URL(website).hostname.replace(/^www\./, '');
    return host.split('.').slice(0, -1).join('.') || host;
  } catch {
    return website;
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const orgs = [];
  const websites = [];
  let limitPages = DEFAULT_LIMIT_PAGES;
  let headless = process.env.HEADLESS !== 'false';
  let output = '';

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--org') {
      const v = args[i + 1] || '';
      i++;
      const [companyNameRaw, websiteRaw] = v.split('|');
      const companyName = (companyNameRaw || '').trim();
      const website = normalizeWebsite(websiteRaw || '');
      if (!website) continue;
      orgs.push({ company_name: companyName || inferCompanyFromUrl(website), website });
    } else if (a === '--website') {
      const v = args[i + 1] || '';
      i++;
      const website = normalizeWebsite(v);
      if (!website) continue;
      websites.push(website);
    } else if (a === '--limit-pages') {
      limitPages = Math.max(1, parseInt(args[i + 1] || String(DEFAULT_LIMIT_PAGES), 10));
      i++;
    } else if (a === '--headless') {
      const v = (args[i + 1] || '').toLowerCase();
      headless = !(v === 'false' || v === '0' || v === 'no');
      i++;
    } else if (a === '--output') {
      output = args[i + 1] || '';
      i++;
    }
  }

  for (const website of websites) {
    orgs.push({ company_name: inferCompanyFromUrl(website), website });
  }

  if (!output) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    output = path.resolve('artifacts', `website_contacts_test_${ts}.json`);
  } else {
    output = path.resolve(output);
  }

  return { orgs, limitPages, headless, output };
}

async function main() {
  const { orgs, limitPages, headless, output } = parseArgs(process.argv);
  if (orgs.length === 0) {
    console.error('No orgs provided. Use --org "Company|https://site.com" or --website https://site.com');
    process.exit(1);
  }

  log(`Website contact test started | orgs: ${orgs.length} | limit-pages: ${limitPages} | headless: ${headless}`);
  const browser = await chromium.launch({ headless });

  const results = [];
  let totalContacts = 0;
  try {
    for (let i = 0; i < orgs.length; i++) {
      const org = orgs[i];
      log(`[${i + 1}/${orgs.length}] Scraping ${org.company_name} (${org.website})`);
      const r = await scrapeOrganization(browser, org, limitPages);
      results.push(r);
      totalContacts += r.contacts.length;
      log(`  -> contacts: ${r.contacts.length}, visited pages: ${r.visited_pages.length}, errors: ${r.errors.length}`);
    }
  } finally {
    await browser.close();
  }

  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify({
    generated_at: new Date().toISOString(),
    org_count: orgs.length,
    total_contacts: totalContacts,
    results,
  }, null, 2), 'utf-8');

  log(`Done. Total contacts: ${totalContacts}`);
  log(`Saved: ${output}`);
  log('Tip: inspect contacts with confidence >= 50 first.');
}

main().catch((e) => {
  warn(e.message);
  process.exit(1);
});
