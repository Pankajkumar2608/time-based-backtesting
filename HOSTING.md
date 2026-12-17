# Hosting Tradzy Options Lab

## Render (included `render.yaml`)

1. Push this project to a GitHub repository.
2. In Render, create a new Blueprint and select that repository.
3. Review the Node web service and persistent disk described by `render.yaml`, then deploy.
4. After deployment, open the service's Environment page and copy the generated `APP_TOKEN` value.
5. Open the app URL, select the key icon in the top bar, paste the token and connect.
6. Go to **Data manager** and begin with a 7-day BTC download. The app downloads the full near-spot chain for every expiry in that window. Increase the lookback only after checking the host's memory and disk usage.

The blueprint stores datasets and full backtest results on `/var/data` so they survive service restarts. The current deployment uses one Node process; do not scale to multiple instances without moving job state and storage to shared infrastructure.

## Docker

```bash
docker build -t tradzy-options-lab .
docker run --rm -p 3000:3000 \
  -e APP_TOKEN='replace-with-a-long-random-secret' \
  -e DATA_DIR=/var/data \
  -e RESULTS_DIR=/var/data/results \
  -v options-lab-data:/var/data \
  tradzy-options-lab
```

Open `http://localhost:3000` and enter the same `APP_TOKEN` via the key icon.

## Local run

```bash
npm install
npm start
```

Open `http://localhost:3000`. For local testing, `APP_TOKEN` can be left unset. See `.env.example` for supported environment variables.

## Resource and safety notes

- Start small (7 days, BTC, 50–120 symbols, concurrency 1–2); option product history can create many requests and a large JSON dataset.
- The server loads the selected dataset into memory for each backtest. Choose a host with enough memory for your data size.
- Keep `APP_TOKEN` enabled or put the app behind a private network / access proxy. The UI is not a multi-tenant service.
- Do not commit real downloaded datasets, results or access tokens to source control.
