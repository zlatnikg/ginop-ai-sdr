/**
 * website-scraper.js — Shared website contact scraping logic.
 * Used by website-contacts-test.js and website-contacts-batch.js.
 */

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_BLOCKS_PER_PAGE = 150;
const MAX_TEXT_LEN = 1200;

const PAGE_HINTS = [
  'contact', 'kapcsolat', 'about', 'rolunk', 'rólunk', 'team', 'csapat',
  'management', 'leadership', 'vezetoseg', 'vezetőség', 'impresszum',
  'staff', 'employees', 'our-people', 'who-we-are',
];

const TITLE_HINTS = [
  'ceo', 'cto', 'cfo', 'coo', 'founder', 'owner', 'director', 'head', 'manager',
  'ugyvezeto', 'ügyvezető', 'igazgato', 'igazgató', 'tulajdonos', 'vezeto', 'vezető',
  'marketing', 'sales', 'it', 'digital', 'innovation', 'operational',
];

const GENERIC_LOCALPARTS = new Set([
  'info', 'hello', 'contact', 'office', 'sales', 'support', 'admin', 'hr',
  'ugyfelszolgalat', 'kapcsolat', 'titkarsag',
]);

const NAME_STOP_WORDS = [
  'kapcsolat', 'contact', 'vedd fel velunk', 'fel velunk', 'privacy', 'adatkezeles',
  'cookie', 'suti', 'impresszum', 'hirlevel', 'newsletter',
];

export function normalizeWebsite(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(withProto);
    return `${u.protocol}//${u.hostname}`;
  } catch {
    return '';
  }
}

function inferCompanyFromUrl(website) {
  try {
    const host = new URL(website).hostname.replace(/^www\./, '');
    return host.split('.').slice(0, -1).join('.') || host;
  } catch {
    return website;
  }
}

function sameHost(baseUrl, candidateUrl) {
  try {
    const a = new URL(baseUrl).hostname.replace(/^www\./, '');
    const b = new URL(candidateUrl).hostname.replace(/^www\./, '');
    return a === b;
  } catch {
    return false;
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function scoreContact(contact) {
  let score = 0;
  if (contact.email) score += 35;
  if (contact.name) score += 25;
  if (contact.title) score += 20;
  if (contact.linkedin_url) score += 15;
  if (contact.phone) score += 5;
  if (contact.is_generic_email) score -= 20;
  return Math.max(0, Math.min(100, score));
}

function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first_name: parts[0] || '', last_name: '' };
  return { first_name: parts[0], last_name: parts.slice(1).join(' ') };
}

function uniqueBy(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const key = keyFn(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function extractEmails(text) {
  const matches = String(text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  return uniqueBy(matches.map(normalizeEmail), e => e);
}

function extractPhones(text) {
  const matches = String(text || '').match(/(?:\+?\d[\d\s().-]{7,}\d)/g) || [];
  return uniqueBy(matches.map(s => s.trim()), p => p);
}

function extractLinkedins(text) {
  const matches = String(text || '').match(/https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/[^\s"'<>]+/gi) || [];
  return uniqueBy(matches.map(s => s.replace(/[),.;]+$/, '')), u => u.toLowerCase());
}

function inferNameFromText(text) {
  const lines = String(text || '')
    .split(/\n+/)
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 20);

  for (const line of lines) {
    if (line.length < 4 || line.length > 80) continue;
    if (/@|https?:\/\/|www\./i.test(line)) continue;
    if (/\d/.test(line)) continue;
    if (/[|/]/.test(line)) continue;
    const low = line.toLowerCase();
    if (NAME_STOP_WORDS.some(w => low.includes(w))) continue;
    if (/\b(kft|zrt|nyrt|bt|kkt)\b/i.test(line)) continue;
    const letters = line.replace(/[^\p{L}]/gu, '');
    const uppercase = letters.replace(/[^\p{Lu}]/gu, '').length;
    if (letters.length > 0 && uppercase / letters.length > 0.65) continue;
    const nameMatch = line.match(/([A-ZÁÉÍÓÖŐÚÜŰ][\p{L}'-]+(?:\s+[A-ZÁÉÍÓÖŐÚÜŰ][\p{L}'-]+){1,2})/u);
    if (nameMatch) return nameMatch[1].trim();
  }
  return '';
}

function inferTitleFromText(text) {
  const lines = String(text || '')
    .split(/\n+/)
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 30);

  for (const line of lines) {
    const low = line.toLowerCase();
    if (/@|https?:\/\/|www\./i.test(line)) continue;
    if (line.length < 3 || line.length > 90) continue;
    if (NAME_STOP_WORDS.some(w => low.includes(w))) continue;
    if (TITLE_HINTS.some(h => low.includes(h))) return line.slice(0, 120);
  }
  return '';
}

function buildContactsFromPageBlocks(blocks, pageUrl, companyName, website) {
  const contacts = [];

  for (const b of blocks) {
    const text = (b.text || '').slice(0, MAX_TEXT_LEN);
    if (!text) continue;

    const emails = extractEmails(text);
    const phones = extractPhones(text);
    const linkedins = [
      ...extractLinkedins(text),
      ...(b.links || []).filter(u => /linkedin\.com\/in\//i.test(u)),
    ];
    const uniqueLinkedins = uniqueBy(linkedins, u => u.toLowerCase());

    const name = inferNameFromText(text);
    const title = inferTitleFromText(text);

    if (emails.length === 0 && uniqueLinkedins.length === 0 && !name) continue;

    const primaryEmail = emails[0] || '';
    const localPart = primaryEmail.split('@')[0] || '';
    const isGenericEmail = GENERIC_LOCALPARTS.has(localPart);
    const { first_name, last_name } = splitName(name);

    contacts.push({
      company_name: companyName,
      company_website: website,
      source: 'website_scrape',
      source_url: pageUrl,
      first_name,
      last_name,
      name: name || '',
      title: title || '',
      email: primaryEmail,
      is_generic_email: isGenericEmail,
      linkedin_url: uniqueLinkedins[0] || '',
      phone: phones[0] || '',
      raw_emails: emails,
      raw_phones: phones,
      raw_linkedins: uniqueLinkedins,
    });
  }

  return contacts;
}

async function collectCandidateLinks(page, baseUrl) {
  const links = await page.evaluate((hints) => {
    const out = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const href = (a.getAttribute('href') || '').trim();
      if (!href) continue;
      const text = (a.textContent || '').trim().toLowerCase();
      const joined = `${href} ${text}`.toLowerCase();
      if (hints.some(h => joined.includes(h))) out.push(href);
    }
    return out;
  }, PAGE_HINTS);

  const abs = [];
  for (const href of links) {
    try {
      const u = new URL(href, baseUrl).toString();
      if (sameHost(baseUrl, u)) abs.push(u.split('#')[0]);
    } catch {}
  }
  return uniqueBy(abs, u => u).slice(0, 20);
}

async function extractPageBlocks(page) {
  return page.evaluate(({ maxBlocks, maxTextLen }) => {
    const selectors = [
      '[href^="mailto:"]',
      'a[href*="linkedin.com/in"]',
      '[class*="team"]',
      '[class*="contact"]',
      '[class*="member"]',
      '[class*="staff"]',
      '[id*="team"]',
      '[id*="contact"]',
      'footer',
    ];

    const candidates = new Set();
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const container = el.closest('article, section, li, div, footer') || el.parentElement || el;
        if (container) candidates.add(container);
      }
    }

    const blocks = [];
    for (const el of candidates) {
      if (blocks.length >= maxBlocks) break;
      const text = (el.innerText || '').trim().slice(0, maxTextLen);
      if (!text) continue;
      const links = Array.from(el.querySelectorAll('a[href]'))
        .map(a => a.href)
        .filter(Boolean)
        .slice(0, 30);
      blocks.push({ text, links });
    }

    return blocks;
  }, { maxBlocks: MAX_BLOCKS_PER_PAGE, maxTextLen: MAX_TEXT_LEN });
}

