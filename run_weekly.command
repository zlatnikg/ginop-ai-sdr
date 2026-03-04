#!/bin/bash
# Weekly scraper + enricher runner
# Launched via launchd using `open`, runs in Terminal.app for full permissions
# Schedule: every Monday at 10:00

set -euo pipefail

SCRAPER_DIR="/Users/zlatnik/Documents/Coding/Claude/scraper"
NODE="/Users/zlatnik/.nvm/versions/node/v24.13.1/bin/node"

# Must cd to project dir so dotenv finds .env and SQLite uses the correct DB path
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
echo ""
echo "Done! This window will close in 10 seconds..."
sleep 10
