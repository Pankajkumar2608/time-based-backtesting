# Hosting the options backtester

Run this on a 4 GB EC2 next to Grid Bot. The Next.js app talks to it over HTTPS with `OPTIONS_BACKTEST_INTERNAL_KEY`. Do not run the 180-day Delta download from a laptop.

## Service

```bash
cp .env.example .env
# set OPTIONS_BACKTEST_INTERNAL_KEY, R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
docker compose up -d --build
```

The API listens on port 3010. Point `OPTIONS_BACKTEST_API_URL` at this host.

## 180-day R2 backfill

History is Snappy parquet in `tradzy-data` under `market_data/delta/options/{BTC|ETH}/`. Run the first fill in the background on this machine:

```bash
chmod +x scripts/backfill-r2.sh
npm run data:backfill:bg
tail -f logs/backfill.log
```

Docker:

```bash
docker compose --profile jobs run --rm options-backfill
```

When it finishes, the log prints object counts and size. Then pull onto the API disk if the cache is empty:

```bash
npm run data:pull -- --underlyings BTC,ETH
```

Nightly top-up:

```cron
15 1 * * * cd /opt/optionsBacktester && /usr/bin/node dist/src/cli/sync-options-r2.js sync >> logs/sync.log 2>&1
```

Keep `DATA_DIR` the same for the API and the sync job. Default is `data/r2-cache`; Docker uses `/var/data/r2-cache`.
