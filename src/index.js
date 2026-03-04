import { chromium } from 'playwright';
import { CALLS, HEADLESS, EARLY_STOP_THRESHOLD, INITIAL_MONTHS_BACK } from './config.js';
import { log, error } from './logger.js';
import { runDiscovery } from './discovery.js';
import { scrapeCall } from './scraper.js';
import { mapKvToSchema } from './parser.js';
import { initDb, computeHash, checkRecord, upsertRecord, touchRecord, getSheetRow, closeDb } from './db.js';
import { initSheets, isSheetsEnabled, buildRowIndex, appendRecord, updateRecord, appendRunLog } from './sheets.js';

function generateRunId() {
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `run_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function getDateCutoff(monthsBack) {
  const d = new Date();
  d.setMonth(d.getMonth() - monthsBack);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const args = process.argv.slice(2);
  const isDiscovery = args.includes('--discover');

  // Determine mode: --mode initial | --mode weekly (default: weekly)
  const modeIdx = args.indexOf('--mode');
  const mode = modeIdx !== -1 && args[modeIdx + 1] ? args[modeIdx + 1] : 'weekly';

  const runId = generateRunId();
  const dateCutoff = mode === 'initial' ? getDateCutoff(INITIAL_MONTHS_BACK) : null;

  log(`=== Palyazat Scraper ===`);
  log(`Run ID: ${runId}`);
  log(`Mode: ${isDiscovery ? 'DISCOVERY' : mode.toUpperCase()}`);
  log(`Headless: ${HEADLESS}`);
  if (mode === 'initial') {
    log(`Date cutoff: ${dateCutoff} (${INITIAL_MONTHS_BACK} months back)`);
  } else {
    log(`Early stop threshold: ${EARLY_STOP_THRESHOLD} consecutive existing records`);
  }

  const browser = await chromium.launch({ headless: HEADLESS });

  try {
    if (isDiscovery) {
      await runDiscovery(browser, CALLS, runId);
      return;
    }

    // Initialize persistence
    initDb();
    const sheetsOk = await initSheets();
    let rowIndex = sheetsOk ? await buildRowIndex() : new Map();

    const runData = {
      run_id: runId,
      mode,
      started_at: new Date().toISOString(),
      finished_at: '',
      status: 'running',
      url_211_total: 0, url_211_new: 0, url_211_updated: 0, url_211_skipped: 0,
      url_213_total: 0, url_213_new: 0, url_213_updated: 0, url_213_skipped: 0,
      error_message: '',
    };

    const errors = [];

    for (const callConfig of CALLS) {
      log(`\n========== Scraping ${callConfig.callCode} ==========`);

      const onRecord = async (kv, sourceUrl, cc) => {
        const record = mapKvToSchema(kv, sourceUrl, runId);

        if (!record.record_uid) {
          error(`Record has no project_id, skipping`);
          return 'existing';
        }

        const hash = computeHash(record);
        const status = checkRecord(record.record_uid, hash);

        if (status === 'existing') {
          touchRecord(record.record_uid);
          return 'existing';
        }

        if (status === 'new') {
          log(`NEW: ${record.record_uid} - ${record.beneficiary_name}`);
          if (sheetsOk) {
            const rowNum = await appendRecord(record);
            upsertRecord(record.record_uid, hash, rowNum);
            if (rowNum) rowIndex.set(record.record_uid, rowNum);
          } else {
            upsertRecord(record.record_uid, hash, null);
          }
          return 'new';
        }

        if (status === 'updated') {
          log(`UPDATED: ${record.record_uid} - ${record.beneficiary_name}`);
          if (sheetsOk) {
            let rowNum = rowIndex.get(record.record_uid) || getSheetRow(record.record_uid);
            if (rowNum) {
              await updateRecord(record, rowNum);
            } else {
              rowNum = await appendRecord(record);
              if (rowNum) rowIndex.set(record.record_uid, rowNum);
            }
            upsertRecord(record.record_uid, hash, rowNum);
          } else {
            upsertRecord(record.record_uid, hash, null);
          }
          return 'updated';
        }

        return 'existing';
      };

      try {
        const stats = await scrapeCall(browser, callConfig, runId, onRecord, {
          earlyStopThreshold: EARLY_STOP_THRESHOLD,
          mode,
          dateCutoff,
        });

        const prefix = `url_${callConfig.id}`;
        runData[`${prefix}_total`] = stats.total;
        runData[`${prefix}_new`] = stats.new;
        runData[`${prefix}_updated`] = stats.updated;
        runData[`${prefix}_skipped`] = stats.skipped;
      } catch (e) {
        error(`Call ${callConfig.callCode} failed: ${e.message}`);
        errors.push(`${callConfig.callCode}: ${e.message}`);
      }
    }

    // Finalize run
    runData.finished_at = new Date().toISOString();
    runData.status = errors.length > 0 ? 'partial_error' : 'success';
    runData.error_message = errors.join('; ');

    if (sheetsOk) {
      await appendRunLog(runData);
    }

    log(`\n=== Run Complete ===`);
    log(`Status: ${runData.status}`);
    for (const call of CALLS) {
      const p = `url_${call.id}`;
      log(`${call.callCode}: total=${runData[`${p}_total`]} new=${runData[`${p}_new`]} updated=${runData[`${p}_updated`]} skipped=${runData[`${p}_skipped`]}`);
    }
    if (errors.length > 0) {
      log(`Errors: ${runData.error_message}`);
    }

  } catch (e) {
    error(`Fatal error: ${e.message}`);
    error(e.stack);
  } finally {
    await browser.close();
    closeDb();
  }
}

main().catch(e => {
  console.error('Unhandled error:', e);
  process.exit(1);
});
