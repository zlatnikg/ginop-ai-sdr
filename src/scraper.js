import { log, warn, error, saveArtifact } from './logger.js';
import { SORT_OPTION } from './config.js';

const BASE_URL = 'https://www.palyazat.gov.hu';

/**
 * Dismiss cookie banner if present, then wait for it to fully disappear.
 */
export async function dismissCookieBanner(page) {
  try {
    const banner = page.locator('section[aria-label="Süti kezelés"], .CookieBanner_overlay__vhGAp');
    if (await banner.count() === 0 || !(await banner.isVisible())) {
      return;
    }

    // Try "Kiválasztott sütik elfogadása" (accept selected = minimal) first
    const selectedBtn = page.locator('button:has-text("Kiválasztott sütik elfogadása")').first();
    if (await selectedBtn.count() > 0 && await selectedBtn.isVisible()) {
      await selectedBtn.click();
      log('Cookie banner dismissed (selected cookies)');
    } else {
      // Fallback: "Összes süti elfogadása"
      const acceptAllBtn = page.locator('button:has-text("Összes süti elfogadása")').first();
      if (await acceptAllBtn.count() > 0 && await acceptAllBtn.isVisible()) {
        await acceptAllBtn.click();
        log('Cookie banner dismissed (all cookies)');
      } else {
        // Last resort: any button inside the cookie banner section
        const anyBtn = banner.locator('button').first();
        if (await anyBtn.count() > 0) {
          await anyBtn.click();
          log('Cookie banner dismissed (fallback button)');
        }
      }
    }

    // Wait for banner to fully disappear before proceeding
    await banner.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
  } catch (e) {
    warn(`Cookie banner dismissal attempt: ${e.message}`);
  }
}

/**
 * Apply sorting on the results page.
 * Locates the sort dropdown via input[title="Rendezés"] which is stable across all call pages.
 */
export async function applySorting(page, runId) {
  log('Applying sorting...');

  try {
    await page.waitForLoadState('networkidle', { timeout: 20000 });

    // Ensure cookie banner is gone before interacting
    await dismissCookieBanner(page);

    // Primary selector: the Syncfusion wrapper that contains the sort input
    // input[title="Rendezés"] is consistently present on all call pages
    const dropdown = page.locator('.e-input-group:has(input[title="Rendezés"])').first();

    if (await dropdown.count() === 0) {
      warn('Could not find sort dropdown via input[title="Rendezés"]');
      await saveArtifact(page, runId, 'sorting_no_dropdown');
      return false;
    }

    // Check if already set to the desired option
    const currentText = await dropdown.textContent().catch(() => '');
    if (currentText.includes(SORT_OPTION)) {
      log(`Sorting already set to "${SORT_OPTION}", skipping`);
      return true;
    }

    log(`Current sort: "${currentText.trim().slice(0, 80)}" — clicking to open`);
    await dropdown.click();
    await page.waitForTimeout(500);

    const option = page.locator('.e-popup .e-list-item, .e-dropdownbase .e-list-item, [role="option"]')
      .filter({ hasText: SORT_OPTION });

    if (await option.count() === 0) {
      const allOptions = await page.locator('.e-popup .e-list-item, .e-dropdownbase .e-list-item, [role="option"]').all();
      log(`Available sort options (${allOptions.length}):`);
      for (const opt of allOptions) {
        const text = await opt.textContent();
        log(`  - "${text?.trim()}"`);
      }
      warn(`Target option "${SORT_OPTION}" not found in open dropdown`);
      await saveArtifact(page, runId, 'sorting_option_not_found');
      return false;
    }

    await option.first().click();
    log(`Selected sorting: "${SORT_OPTION}"`);

    await page.waitForLoadState('networkidle', { timeout: 15000 });
    await page.waitForTimeout(500);

    // Confirm selection
    const selectedText = await dropdown.textContent().catch(() => '');
    if (selectedText.includes(SORT_OPTION)) {
      log('Sorting confirmed applied');
    } else {
      warn(`Sorting text after selection: "${selectedText.trim().slice(0, 80)}" — may not have applied correctly`);
      await saveArtifact(page, runId, 'sorting_confirm_fail');
    }

    return true;
  } catch (e) {
    error(`Sorting failed: ${e.message}`);
    await saveArtifact(page, runId, 'sorting_error');
    return false;
  }
}

