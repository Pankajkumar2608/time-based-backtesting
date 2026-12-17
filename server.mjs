import http from "node:http";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import backtesterPackage from "./dist/src/index.js";
import demoPackage from "./dist/src/testing/demo-fixture.js";

const { OptionsBacktester, downloadDeltaIndiaOptions } = backtesterPackage;
const { createSyntheticDemo } = demoPackage;
const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const DATASETS_DIR = path.join(DATA_DIR, "datasets");
const RESULTS_DIR = path.resolve(process.env.RESULTS_DIR || path.join(ROOT, "results"));
const PORT = Number(process.env.PORT || 3000);
const APP_TOKEN = process.env.APP_TOKEN || "";
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 512 * 1024 * 1024);

let downloadJob = { running: false, status: "idle", message: "No download has been started.", startedAt: null, finishedAt: null, datasetName: null, error: null };

await mkdir(DATASETS_DIR, { recursive: true });
await mkdir(RESULTS_DIR, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      if (APP_TOKEN && (req.method !== "GET" || url.pathname.startsWith("/api/results/") || url.pathname === "/api/option-chain") && req.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        return sendJson(res, 401, { error: "This test instance requires an APP_TOKEN. Enter it in the app header." });
      }
      return await handleApi(req, res, url);
    }
    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) sendJson(res, 500, { error: message });
    else res.end();
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tradzy Options Lab listening on 0.0.0.0:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, name: "Tradzy Options Lab", requiresToken: Boolean(APP_TOKEN), version: "0.3.1" });
  }

  if (req.method === "GET" && pathname === "/api/data") {
    return sendJson(res, 200, { datasets: await listDatasets(), download: downloadJob });
  }

  if (req.method === "GET" && pathname === "/api/option-chain") {
    const datasetName = safeJsonName(url.searchParams.get("dataset") || "");
    const underlying = String(url.searchParams.get("underlying") || "BTC").toUpperCase();
    const expiryIndex = Math.max(0, Math.min(10, Number(url.searchParams.get("expiryIndex") || 0)));
    const requestedAsOf = Number(url.searchParams.get("asOf") || 0);
    const dataset = JSON.parse(await readFile(path.join(DATASETS_DIR, datasetName), "utf8"));
    validateDatasetShape(dataset);
    const asOf = Number.isFinite(requestedAsOf) && requestedAsOf > 0
      ? Math.min(requestedAsOf, dataset.range.endAt)
      : dataset.range.endAt;
    const spotCandle = latestCandleAtOrBefore(dataset.underlyingCandles?.[underlying] || [], asOf);
    if (!spotCandle) return sendJson(res, 404, { error: `No ${underlying} underlying candle exists at the selected historical timestamp.` });
    const matching = dataset.instruments.filter((item) => item.underlying === underlying);
    const expiries = [...new Set(matching.map((item) => item.expiryAt).filter((time) => time > spotCandle.timestamp))].sort((a, b) => a - b);
    const usableExpiries = expiries.length ? expiries : [...new Set(matching.map((item) => item.expiryAt))].sort((a, b) => a - b);
    const expiryAt = usableExpiries[expiryIndex];
    if (expiryAt === undefined) return sendJson(res, 200, { underlying, snapshotAt: spotCandle.timestamp, spotPrice: spotCandle.close, expiries: [], expiryIndex, rows: [] });
    const byStrike = new Map();
    for (const instrument of matching.filter((item) => item.expiryAt === expiryAt)) {
      const strike = Number(instrument.strike);
      if (!Number.isFinite(strike)) continue;
      if (!byStrike.has(strike)) byStrike.set(strike, { strike, call: null, put: null });
      const traded = latestCandleAtOrBefore(dataset.optionCandles?.[instrument.symbol] || [], spotCandle.timestamp);
      const mark = latestCandleAtOrBefore(dataset.markCandles?.[instrument.symbol] || [], spotCandle.timestamp);
      byStrike.get(strike)[instrument.right] = {
        symbol: instrument.symbol,
        traded: traded?.close ?? null,
        mark: mark?.close ?? null,
        tradedAt: traded?.timestamp ?? null,
        markAt: mark?.timestamp ?? null,
      };
    }
    const rows = [...byStrike.values()].sort((a, b) => a.strike - b.strike).slice(0, 120);
    return sendJson(res, 200, {
      underlying,
      snapshotAt: spotCandle.timestamp,
      spotPrice: spotCandle.close,
      expiryAt,
      expiries: usableExpiries,
      expiryIndex,
      rows,
      note: "Historical latest-close snapshot. Not a live order-book quote.",
    });
  }

  if (req.method === "GET" && pathname === "/api/download/status") {
    return sendJson(res, 200, downloadJob);
  }

  if (req.method === "GET" && pathname === "/api/strategy/example") {
    const strategy = JSON.parse(await readFile(path.join(ROOT, "examples/strategies/time-based-btc-short-strangle.json"), "utf8"));
    return sendJson(res, 200, strategy);
  }

  if (req.method === "POST" && pathname === "/api/demo") {
    const { dataset, strategy } = createSyntheticDemo();
    const name = "synthetic-demo.json";
    await writeFile(path.join(DATASETS_DIR, name), JSON.stringify(dataset), "utf8");
    return sendJson(res, 201, { dataset: await datasetSummary(name), strategy, notice: "Synthetic fixture only. These prices are not Delta market history." });
  }

  if (req.method === "POST" && pathname === "/api/dataset/upload") {
    const raw = await readBody(req);
    let dataset;
    try { dataset = JSON.parse(raw); } catch { return sendJson(res, 400, { error: "Upload is not valid JSON." }); }
    validateDatasetShape(dataset);
    const requested = String(req.headers["x-file-name"] || "uploaded-dataset.json");
    const name = safeJsonName(requested);
    await writeFile(path.join(DATASETS_DIR, name), JSON.stringify(dataset), "utf8");
    return sendJson(res, 201, { dataset: await datasetSummary(name) });
  }

  if (req.method === "POST" && pathname === "/api/download") {
    if (downloadJob.running) return sendJson(res, 409, { error: "A Delta data download is already running." });
    const body = await readJsonBody(req);
    const days = clampNumber(body.days, 1, 180, 30);
    const underlyings = normalizeUnderlyings(body.underlyings);
    const maxSymbols = clampNumber(body.maxSymbols, 10, 1_000, 120);
    const strikeBandPct = clampNumber(body.strikeBandPct, 0.05, 0.75, 0.2);
    const concurrency = clampNumber(body.concurrency, 1, 3, 2);
    const includeMarkPrice = body.includeMarkPrice !== false;
    const endAt = Date.now();
    const startAt = endAt - days * 24 * 60 * 60 * 1_000;
    const datasetName = `delta-${underlyings.join("-").toLowerCase()}-${days}d-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    downloadJob = { running: true, status: "running", message: "Starting Delta Exchange India download…", startedAt: new Date().toISOString(), finishedAt: null, datasetName, error: null };
    runDownload({ startAt, endAt, underlyings, includeMarkPrice, strikeBandPct, maxSymbols, concurrency, datasetName });
    return sendJson(res, 202, { accepted: true, datasetName, message: "Download started. This page will show progress." });
  }

  if (req.method === "POST" && pathname === "/api/backtest") {
    const body = await readJsonBody(req);
    const datasetName = safeJsonName(body.datasetName || "");
    const datasetRaw = await readFile(path.join(DATASETS_DIR, datasetName), "utf8");
    const dataset = JSON.parse(datasetRaw);
    validateDatasetShape(dataset);
    const strategy = body.strategy;
    if (!strategy || typeof strategy !== "object" || !Array.isArray(strategy.rules)) {
      return sendJson(res, 400, { error: "A valid strategy object with rules[] is required." });
    }
    const started = Date.now();
    const result = new OptionsBacktester().run(dataset, strategy);
    const resultId = `backtest-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const resultPath = path.join(RESULTS_DIR, `${resultId}.json`);
    await writeFile(resultPath, JSON.stringify(result), "utf8");
    const view = {
      ...result,
      equityCurve: downsample(result.equityCurve, 1_200),
      runtimeMs: Date.now() - started,
      resultId,
      fullResultUrl: `/api/results/${resultId}`,
    };
    return sendJson(res, 200, view);
  }

  if (req.method === "GET" && pathname.startsWith("/api/results/")) {
    const resultId = pathname.slice("/api/results/".length).replace(/\.json$/, "");
    if (!/^backtest-[\w-]+$/.test(resultId)) return sendJson(res, 400, { error: "Invalid result id." });
    const file = path.join(RESULTS_DIR, `${resultId}.json`);
    const content = await readFile(file, "utf8");
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${resultId}.json"`,
      "Cache-Control": "no-store",
    });
    return res.end(content);
  }

  return sendJson(res, 404, { error: "API route not found." });
}

