#!/bin/bash
# Weekly scraper + enricher runner
# Runs: npm run weekly → npm run enrich
# Scheduled via launchd: every Monday at 08:00

set -euo pipefail

SCRAPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="/Users/zlatnik/.nvm/versions/node/v24.13.1/bin/node"

cd "$SCRAPER_DIR"

LOG_DIR="$SCRAPER_DIR/data/logs"
LOG_FILE="$LOG_DIR/weekly_$(date +%Y-%m-%d).log"

mkdir -p "$LOG_DIR"

echo "=== Weekly run started: $(date) ===" | tee -a "$LOG_FILE"

echo "--- Step 1: Weekly scrape ---" | tee -a "$LOG_FILE"
"$NODE" "$SCRAPER_DIR/src/index.js" --mode weekly 2>&1 | tee -a "$LOG_FILE"

echo "--- Step 2: AI enrichment ---" | tee -a "$LOG_FILE"
"$NODE" "$SCRAPER_DIR/src/enrich.js" 2>&1 | tee -a "$LOG_FILE"

echo "=== Weekly run finished: $(date) ===" | tee -a "$LOG_FILE"