function dedupeContacts(contacts) {
  const keyed = new Map();

  for (const c of contacts) {
    const key = [
      normalizeEmail(c.email),
      (c.linkedin_url || '').toLowerCase(),
      `${(c.first_name || '').toLowerCase()} ${(c.last_name || '').toLowerCase()}`.trim(),
      (c.title || '').toLowerCase(),
    ].join('|');

    const prev = keyed.get(key);
    if (!prev) {
      keyed.set(key, c);
      continue;
    }

    const merged = {
      ...prev,
      email: prev.email || c.email,
      linkedin_url: prev.linkedin_url || c.linkedin_url,
      phone: prev.phone || c.phone,
      title: prev.title || c.title,
      first_name: prev.first_name || c.first_name,
      last_name: prev.last_name || c.last_name,
      raw_emails: uniqueBy([...(prev.raw_emails || []), ...(c.raw_emails || [])], x => x),
      raw_phones: uniqueBy([...(prev.raw_phones || []), ...(c.raw_phones || [])], x => x),
      raw_linkedins: uniqueBy([...(prev.raw_linkedins || []), ...(c.raw_linkedins || [])], x => x),
    };
    keyed.set(key, merged);
  }

  return Array.from(keyed.values());
}

/**
 * Scrape a single organization's website for contacts.
 * @param {import('playwright').Browser} browser - Playwright browser instance
 * @param {{ company_name: string, website: string }} org - Company name and website URL
 * @param {number} limitPages - Max pages to crawl (default 6)
 * @returns {{ company_name, website, visited_pages, contacts, errors }}
 */
export async function scrapeOrganization(browser, org, limitPages = 6) {
  const page = await browser.newPage();
  const website = normalizeWebsite(org.website);
  const companyName = org.company_name || inferCompanyFromUrl(website);
  const visited = [];
  const errors = [];
  const allContacts = [];

  try {
    await page.goto(website, { waitUntil: 'domcontentloaded', timeout: DEFAULT_TIMEOUT_MS });
    visited.push(website);

    const linkCandidates = await collectCandidateLinks(page, website);
    const pagesToVisit = uniqueBy([website, ...linkCandidates], u => u).slice(0, limitPages);

    for (const url of pagesToVisit) {
      try {
        if (!visited.includes(url)) {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: DEFAULT_TIMEOUT_MS });
          visited.push(url);
        } else if (url !== website) {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: DEFAULT_TIMEOUT_MS });
        }

        const blocks = await extractPageBlocks(page);
        const contacts = buildContactsFromPageBlocks(blocks, url, companyName, website);
        allContacts.push(...contacts);
      } catch (e) {
        errors.push(`${url} :: ${e.message}`);
      }
    }
  } catch (e) {
    errors.push(`${website} :: ${e.message}`);
  } finally {
    await page.close();
  }

  const deduped = dedupeContacts(allContacts).map(c => ({
    ...c,
    confidence: scoreContact(c),
  })).sort((a, b) => b.confidence - a.confidence);

  return {
    company_name: companyName,
    website,
    visited_pages: visited,
    contacts: deduped,
    errors,
  };
}
