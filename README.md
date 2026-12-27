# Tradzy Options Backtester

## Server setup (end to end)

Use a 4 GB RAM machine with at least 100 GB disk. Ubuntu 22.04+. Open ports 80 and 443. Keep 3010 on localhost behind Nginx. The Next.js app must call this service over HTTPS in production.

Repo: `https://github.com/Pankajkumar2608/time-based-backtesting.git`

### 1. Packages

```bash
sudo apt update
sudo apt install -y ca-certificates curl git nginx docker.io docker-compose-v2
sudo systemctl enable --now docker nginx
sudo usermod -aG docker "$USER"
newgrp docker
docker --version
docker compose version
```

If `docker compose` is missing, install `docker-compose-v2` again or use `docker-compose`.

If you see `permission denied` on `/var/run/docker.sock`:

```bash
sudo usermod -aG docker "$USER"
newgrp docker
docker ps
```

Or run compose with sudo until you log out and back in: `sudo docker compose up -d --build`.

### 2. Clone and env

```bash
sudo mkdir -p /opt/options-backtester
sudo chown "$USER":"$USER" /opt/options-backtester
git clone https://github.com/Pankajkumar2608/time-based-backtesting.git /opt/options-backtester
cd /opt/options-backtester
cp .env.example .env
openssl rand -hex 32
nano .env
```

Set:

```bash
PORT=3010
DATA_DIR=./data/r2-cache
RESULTS_DIR=./results
OPTIONS_BACKTEST_INTERNAL_KEY=<the openssl value, 32+ chars>
OPTIONS_SERIES_CACHE=1024
R2_ENDPOINT_URL=<same R2 endpoint as the Python backend>
R2_ACCESS_KEY_ID=<same R2 key>
R2_SECRET_ACCESS_KEY=<same R2 secret>
R2_BUCKET_NAME=tradzy-data
```

Do not commit `.env`.

### 3. Start the API

```bash
cd /opt/options-backtester
docker compose up -d --build
curl -s http://127.0.0.1:3010/api/health
```

Health should return `"ok": true`.

### 4. Download the full history of BTC

This downloads everything since 2024-06-01 (when Delta India listed BTC options) to the server disk and copies it to R2. Leave it in the background. ETH and XAUT come later.

```bash
cd /opt/options-backtester
docker compose --profile jobs build
docker compose --profile jobs run -d --name options-backfill options-backfill
docker logs -f options-backfill
```

Backtests read from the `options-data` volume on the server disk. Never run `docker compose down -v`, which deletes it.

Daily update (`crontab -e`), which fetches only new and still-live contracts. `flock` stops two runs overlapping:

```bash
30 22 * * * cd /opt/options-backtester && flock -n /tmp/options-sync.lock docker compose --profile jobs run --rm options-backfill node --max-old-space-size=3072 dist/src/cli/sync-options-r2.js sync --underlyings BTC >> sync.log 2>&1
```

A backtest stays blocked until that underlying finishes: the downloader writes `manifest.json` only after every selected contract succeeds, then uploads to R2. Partial parquet on disk is not a finished dataset.

If the log stops with `429 Too Many Requests`, rebuild with the rate-limit retry, then start the same backfill again. It keeps parquet already saved in `r2-cache/BTC`. Do not delete that folder.

If the log stops with `ENOSPC` or `No space left on device`, free Docker build cache first. Keep the parquet folders:

```bash
df -h
docker stop options-backfill
docker rm options-backfill
docker builder prune -af
df -h
```

If the root volume is under 100 GB, enlarge the EBS volume in AWS, then grow the filesystem (`growpart` + `resize2fs` or `xfs_growfs`). After `git pull` and `docker compose up -d --build`, start the backfill again.

When it finishes, the log prints object counts and size. Confirm:

```bash
docker compose exec options-backtester node dist/src/cli/sync-options-r2.js measure --underlyings BTC,ETH
```

The API reads `/var/data/r2-cache` on the same Docker volume, so a finished backfill is already on disk. If the cache is empty later:

```bash
docker compose exec options-backtester node dist/src/cli/sync-options-r2.js pull --underlyings BTC,ETH
```

