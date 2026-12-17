import http from "node:http";
import { readFile, writeFile, mkdir, readdir, stat, rm, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import backtesterPackage from "./dist/src/index.js";
import demoPackage from "./dist/src/testing/demo-fixture.js";

const { OptionsBacktester, downloadDeltaIndiaOptionsToDirectory, loadMarketDataBook, isDatasetDirectory, readManifest, datasetBytes } = backtesterPackage;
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
    const datasetName = safeDatasetName(url.searchParams.get("dataset") || "");
    const underlying = String(url.searchParams.get("underlying") || "BTC").toUpperCase();
    const expiryIndex = Math.max(0, Math.min(10, Number(url.searchParams.get("expiryIndex") || 0)));
    const requestedAsOf = Number(url.searchParams.get("asOf") || 0);
    const book = loadMarketDataBook(path.join(DATASETS_DIR, datasetName));
    const dataset = book.dataset;
    validateDatasetShape(dataset, book);
    const asOf = Number.isFinite(requestedAsOf) && requestedAsOf > 0
      ? Math.min(requestedAsOf, dataset.range.endAt)
      : dataset.range.endAt;
    const spotCandle = book.candleAtOrBefore("underlying", underlying, asOf);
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
      const traded = book.candleAtOrBefore("traded", instrument.symbol, spotCandle.timestamp);
      const mark = book.candleAtOrBefore("mark", instrument.symbol, spotCandle.timestamp);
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
    const concurrency = 12;
    const includeMarkPrice = body.includeMarkPrice !== false;
    const endAt = Date.now();
    const startAt = endAt - days * 24 * 60 * 60 * 1_000;
    const datasetName = `delta-${underlyings.join("-").toLowerCase()}-${days}d-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    downloadJob = { running: true, status: "running", message: "Starting full backtest-chain download from Delta Exchange India…", startedAt: new Date().toISOString(), finishedAt: null, datasetName, error: null };
    runDownload({ startAt, endAt, underlyings, includeMarkPrice, concurrency, datasetName });
    return sendJson(res, 202, { accepted: true, datasetName, message: "Download started. Every expiry in the window is included with its near-spot call/put chain." });
  }

  if (req.method === "POST" && pathname === "/api/backtest") {
    const body = await readJsonBody(req);
    const datasetName = safeDatasetName(body.datasetName || "");
    const book = loadMarketDataBook(path.join(DATASETS_DIR, datasetName));
    validateDatasetShape(book.dataset, book);
    const strategy = body.strategy;
    if (!strategy || typeof strategy !== "object" || !Array.isArray(strategy.rules)) {
      return sendJson(res, 400, { error: "A valid strategy object with rules[] is required." });
    }
    const started = Date.now();
    const result = new OptionsBacktester().run(book, strategy);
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
  const tmpDir = path.join(DATASETS_DIR, `${options.datasetName}.tmp`);
  const finalDir = path.join(DATASETS_DIR, options.datasetName);
  try {
    await rm(tmpDir, { recursive: true, force: true });
    const dataset = await downloadDeltaIndiaOptionsToDirectory({
      startAt: options.startAt,
      endAt: options.endAt,
      underlyings: options.underlyings,
      includeMarkPrice: options.includeMarkPrice,
      maxSymbols: 0,
      concurrency: options.concurrency,
      indexSymbols: {},
      outDir: tmpDir,
      onProgress: (message) => { downloadJob.message = message; },
    });
    await rm(finalDir, { recursive: true, force: true });
    await rename(tmpDir, finalDir);
    downloadJob = {
      ...downloadJob,
      running: false,
      status: "completed",
      message: `Download complete: ${dataset.instruments.length} contracts and ${dataset.optionCandleCount.toLocaleString()} option candles.`,
      finishedAt: new Date().toISOString(),
      datasetName: options.datasetName,
    };
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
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
  const entries = await readdir(DATASETS_DIR, { withFileTypes: true });
  const names = entries
    .filter((entry) => {
      if (entry.name.endsWith(".tmp")) return false;
      if (entry.isDirectory()) return true;
      return entry.isFile() && entry.name.endsWith(".json");
    })
    .map((entry) => entry.name)
    .sort()
    .reverse();
  const summaries = [];
  for (const name of names) {
    try { summaries.push(await datasetSummary(name)); }
    catch (error) { summaries.push({ name, invalid: true, error: error instanceof Error ? error.message : String(error) }); }
  }
  return summaries;
}

async function datasetSummary(name) {
  const file = path.join(DATASETS_DIR, safeDatasetName(name));
  if (isDatasetDirectory(file)) {
    const [manifest, bytes] = await Promise.all([readManifest(file), datasetBytes(file)]);
    return {
      name,
      source: manifest.source,
      exchange: manifest.exchange,
      resolution: manifest.resolution,
      timezone: manifest.timezone,
      startAt: manifest.range?.startAt,
      endAt: manifest.range?.endAt,
      instruments: manifest.instruments?.length || 0,
      optionSymbols: manifest.optionSymbols?.length || 0,
      optionCandles: manifest.optionCandleCount || 0,
      underlyingSymbols: manifest.underlyingSymbols || [],
      optionUnderlyings: [...new Set((manifest.instruments || []).map((instrument) => instrument.underlying))],
      markSymbols: manifest.markSymbols?.length || 0,
      bytes,
      generatedAt: manifest.generatedAt || null,
      notes: manifest.dataQuality?.notes || [],
    };
  }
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

function validateDatasetShape(dataset, book) {
  if (!dataset || dataset.resolution !== "1m" || !Array.isArray(dataset.instruments) || !dataset.range) {
    throw new Error("Dataset must contain resolution=1m, instruments[] and range.");
  }
  const hasUnderlying = book
    ? book.allUnderlyingSymbols().length > 0
    : Boolean(dataset.underlyingCandles && Object.keys(dataset.underlyingCandles).length);
  if (!hasUnderlying) throw new Error("Dataset must contain underlyingCandles.");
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

function safeJsonName(value) {
  const base = path.basename(String(value || "dataset.json")).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
  const clean = base.toLowerCase().endsWith(".json") ? base : `${base}.json`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}\.json$/.test(clean)) throw new Error("Dataset filename contains unsupported characters.");
  return clean;
}

function safeDatasetName(value) {
  const base = path.basename(String(value || "dataset")).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
  if (base.toLowerCase().endsWith(".json")) return safeJsonName(base);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}$/.test(base)) throw new Error("Dataset name contains unsupported characters.");
  return base;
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
