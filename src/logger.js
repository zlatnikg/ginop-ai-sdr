import fs from 'fs';
import path from 'path';

const ARTIFACTS_DIR = path.resolve('artifacts');

function timestamp() {
  return new Date().toISOString();
}

export function log(msg, ...args) {
  console.log(`[${timestamp()}] ${msg}`, ...args);
}

export function warn(msg, ...args) {
  console.warn(`[${timestamp()}] WARN: ${msg}`, ...args);
}

export function error(msg, ...args) {
  console.error(`[${timestamp()}] ERROR: ${msg}`, ...args);
}

export async function saveArtifact(page, runId, label) {
  const dir = path.join(ARTIFACTS_DIR, runId || 'unknown');
  fs.mkdirSync(dir, { recursive: true });

  const ts = Date.now();
  const safeName = label.replace(/[^a-z0-9_-]/gi, '_').slice(0, 60);

  const screenshotPath = path.join(dir, `${ts}_${safeName}.png`);
  const htmlPath = path.join(dir, `${ts}_${safeName}.html`);

  try {
    await page.screenshot({ path: screenshotPath, fullPage: true });
    log(`Screenshot saved: ${screenshotPath}`);
  } catch (e) {
    error(`Failed to save screenshot: ${e.message}`);
  }

  try {
    const html = await page.content();
    fs.writeFileSync(htmlPath, html, 'utf-8');
    log(`HTML saved: ${htmlPath}`);
  } catch (e) {
    error(`Failed to save HTML: ${e.message}`);
  }
}