Check loaded ranges (replace the key):

```bash
curl -s -H "X-Internal-Secret: YOUR_OPTIONS_BACKTEST_INTERNAL_KEY" http://127.0.0.1:3010/api/status
```

### 5. HTTPS

Point a DNS A record at this server, then:

```bash
sudo tee /etc/nginx/sites-available/options-backtester >/dev/null <<'EOF'
server {
    listen 80;
    server_name options.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:3010;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 120s;
    }
}
EOF
sudo ln -sf /etc/nginx/sites-available/options-backtester /etc/nginx/sites-enabled/options-backtester
sudo nginx -t && sudo systemctl reload nginx
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d options.yourdomain.com
curl -s https://options.yourdomain.com/api/health
```

### 6. Point Tradzy at this host

On the Next.js host / Vercel env:

```bash
OPTIONS_BACKTEST_API_URL=https://options.yourdomain.com
OPTIONS_BACKTEST_INTERNAL_KEY=<same key as the options server .env>
```

Redeploy Next.js after changing those.

### 7. Nightly top-up

```bash
sudo crontab -e
```

```cron
15 1 * * * cd /opt/options-backtester && docker compose exec -T options-backtester node dist/src/cli/sync-options-r2.js sync --underlyings BTC,ETH >> /opt/options-backtester/logs/sync.log 2>&1
```

```bash
mkdir -p /opt/options-backtester/logs
```

### Node without Docker

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
cd /opt/options-backtester
npm install
npm run build
sudo tee /etc/systemd/system/options-backtester.service >/dev/null <<EOF
[Unit]
Description=Tradzy options backtester
After=network.target

