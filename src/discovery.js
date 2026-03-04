import { log, warn, error, saveArtifact } from './logger.js';
import { SORT_OPTION } from './config.js';
import { dismissCookieBanner } from './scraper.js';

/**
 * Selector discovery mode: diagnoses what's visible on the page,
 * prints a structured report, and dumps artifacts on failure.
 */

export async function discoverResultsPage(page, callConfig, runId) {
  log(`=== SELECTOR DISCOVERY: ${callConfig.callCode} ===`);
  log(`URL: ${callConfig.url}`);

  // Navigate
  try {
    await page.goto(callConfig.url, { waitUntil: 'networkidle', timeout: 30000 });
    log('Page loaded: OK');
    await dismissCookieBanner(page);
  } catch (e) {
    error(`Page failed to load: ${e.message}`);
    await saveArtifact(page, runId, `discovery_load_fail_${callConfig.id}`);
    return null;
  }

  // --- Sorting dropdown ---
  let sortingOk = false;
  try {
    // Look for the sorting dropdown - Syncfusion e-dropdownlist
    const sortDropdown = await page.locator('[aria-label*="Rendezés"], [aria-label*="rendezés"]').first();
    const sortExists = await sortDropdown.count() > 0;
    log(`Sorting dropdown (aria-label): ${sortExists ? 'FOUND' : 'NOT FOUND'}`);

    if (!sortExists) {
      // Fallback: look for text "Rendezés" label near a dropdown
      const byText = await page.locator('text=Rendezés').first();
      const byTextExists = await byText.count() > 0;
      log(`Sorting label (text): ${byTextExists ? 'FOUND' : 'NOT FOUND'}`);

      if (byTextExists) {
        // Look for nearby select/dropdown elements
        const nearbyDropdowns = await page.locator('.e-dropdownlist, .e-ddl, select').all();
        log(`Nearby dropdown elements: ${nearbyDropdowns.length}`);
        for (let i = 0; i < nearbyDropdowns.length; i++) {
          const text = await nearbyDropdowns[i].textContent();
          log(`  Dropdown #${i}: "${text?.trim().slice(0, 80)}"`);
        }
      }
    }

    // Try to find all dropdown-like elements
    const allDropdowns = await page.locator('.e-dropdownlist, .e-ddl, .e-input-group').all();
    log(`All dropdown-like elements on page: ${allDropdowns.length}`);
    for (let i = 0; i < Math.min(allDropdowns.length, 10); i++) {
      const el = allDropdowns[i];
      const text = await el.textContent();
      const ariaLabel = await el.getAttribute('aria-label');
      log(`  Element #${i}: text="${text?.trim().slice(0, 80)}" aria-label="${ariaLabel}"`);
    }

    sortingOk = true;
  } catch (e) {
    warn(`Sorting discovery failed: ${e.message}`);
    await saveArtifact(page, runId, `discovery_sorting_${callConfig.id}`);
  }

  // --- Results count ---
  let resultCount = 0;
  try {
    // Look for "X találat" text
    const countEl = await page.locator('text=/\\d+\\s*találat/').first();
    if (await countEl.count() > 0) {
      const text = await countEl.textContent();
      const match = text.match(/(\d[\d\s]*)\s*találat/);
      if (match) {
        resultCount = parseInt(match[1].replace(/\s/g, ''), 10);
        log(`Results count: ${resultCount} (from "${text.trim()}")`);
      }
    } else {
      log('Results count text not found');
    }
  } catch (e) {
    warn(`Results count discovery failed: ${e.message}`);
  }

  // --- Result cards / list items ---
  const ctaResults = [];
  try {
    // Look for CTA links "Tovább az adatlapra"
    const ctaLinks = await page.locator('a:has-text("Tovább az adatlapra"), a:has-text("adatlap")').all();
    log(`CTA links ("Tovább az adatlapra"): ${ctaLinks.length}`);

    for (let i = 0; i < Math.min(ctaLinks.length, 15); i++) {
      const href = await ctaLinks[i].getAttribute('href');
      const visible = await ctaLinks[i].isVisible();
      log(`  Result #${i + 1}: CTA found=YES, visible=${visible}, href=${href}`);
      ctaResults.push({ index: i, href, visible });
    }

    if (ctaLinks.length === 0) {
      // Fallback: look for any links to /eredmenyek/tamogatott-projektek/
      const detailLinks = await page.locator('a[href*="/eredmenyek/tamogatott-projektek/"]').all();
      log(`Fallback detail links: ${detailLinks.length}`);
      for (let i = 0; i < Math.min(detailLinks.length, 15); i++) {
        const href = await detailLinks[i].getAttribute('href');
        const text = await detailLinks[i].textContent();
        log(`  Link #${i + 1}: href=${href}, text="${text?.trim().slice(0, 60)}"`);
        ctaResults.push({ index: i, href, visible: true });
      }
    }
  } catch (e) {
    warn(`CTA discovery failed: ${e.message}`);
    await saveArtifact(page, runId, `discovery_cta_${callConfig.id}`);
  }

  // --- Pagination ---
  try {
    const pagers = await page.locator('.e-pager, .e-pagercontainer, [class*="pager"], [class*="pagination"], nav[aria-label*="page"]').all();
    log(`Pagination elements: ${pagers.length}`);
    for (let i = 0; i < pagers.length; i++) {
      const text = await pagers[i].textContent();
      log(`  Pager #${i}: "${text?.trim().slice(0, 120)}"`);
    }

    // Also check for "load more" or infinite scroll indicators
    const loadMore = await page.locator('button:has-text("Több"), button:has-text("Tovább"), button:has-text("Következő")').all();
    log(`Load more / next buttons: ${loadMore.length}`);
    for (let i = 0; i < loadMore.length; i++) {
      const text = await loadMore[i].textContent();
      log(`  Button #${i}: "${text?.trim()}"`);
    }
  } catch (e) {
    warn(`Pagination discovery failed: ${e.message}`);
  }

  // --- __NEXT_DATA__ ---
  try {
    const nextData = await page.evaluate(() => {
      const el = document.querySelector('script#__NEXT_DATA__');
      if (!el) return null;
      const data = JSON.parse(el.textContent);
      const props = data?.props?.pageProps;
      return {
        hasPageProps: !!props,
        keys: props ? Object.keys(props) : [],
        supportedProjectsCount: props?.supportedProjects?.data?.length ?? 0,
        totalCount: props?.supportedProjects?.count ?? 0,
      };
    });
    if (nextData) {
      log(`__NEXT_DATA__: pageProps keys=${nextData.keys.join(', ')}`);
      log(`  supportedProjects in data: ${nextData.supportedProjectsCount}, total count: ${nextData.totalCount}`);
    } else {
      log('__NEXT_DATA__: NOT FOUND');
    }
  } catch (e) {
    warn(`__NEXT_DATA__ discovery failed: ${e.message}`);
  }

  if (ctaResults.length === 0) {
    await saveArtifact(page, runId, `discovery_no_results_${callConfig.id}`);
  }

  return { resultCount, ctaResults, sortingOk };
}