async function runDownload(options) {
  try {
    const dataset = await downloadDeltaIndiaOptions({
      startAt: options.startAt,
      endAt: options.endAt,
      underlyings: options.underlyings,
      includeMarkPrice: options.includeMarkPrice,
      strikeBandPct: options.strikeBandPct,
      maxSymbols: options.maxSymbols,
      concurrency: options.concurrency,
      indexSymbols: {},
      onProgress: (message) => { downloadJob.message = message; },
    });
    await writeFile(path.join(DATASETS_DIR, options.datasetName), JSON.stringify(dataset), "utf8");
    downloadJob = {
      ...downloadJob,
      running: false,
      status: "completed",
      message: `Download complete: ${dataset.instruments.length} contracts and ${Object.values(dataset.optionCandles).reduce((n, rows) => n + rows.length, 0).toLocaleString()} option candles.`,
      finishedAt: new Date().toISOString(),
      datasetName: options.datasetName,
    };
  } catch (error) {
    downloadJob = {
      ...downloadJob,
      running: false,
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
      error: error instanceof Error ? error.stack || error.message : String(error),
      finishedAt: new Date().toISOString(),
    };
  }
}

async function listDatasets() {
  const names = (await readdir(DATASETS_DIR)).filter((name) => name.endsWith(".json")).sort().reverse();
  const summaries = [];
  for (const name of names) {
    try { summaries.push(await datasetSummary(name)); }
    catch (error) { summaries.push({ name, invalid: true, error: error instanceof Error ? error.message : String(error) }); }
  }
  return summaries;
}