[Service]
Type=simple
User=$USER
WorkingDirectory=/opt/options-backtester
EnvironmentFile=/opt/options-backtester/.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --max-old-space-size=3072 server.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now options-backtester
curl -s http://127.0.0.1:3010/api/health
chmod +x scripts/backfill-r2.sh
npm run data:backfill:bg
tail -f logs/backfill.log
```

Then do the Nginx, Next.js env, and cron steps above. For cron on this path use:

```cron
15 1 * * * cd /opt/options-backtester && /usr/bin/node dist/src/cli/sync-options-r2.js sync --underlyings BTC,ETH >> /opt/options-backtester/logs/sync.log 2>&1
```

### Shared EC2 with traddzybackend (one server for both)

Run this service and `traddzybackend` on one EC2. Use the **existing backend EC2** (the IP in `NEXT_PUBLIC_PYTHON_BACKEND_URL`), so the Next.js backend URL stays the same. Only the options DNS record moves.

That host runs backend work only: Django (Firebase reads and writes, indicator backtests, optimizer, arbitrage page), Celery, Celery beat (nightly R2/Delta sync) and the Telegram link bot. Live trading (`live-orchestrator`, `delta-feed`) sits behind the `live` compose profile and does not start.

| Service | Port | Exposed |
|---------|------|---------|
| Django `tradzy_web` | 8000 | public (Next.js calls it) |
| options-backtester | 3010 | `127.0.0.1` only, through Nginx 443 |
| Redis `tradzy_redis` | 6379 | `127.0.0.1` only |

**Size:** 8 GB RAM. Options uses up to 3 GB of heap, and Celery is capped at 2 GB. Use at least 150 GB of disk: about 100 GB of options parquet plus the Nautilus image. On 4 GB, set `BACKTEST_CONCURRENCY: "1"` and add swap.

1. In AWS, stop the backend instance, change its type to 8 GB, and start it again. Give it an Elastic IP, or its public IP changes on stop. Grow the EBS volume, then run `sudo growpart /dev/nvme0n1 1 && sudo resize2fs /dev/nvme0n1p1` (use `xfs_growfs /` on XFS). In the security group, open 80 and 443, and keep 6379 and 3010 closed.
2. Update the backend and remove the live containers:

   ```bash
   cd ~/traddzybackend && git pull
   docker rm -f tradzy_live_orchestrator tradzy_delta_feed 2>/dev/null
   docker compose up -d
   docker ps --format '{{.Names}}'   # redis, web, celery, celery_beat, arbitrage_scanner, telegram_bot
   ```

   If the backend runs under `supervisord.conf` instead of Docker, nothing changes there: it never started live trading.
3. Install this service with steps 1–3 above. Copy `.env` from the old options server, with the same `OPTIONS_BACKTEST_INTERNAL_KEY`. Fill the data volume from R2 instead of downloading again from Delta:

   ```bash
   cd /opt/options-backtester && docker compose up -d --build
   docker compose exec options-backtester node dist/src/cli/sync-options-r2.js pull --underlyings BTC
   curl -s -H "X-Internal-Secret: $KEY" http://127.0.0.1:3010/api/status
   ```

4. Point the options DNS A record at this host. Then do step 5 (Nginx + certbot) here. Next.js env does not change if `OPTIONS_BACKTEST_API_URL` is that domain.
5. Move the nightly cron line (step 4 / 7) to this host's crontab. Remove it from the old server.
6. Run one options backtest and one indicator backtest from the app. Then stop the old options EC2, and terminate it a few days later. The parquet copy is already in R2.

To run live trading on some other host later: `docker compose --profile live up -d`.

---

A deterministic, time/event-driven **options strategy** backtester. It is not an indicator backtester and does not require RSI, MACD, moving averages, or indicator-generated signals. Strategies are described as clock events, market/portfolio conditions, and actions over individual option contracts.

The first exchange adapter targets **Delta Exchange India** public market data. The engine itself is exchange-neutral: exchange-specific data, contract specs, fees and settlement are kept behind adapters / metadata.

> **Data honesty:** the included demo uses labelled synthetic fixtures. A live Delta historical-data download could not be performed from the build environment because outbound DNS/network access was unavailable. The downloader is included, and its API pagination / candle-chunking behaviour is covered by mocked adapter tests. Do not treat the demo output as a market backtest.

## Capabilities

- Clock-based rules: once, daily, or selected weekdays in Indian Standard Time.
- Event triggers: completed-bar conditions and position-closed events.
- Strategy condition tree: `all`, `any`, `not`, and comparison operators over time, underlying candles, portfolio, positions, variables, and close events.
- Multi-leg option groups: calls / puts, long / short, atomic package entry.
- Contract selection: nearest / second-nearest / exact / minimum-days expiry; ATM / OTM / ITM / offset / fixed strike / target premium.
- Position-level premium stop, target, trailing stop, and traded-price or mark-price trigger source.
- Group-level max loss / profit / trailing protection and portfolio max loss / profit / trailing protection.
- Delayed actions, close-event re-entry, strategy variables, partial closes, and max entries / concurrent groups.
- Exchange fee model, GST, configurable slippage, option contract multiplier, quote-to-account FX scalar, margin utilization gate, and estimated short-option maintenance breach/liquidation.
- Cash settlement at 17:30 IST using the exchange settlement price when available; otherwise it estimates intrinsic value from the prior 30 one-minute index closes and labels that approximation.
- Reproducible result ledger: each fill and trade has timestamp, reason, fees, spot reference and contract symbol; warnings identify ambiguous candles, missing data and modeled approximations.
- Delta India downloader: option product catalogue pagination, 2,000-candle request cap chunking, 1-minute traded candles, underlying index candles, optional mark candles, bounded concurrency and retries.

## Requirements

- Node.js 20+ (tested with Node 22).
- Internet access to Delta's public India API for live data download.
- No API key is needed for the public historical market-data endpoints used here.

## Install and verify

```bash
npm install
npm test
npm run demo
```

`npm test` compiles the TypeScript project and runs all tests with Node's built-in test runner. `npm run demo` executes a tiny synthetic two-leg strategy. The synthetic fixture exists only to prove the engine's deterministic workflow; it is not a sample of Delta prices.

## Download 90 days of Delta India option data

From the project root:

```bash
npm run data:download -- --days 90 --underlyings BTC,ETH
```

Defaults:

- Base URL: `https://api.india.delta.exchange`
- Underlyings: BTC, ETH
- Resolution: 1 minute
- Every expiry in the window, with a near-spot call/put chain (ATM ± 6 listed strikes around that expiry's observed underlying range). Far OTM/ITM strikes are omitted because they are not required for ATM/OTM backtests.
- Mark-price candles: enabled by default (use `--no-mark` to skip them; mark data is required for accurate mark-trigger stops and margin checks)
- Concurrency: 12 API requests at a time (override with `--concurrency`)
- Output: `data/delta-options-90d/dataset.json`
- Optional: `--chain-steps 8` for a wider per-expiry chain, `--max-symbols 120` only for a smoke-test budget, `--strike-band 0` to skip the coarse catalogue prefilter

Optional arguments:

```bash
npm run data:download -- \
  --from 2026-09-17 \
  --to 2026-12-16 \
  --underlyings BTC,ETH,SOL \
  --strike-band 0.15 \
  --concurrency 2 \
  --out data/custom/delta-options.json
```

The downloader includes every expiry in the requested window. For each expiry it keeps the near-spot call and put chain around that expiry's observed underlying range so ATM, 1-OTM and 2-OTM selectors can resolve. Contract metadata comes from Delta's Products endpoint; minute traded and mark candles are fetched for each selected symbol. It does not invent candles to fill API gaps.

**Important historical-data check:** exchange product catalogues can change, and data availability / retention is controlled by Delta. Review the download summary and run the validator before using a dataset. A symbol with no option candles is listed in the dataset notes and cannot be used for entry.

## Validate and run the example strategy

```bash
npm run data:validate -- --file data/delta-options-90d/dataset.json
npm run backtest -- \
  --data data/delta-options-90d/dataset.json \
  --strategy examples/strategies/time-based-btc-short-strangle.json \
  --use-data-range \
  --out results/btc-short-strangle.json
```

The example strategy is a **time-driven BTC short strangle**: at 09:30 Asia/Kolkata, it selects one OTM call and one OTM put in the nearest expiry, applies per-leg premium stops / targets / trailing controls, group risk controls, and exits at 15:15 Asia/Kolkata. It is an example configuration, not a recommendation or claim of profitability. Adjust the capital, size, strikes, dates and limits to match the data and contract.

The example JSON contains a reference date range. Passing `--use-data-range` makes the CLI set `startAt` and `endAt` to the actual dataset range automatically. Omit it to run only a hand-selected date window. The engine intersects its event timeline with the available market data and warns about remaining open positions at data end.

## Writing a custom strategy

The TypeScript domain schema is `src/domain/types.ts`. A rule has a trigger, an optional condition, and one or more actions. Actions can open or close a group, set/increment a strategy variable, or schedule nested actions after a delay.

Example concept:

```json
{
  "id": "open-at-0930",
  "trigger": {
    "type": "time",
    "at": "09:30",
    "timezone": "Asia/Kolkata",
    "frequency": "daily"
  },
  "condition": {
    "type": "compare",
    "left": { "type": "portfolio", "field": "openPositionCount" },
    "operator": "eq",
    "right": 0
  },
  "actions": [
    {
      "type": "open_position",
      "groupId": "morning-strangle",
      "legs": [
        {
          "id": "short-call",
          "side": "sell",
          "contracts": 1,
          "selector": {
            "underlying": "BTC",
            "right": "call",
            "expiry": { "kind": "nearest" },
            "strike": { "kind": "otm", "steps": 1 }
          },
          "risk": {
            "stopLossPct": 0.3,
            "takeProfitPct": 0.5,
            "triggerSource": "mark"
          }
        }
      ]
    }
  ]
}
```

For a short option, `stopLossPct: 0.3` triggers after the option premium rises 30% from entry; `takeProfitPct: 0.5` triggers after premium falls 50%. The percentage is a decimal fraction, not a whole-number percent.

Read `docs/ENGINE_SPEC.md` before adding new action types or changing execution ordering. Keep strategy definition separate from exchange data and fill simulation.

## Engine lifecycle and execution assumptions

The simulator runs on the union of underlying-index timestamps. At each minute it processes expiry settlement, due scheduled actions, clock rules, intrabar risk, mark-to-market, portfolio/margin risk, equity recording, then completed-bar rules. Bar-close-triggered actions are queued for the next available minute, avoiding same-bar look-ahead.

1-minute OHLC cannot establish the order of movements inside a candle. If both a stop and target lie inside the same bar, the default is conservative stop-first and an `AMBIGUOUS_INTRABAR_STOP_TARGET` warning is emitted. This is not tick-accurate execution. For tick-perfect ordering, a future tick/trade replay adapter is required.

Market entries use the candle open. A stop/target uses the configured trigger price (with gap handling). Slippage is a separate cost per trade, deducted from net P&L like fees; it does not change any price (ADR 0005). A limit orderbook queue model is not currently implemented; do not interpret this as maker queue simulation.

Missing option candles are never silently forward-filled for entries or stop triggers. A multi-leg package is rejected atomically if any leg lacks the entry candle. Last known traded close can be used for mark-to-market or a forced close with an explicit warning where applicable.

## Fee model (Delta Exchange India)

The default India options fee model is:

- Trading fee: 0.010% of underlying notional.
- Cap: 3.5% of option premium value.
- GST: 18% on the base trading fee.
- Maker/taker distinction: the current India options schedule used by this adapter applies the same percentage; product-specific commission metadata or strategy overrides take precedence where supplied.

Underlying notional uses underlying/index price × contracts × product contract value. Option premium value uses option premium × contracts × product contract value. Fees are charged on both entry and exit fills. A worthless expiry settlement has zero premium value, therefore the fee cap drives the calculated fee to zero. Review Delta's current fee documentation and historical fee schedule before relying on older periods. Use `feeSchedule` to set timestamp-effective maker/taker rates, premium caps and GST when historical rates changed; the most recent effective entry applies to each fill. This fee model covers exchange trading fee + GST, not personal tax treatment or any other account-specific charge.

## Margin / liquidation model

The adapter imports product initial- and maintenance-margin rate metadata when supplied. The fallback default for short options follows Delta India published base-margin guidance: initial margin = index × 0.5% + option mark premium; maintenance = index × 0.25% + option mark premium. The simulator checks estimated equity against estimated maintenance margin and queues a conservative close for the next available minute.

This is **not a replica of Delta's private risk engine**. Portfolio offsets, size-dependent margin scaling, cross-collateral haircuts, insurance-fund / ADL logic, liquidation priority and all intrabar margin transitions are not modeled. Treat liquidation results as guardrail estimates. Margin metadata and assumptions are written to warnings / result assumptions.

## Known limitations (read before interpreting results)

1. One-minute OHLC is not tick replay. Intrabar stop/target ambiguity uses a configurable conservative policy.
2. The current downloader fetches candle OHLC, not order-book depth or full trade prints. Slippage is a configurable approximation; limit queue position / partial fills are not simulated.
3. Delta margin is approximated from public product metadata / published base rules. Margin scaling factors and portfolio offsets are not yet modeled as the exchange's live risk engine.
4. Currency conversion is a strategy-level fixed scalar. Historical FX series are not automatically downloaded.
5. Fee percentages can change. Supply a dated/appropriate override when backtesting a period whose historical fee schedule differs from the current India schedule.
6. The downloader is public-data-only and currently writes a JSON dataset. Very wide strike bands and long ranges can create large downloads; begin with BTC only and a narrower strike band if needed.
7. Expiry settlement prefers an explicit product settlement price. When that is absent, the engine reconstructs intrinsic value using the prior 30 one-minute index closes as an approximation of the published TWAP and marks the trade with a warning.
8. Strategies must not assume all expiries, strikes, marks or candles exist for every minute. Validate the data and inspect warnings on every run.

## Project structure

```text
src/
  domain/       typed strategy, instrument, fill, position and result models
  engine/       deterministic event loop, rule evaluation and position lifecycle
  exchange/     Delta India market-data and fee adapters
  data/         market-data indexing and validation
  report/       analytics helpers
  cli/          download, validate and run commands
examples/
  strategies/   example JSON strategies
  run-demo.ts   deterministic synthetic demonstration
 test/          engine, adapter and fee tests
 docs/          engine spec, research notes, domain model and ADRs
```

## Engineering method

The design was informed by the public [Matt Pocock `skills` repository](https://github.com/mattpocock/skills): research primary sources, establish domain language / decisions, build vertical slices with public-interface tests, keep modules deep with clear seams, and review behaviour against explicit requirements. The repository could not be cloned in this execution environment because external DNS resolution was unavailable; its public guidance and the primary Delta documentation were used as reference material.

## Browser strategy builder (v0.3.1)

The browser UI is a test/research interface connected to the same TypeScript simulator used by the CLI. It supports up to six independently configured legs, including short/long straddles and strangles, iron condors, iron flies, bull put spreads and bear call spreads. Legs have independent direction, CE/PE, strike selector (ATM/OTM/ITM/fixed/premium), quantity, stop, target and optional trailing settings.

The visual builder also exposes custom weekdays, scheduled entry/exit time, hold-to-expiry, group max loss / target, per-leg percentage or absolute-premium stops and targets, optional trailing stops, a nearest-expiry ATM straddle premium skip filter, a completed-bar underlying momentum entry filter, move-remaining-legs-to-cost adjustment, conditional re-entry after the group is flat, slippage, liquidity assumption and editable fee inputs. A collapsed historical option-chain viewer shows the selected dataset's latest available call/put traded and mark premiums for a chosen expiry; it is explicitly a historical snapshot, not a live quote. Advanced JSON remains available for combinations beyond the visual controls.

Engine additions covered by regression tests:

- `option_metric.atm_straddle_premium` uses a common listed ATM strike and the selected traded/mark source; missing paired pricing fails closed.
- `underlying_change_pct` uses completed close-to-close bars, avoiding same-candle look-ahead.
- `move_group_stop_to_cost` changes each remaining leg's stop premium to that leg's own entry premium.
- `weekdays` time triggers can use any configured weekday subset (Monday=1 through Sunday=7).
- `stopLossPremium` / `takeProfitPremium` accept absolute option-premium trigger prices in addition to percentage-based controls.

This project remains a backtesting test tool; live order deployment is outside its scope. Do not treat a 1-minute OHLC fill as tick/order-book execution.

## Browser testing UI (Tradzy Options Lab)

A lightweight same-origin web UI is included for configuring and running the engine without writing JSON by hand.

```bash
npm install
npm start
```

Open `http://localhost:3000`. The UI supports:

- Visual time-based strategy configuration (short/long straddle, strangle and single-leg call/put).
- Entry/exit schedules, expiry and strike selection, leg premium SL/TP/trailing controls, group P&L limits and execution assumptions.
- Advanced strategy JSON inspection/editing.
- Uploading normalized 1-minute `MarketDataset` JSON files.
- Starting a Delta India options download from the UI (default 30 days, BTC, mark candles enabled). The downloader includes every expiry in the window and the near-spot call/put chain needed for ATM/OTM backtests; you do not choose a symbol cap.
- Running a backtest through the same `OptionsBacktester` TypeScript implementation used by the CLI.
- Equity curve, trades/fills/warnings ledgers, plus JSON and CSV exports.

### Host it

The app is one Node service; no separate frontend build or database is required. It uses the `DATA_DIR` environment variable for uploaded/downloaded datasets and `RESULTS_DIR` for full backtest results.

Production setup is the **Server setup (end to end)** section at the top of this README.

**Security note:** this is a research/testing interface, not a multi-user production service. Keep it behind an access token or private network. Backtest and data-download POST endpoints can consume significant CPU, memory, bandwidth and disk. Start with a 7- or 30-day lookback, monitor storage, and do not expose an unprotected instance publicly.

### Data format

The upload expects the normalized project `MarketDataset` shape (`resolution: "1m"`, `instruments`, `optionCandles`, `underlyingCandles`, `range`, optional `markCandles` and `dataQuality`). It does not directly ingest arbitrary CSV files. Convert CSV to this schema first.

The built-in **Load synthetic demo** button creates a tiny labelled fixture for a UI smoke test. Its prices are synthetic and must not be interpreted as historical market performance.