export async function discoverDetailPage(page, detailUrl, runId) {
  log(`--- Detail page discovery: ${detailUrl} ---`);

  const fullUrl = detailUrl.startsWith('http')
    ? detailUrl
    : `https://www.palyazat.gov.hu${detailUrl}`;

  try {
    await page.goto(fullUrl, { waitUntil: 'networkidle', timeout: 30000 });
    log('Detail page loaded: OK');
  } catch (e) {
    error(`Detail page failed to load: ${e.message}`);
    await saveArtifact(page, runId, 'discovery_detail_load_fail');
    return null;
  }

  const expectedLabels = [
    'Pályázati felhívás azonosítója és neve',
    'Projekt azonosítója',
    'Kedvezményezett neve',
    'A projekt címe',
    'Régió',
    'Vármegye',
    'Járás',
    'Település',
    'Támogatási kérelem benyújtásának dátuma',
    'Támogatás megítélésének dátuma',
    'Támogatási szerződés hatályba lépése',
    'Projekt tervezett kezdése',
    'Projekt tervezett befejezése',
    'Megítélt támogatás összege (Ft)',
    'Szerződésben megítélt támogatás összege (Ft)',
    'Projekt összköltsége (Ft)',
    'Támogatási arány (%)',
    'Gazdasági tevékenység',
    'Támogatási forma',
    'Forrás',
  ];

  // Try __NEXT_DATA__ first
  let kv = null;
  try {
    kv = await page.evaluate(() => {
      const el = document.querySelector('script#__NEXT_DATA__');
      if (!el) return null;
      const data = JSON.parse(el.textContent);
      const props = data?.props?.pageProps;
      if (!props) return { error: 'no pageProps' };

      // Look for project details in various possible locations
      const result = { _pagePropsKeys: Object.keys(props) };

      // Try common patterns
      for (const key of Object.keys(props)) {
        const val = props[key];
        if (Array.isArray(val) && val.length > 0 && val[0]?.key) {
          result._detailsArrayKey = key;
          result._detailsCount = val.length;
          for (const item of val) {
            if (item.key && item.value !== undefined) {
              result[item.key] = item.value;
            }
          }
        } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
          // Check if it's a nested object with project data
          if (val.key || val.projektAzonosito || val.kedvezmenyezettNeve) {
            result._nestedObjKey = key;
            Object.assign(result, val);
          }
        }
      }

      return result;
    });
  } catch (e) {
    warn(`__NEXT_DATA__ extraction failed: ${e.message}`);
  }

  if (kv && !kv.error) {
    log(`Detail __NEXT_DATA__: extracted ${Object.keys(kv).filter(k => !k.startsWith('_')).length} fields`);
    if (kv._pagePropsKeys) log(`  pageProps keys: ${kv._pagePropsKeys.join(', ')}`);
    if (kv._detailsArrayKey) log(`  Details array key: "${kv._detailsArrayKey}" (${kv._detailsCount} items)`);

    const found = [];
    const missing = [];
    for (const label of expectedLabels) {
      if (kv[label] !== undefined) {
        found.push(label);
      } else {
        missing.push(label);
      }
    }
    log(`  Labels found: ${found.length}/${expectedLabels.length}`);
    if (missing.length > 0) {
      log(`  Missing: ${missing.join(', ')}`);
    }

    // Print all KV pairs
    for (const [k, v] of Object.entries(kv)) {
      if (!k.startsWith('_')) {
        log(`  KV: "${k}" = "${String(v).slice(0, 100)}"`);
      }
    }
  } else {
    warn(`No KV data from __NEXT_DATA__: ${JSON.stringify(kv)}`);

    // Fallback: try to find data in rendered DOM
    try {
      const rows = await page.locator('tr, .row, [class*="detail"], [class*="info"] > div').all();
      log(`Fallback DOM: found ${rows.length} potential data rows`);
      for (let i = 0; i < Math.min(rows.length, 30); i++) {
        const text = await rows[i].textContent();
        log(`  Row #${i}: "${text?.trim().slice(0, 120)}"`);
      }
    } catch (e) {
      warn(`DOM fallback failed: ${e.message}`);
    }

    await saveArtifact(page, runId, 'discovery_detail_no_data');
  }

  return kv;
}

export async function runDiscovery(browser, calls, runId) {
  log('========================================');
  log('  SELECTOR DISCOVERY MODE');
  log('========================================');

  const context = await browser.newContext();
  const page = await context.newPage();

  for (const callConfig of calls) {
    log('');
    const resultsInfo = await discoverResultsPage(page, callConfig, runId);

    if (resultsInfo && resultsInfo.ctaResults.length > 0) {
      // Visit first detail page
      const firstHref = resultsInfo.ctaResults[0].href;
      if (firstHref) {
        await discoverDetailPage(page, firstHref, runId);
      }
    }
    log('');
  }

  await context.close();
  log('========================================');
  log('  DISCOVERY COMPLETE');
  log('========================================');
}