async function datasetSummary(name) {
  const file = path.join(DATASETS_DIR, safeJsonName(name));
  const [raw, fileInfo] = await Promise.all([readFile(file, "utf8"), stat(file)]);
  const dataset = JSON.parse(raw);
  const optionSymbols = Object.keys(dataset.optionCandles || {});
  const optionCandleCount = optionSymbols.reduce((sum, symbol) => sum + (dataset.optionCandles[symbol]?.length || 0), 0);
  const underlyingSymbols = Object.keys(dataset.underlyingCandles || {});
  const markSymbols = Object.keys(dataset.markCandles || {});
  return {
    name,
    source: dataset.source,
    exchange: dataset.exchange,
    resolution: dataset.resolution,
    timezone: dataset.timezone,
    startAt: dataset.range?.startAt,
    endAt: dataset.range?.endAt,
    instruments: dataset.instruments?.length || 0,
    optionSymbols: optionSymbols.length,
    optionCandles: optionCandleCount,
    underlyingSymbols,
    optionUnderlyings: [...new Set((dataset.instruments || []).map((instrument) => instrument.underlying))],
    markSymbols: markSymbols.length,
    bytes: fileInfo.size,
    generatedAt: dataset.generatedAt || null,
    notes: dataset.dataQuality?.notes || [],
  };
}

function validateDatasetShape(dataset) {
  if (!dataset || dataset.resolution !== "1m" || !Array.isArray(dataset.instruments) || !dataset.optionCandles || !dataset.underlyingCandles || !dataset.range) {
    throw new Error("Dataset must contain resolution=1m, instruments[], optionCandles, underlyingCandles and range.");
  }
  if (!Number.isFinite(dataset.range.startAt) || !Number.isFinite(dataset.range.endAt)) throw new Error("Dataset range timestamps are invalid.");
}

function normalizeUnderlyings(value) {
  const allowed = new Set(["BTC", "ETH", "SOL"]);
  const items = (Array.isArray(value) ? value : ["BTC"]).map((item) => String(item).trim().toUpperCase()).filter(Boolean);
  const clean = [...new Set(items)].filter((item) => allowed.has(item));
  if (!clean.length) throw new Error("Choose at least one supported underlying: BTC, ETH or SOL.");
  return clean;
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function latestCandleAtOrBefore(candles, timestamp) {
  if (!Array.isArray(candles) || !candles.length) return null;
  let low = 0;
  let high = candles.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (candles[middle].timestamp <= timestamp) { found = middle; low = middle + 1; }
    else high = middle - 1;
  }
  return found >= 0 ? candles[found] : null;
}

function safeJsonName(value) {
  const base = path.basename(String(value || "dataset.json")).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
  const clean = base.toLowerCase().endsWith(".json") ? base : `${base}.json`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}\.json$/.test(clean)) throw new Error("Dataset filename contains unsupported characters.");
  return clean;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`Request exceeds configured body limit (${MAX_BODY_BYTES} bytes).`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  try { return JSON.parse(raw || "{}"); }
  catch { throw new Error("Request body must be valid JSON."); }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function downsample(items, limit) {
  if (items.length <= limit) return items;
  const sampled = [];
  const step = (items.length - 1) / (limit - 1);
  for (let index = 0; index < limit; index += 1) sampled.push(items[Math.round(index * step)]);
  return sampled;
}

async function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405); return res.end("Method not allowed");
  }
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { decoded = "/"; }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const file = path.resolve(PUBLIC_DIR, relative);
  if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`) && file !== path.join(PUBLIC_DIR, "index.html")) {
    res.writeHead(403); return res.end("Forbidden");
  }
  try {
    const content = await readFile(file);
    const ext = path.extname(file).toLowerCase();
    const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream", "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300" });
    return req.method === "HEAD" ? res.end() : res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
}