/**
 * Extract detail page links from the current results page.
 */
export async function extractResultLinks(page) {
  let links = await page.locator('a:has-text("Tovább az adatlapra")').all();

  if (links.length === 0) {
    links = await page.locator('a[href*="/eredmenyek/tamogatott-projektek/"]').all();
  }

  const results = [];
  const seen = new Set();
  for (let i = 0; i < links.length; i++) {
    const href = await links[i].getAttribute('href');
    if (href && href.match(/\/eredmenyek\/tamogatott-projektek\/\d+/) && !seen.has(href)) {
      seen.add(href);
      results.push({ href, index: i });
    }
  }
  return results;
}

/**
 * Extract KV pairs from a detail page using __NEXT_DATA__.
 */
export async function extractDetailKV(page, detailUrl, runId) {
  const fullUrl = detailUrl.startsWith('http') ? detailUrl : `${BASE_URL}${detailUrl}`;

  try {
    await page.goto(fullUrl, { waitUntil: 'networkidle', timeout: 30000 });
  } catch (e) {
    error(`Failed to load detail page ${fullUrl}: ${e.message}`);
    await saveArtifact(page, runId, 'detail_load_fail');
    return null;
  }

  try {
    const kv = await page.evaluate(() => {
      const el = document.querySelector('script#__NEXT_DATA__');
      if (!el) return null;
      const data = JSON.parse(el.textContent);
      const props = data?.props?.pageProps;
      if (!props) return null;

      const result = {};

      for (const key of Object.keys(props)) {
        const val = props[key];
        if (Array.isArray(val) && val.length > 0 && val[0]?.key !== undefined) {
          for (const item of val) {
            if (item.key !== undefined && item.value !== undefined) {
              result[item.key] = item.value;
            }
          }
        }
      }

      if (Object.keys(result).length === 0) {
        for (const key of Object.keys(props)) {
          const val = props[key];
          if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
            for (const [k, v] of Object.entries(val)) {
              if (typeof v === 'string' || typeof v === 'number') {
                result[k] = v;
              }
            }
          }
        }
      }

      // Always capture the project description from projectData
      const leiras = props?.projectData?.projekt_osszefoglalas;
      if (leiras) result['_projekt_osszefoglalas'] = leiras;

      return Object.keys(result).length > 0 ? result : null;
    });

    if (!kv) {
      warn(`No KV data extracted from ${fullUrl}`);
      await saveArtifact(page, runId, 'detail_no_kv');
      return null;
    }

    return kv;
  } catch (e) {
    error(`KV extraction failed for ${fullUrl}: ${e.message}`);
    await saveArtifact(page, runId, 'detail_extract_error');
    return null;
  }
}

/**
 * Navigate to next page in Syncfusion pager.
 */
export async function goToNextPage(page) {
  try {
    const nextBtn = page.locator(
      '.e-nextpage:not(.e-nextpagedisabled), ' +
      '[aria-label="Go to next page"]:not([disabled])'
    ).first();

    if (await nextBtn.count() === 0) {
      return false;
    }

    const classList = await nextBtn.getAttribute('class') || '';
    if (classList.includes('disabled') || classList.includes('e-nextpagedisabled')) {
      return false;
    }

    await nextBtn.click();
    await page.waitForLoadState('networkidle', { timeout: 15000 });
    await page.waitForTimeout(500);
    return true;
  } catch (e) {
    warn(`Pagination failed: ${e.message}`);
    return false;
  }
}

/**
 * Main scraping loop for a single call URL.
 * Uses two browser contexts: one for listing pages, one for detail pages.
 *
 * @param {object} browser - Playwright browser
 * @param {object} callConfig - { id, callCode, url }
 * @param {string} runId
 * @param {function} onRecord - async callback(kv, sourceUrl, callConfig) => 'new'|'updated'|'existing'|'too_old'
 * @param {object} opts - { earlyStopThreshold, mode, dateCutoff }
 * @returns {object} stats
 */
