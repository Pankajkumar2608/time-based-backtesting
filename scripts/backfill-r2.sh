#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ ! -f dist/src/cli/sync-options-r2.js ]]; then
  npm run build
fi
mkdir -p logs
nohup node dist/src/cli/sync-options-r2.js backfill --days "${DAYS:-180}" --underlyings "${UNDERLYINGS:-BTC,ETH}" >> logs/backfill.log 2>&1 &
echo $! > logs/backfill.pid
echo "Backfill started pid=$(cat logs/backfill.pid)"
echo "tail -f $ROOT/logs/backfill.log"
