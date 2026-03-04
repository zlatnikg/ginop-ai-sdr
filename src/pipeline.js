/**
 * pipeline.js — Orchestrates the lead generation pipeline.
 *
 * Usage:
 *   npm run leads                              # run all steps: apollo → verify → instantly
 *   npm run leads -- --step apollo              # run single step
 *   npm run leads -- --from verify              # run from a step onwards
 *   npm run leads -- --limit 300                # pass limit to all steps
 *   npm run leads -- --re-search-no-leads       # re-try companies that had "org found but no people"
 */

import { spawn } from 'child_process';
import path from 'path';

const STEPS = {
  apollo:            'src/apollo.js',
  website_fallback:  'src/website-fallback.js',
  verify:            'src/verify.js',
  instantly:         'src/instantly.js',
};

const DEFAULT_ORDER = ['apollo', 'website_fallback', 'verify', 'instantly'];

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

function runStep(name, scriptPath, extraArgs = []) {
  return new Promise((resolve, reject) => {
    log(`\n${'='.repeat(60)}`);
    log(`PIPELINE STEP: ${name}`);
    log(`${'='.repeat(60)}\n`);

    const proc = spawn(process.execPath, [scriptPath, ...extraArgs], {
      stdio: 'inherit',
      cwd: process.cwd(),
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        log(`Step ${name} exited with code ${code}`);
        reject(new Error(`Step ${name} failed`));
      } else {
        resolve();
      }
    });
  });
}

async function main() {
  const args = process.argv.slice(2);

  const stepIdx = args.indexOf('--step');
  const fromIdx = args.indexOf('--from');
  const limitIdx = args.indexOf('--limit');
  const monthsIdx = args.indexOf('--decision-date-months');
  const extraArgs = [];
  if (limitIdx !== -1) extraArgs.push('--limit', args[limitIdx + 1]);
  if (monthsIdx !== -1) extraArgs.push('--decision-date-months', args[monthsIdx + 1]);
  if (args.includes('--re-search-no-leads')) extraArgs.push('--re-search-no-leads');

  log('=== Lead Generation Pipeline ===');

  if (stepIdx !== -1) {
    const step = args[stepIdx + 1];
    if (!STEPS[step]) throw new Error(`Unknown step: ${step}. Available: ${Object.keys(STEPS).join(', ')}`);
    await runStep(step, STEPS[step], extraArgs);
  } else if (fromIdx !== -1) {
    const startFrom = args[fromIdx + 1];
    const startAt = DEFAULT_ORDER.indexOf(startFrom);
    if (startAt === -1) throw new Error(`Unknown step: ${startFrom}`);
    for (let i = startAt; i < DEFAULT_ORDER.length; i++) {
      await runStep(DEFAULT_ORDER[i], STEPS[DEFAULT_ORDER[i]], extraArgs);
    }
  } else {
    for (const step of DEFAULT_ORDER) {
      await runStep(step, STEPS[step], extraArgs);
    }
  }

  log('\n=== Pipeline Complete ===');
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