export async function scrapeCall(browser, callConfig, runId, onRecord, opts) {
  const { earlyStopThreshold, mode, dateCutoff } = opts;
  const stats = { total: 0, new: 0, updated: 0, skipped: 0, stopped: false, errors: 0, stopReason: '' };
  let consecutiveExisting = 0;

  const listContext = await browser.newContext();
  const listPage = await listContext.newPage();
  const detailContext = await browser.newContext();
  const detailPage = await detailContext.newPage();

  try {
    log(`Navigating to ${callConfig.callCode}: ${callConfig.url}`);
    await listPage.goto(callConfig.url, { waitUntil: 'networkidle', timeout: 30000 });
    await dismissCookieBanner(listPage);

    const sorted = await applySorting(listPage, runId);
    if (!sorted) {
      warn(`Sorting may not have been applied for ${callConfig.callCode}`);
    }

    let pageNum = 1;

    do {
      log(`Processing page ${pageNum} for ${callConfig.callCode}...`);

      const resultLinks = await extractResultLinks(listPage);
      log(`Found ${resultLinks.length} result links on page ${pageNum}`);

      if (resultLinks.length === 0) {
        warn(`No result links found on page ${pageNum}`);
        await saveArtifact(listPage, runId, `no_results_page${pageNum}_${callConfig.id}`);
        break;
      }

      // Visit each detail page in the separate context
      for (const link of resultLinks) {
        const detailUrl = link.href;
        const kv = await extractDetailKV(detailPage, detailUrl, runId);

        if (!kv) {
          stats.errors++;
          continue;
        }

        // Safety check
        const callFullValue = kv['Pályázati felhívás azonosítója és neve'] || '';
        if (!callFullValue.startsWith(callConfig.callCode)) {
          warn(`Safety check FAILED: "${callFullValue}" doesn't start with "${callConfig.callCode}" - skipping`);
          stats.skipped++;
          continue;
        }

        // Date cutoff check (initial mode): stop when decision_date is older than cutoff
        if (mode === 'initial' && dateCutoff) {
          const rawDate = kv['Támogatás megítélésének dátuma'] || '';
          const decisionDate = parseDecisionDate(rawDate);
          if (decisionDate && decisionDate < dateCutoff) {
            log(`Date cutoff reached: decision_date "${decisionDate}" < cutoff "${dateCutoff}". Stopping.`);
            stats.stopped = true;
            stats.stopReason = 'date_cutoff';
            break;
          }
        }

        stats.total++;
        const sourceUrl = detailUrl.startsWith('http') ? detailUrl : `${BASE_URL}${detailUrl}`;

        const result = await onRecord(kv, sourceUrl, callConfig);

        if (result === 'new') {
          stats.new++;
          consecutiveExisting = 0;
        } else if (result === 'updated') {
          stats.updated++;
          consecutiveExisting = 0;
        } else if (result === 'existing') {
          stats.skipped++;
          consecutiveExisting++;
        }

        // Early stop (weekly mode): stop after N consecutive existing records
        if (mode === 'weekly' && consecutiveExisting >= earlyStopThreshold) {
          log(`Early stop: ${consecutiveExisting} consecutive existing records. Stopping ${callConfig.callCode}.`);
          stats.stopped = true;
          stats.stopReason = 'early_stop';
          break;
        }
      }

      if (stats.stopped) break;

      // Try to go to next page (listing page stays intact)
      const hasNext = await goToNextPage(listPage);
      if (hasNext) {
        pageNum++;
      } else {
        log(`No more pages after page ${pageNum}`);
        break;
      }
    } while (true);

  } catch (e) {
    error(`Scraping ${callConfig.callCode} failed: ${e.message}`);
    await saveArtifact(listPage, runId, `scrape_error_${callConfig.id}`);
  } finally {
    await listContext.close();
    await detailContext.close();
  }

  log(`${callConfig.callCode} stats: total=${stats.total} new=${stats.new} updated=${stats.updated} skipped=${stats.skipped} errors=${stats.errors} stopped=${stats.stopped} reason=${stats.stopReason}`);
  return stats;
}

/**
 * Parse a decision date from KV for cutoff comparison. Returns YYYY-MM-DD string or null.
 */
function parseDecisionDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // ISO timestamp
  if (s.includes('T') && s.includes('-')) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  // Hungarian "2025.10.28"
  const m = s.match(/(\d{4})\.?\s*(\d{1,2})\.?\s*(\d{1,2})\.?/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return null;
}
