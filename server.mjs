import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import backtesterPackage from "./dist/src/index.js";

for (const file of [".env", "../traddzybackend/.env"]) {
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (!match || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
    }
  } catch {
    // optional env files
  }
}

const { readManifest, isDatasetDirectory, pullUnderlyingCache } = backtesterPackage;
const ROOT = process.cwd();
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data", "r2-cache"));
const RESULTS_DIR = path.resolve(process.env.RESULTS_DIR || path.join(ROOT, "results"));
const PORT = Number(process.env.PORT || 3010);
const INTERNAL_KEY = process.env.OPTIONS_BACKTEST_INTERNAL_KEY || "";
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 2 * 1024 * 1024);

const MAX_FINISHED_JOBS = 50;
const MAJOR_WARNINGS = new Set([
  "DATA_START_GAP",
  "MISSED_SCHEDULED_ENTRY",
  "LATE_SCHEDULED_EXIT",
  "MISSING_UNDERLYING_PRICE",
  "NO_MATCHING_OPTION",
  "NO_COMMON_EXPIRY",
  "MISSING_OPTION_CANDLE",
  "MARGIN_LIMIT_REJECTED",
  "SIZING_SKIPPED",
  "CLOSE_WITH_STALE_PRICE",
  "MISSING_EXPIRY_SETTLEMENT",
  "ESTIMATED_LIQUIDATION",
  "OPEN_POSITIONS_AT_DATA_END",
]);
const jobs = new Map();
// Long-poll: requests waiting for a job's state to change, by job id.
const waiters = new Map();
const MAX_WAIT_MS = 25_000;
const UNDERLYINGS = ["BTC", "ETH", "XAUT"];
const CONCURRENCY = Math.max(1, Math.floor(Number(process.env.BACKTEST_CONCURRENCY) || 2));
// A stuck worker would hold a concurrency slot forever and block everyone queued behind it.
const JOB_TIMEOUT_MS = Math.max(30_000, Number(process.env.BACKTEST_TIMEOUT_MS) || 5 * 60_000);
let running = 0;
const queue = [];

await mkdir(RESULTS_DIR, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, name: "tradzy-options-backtester", version: "0.3.1" });
    }
    if (!authorized(req)) return sendJson(res, 401, { error: "Unauthorized" });
    return await handleApi(req, res, url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) sendJson(res, 500, { error: message });
    else res.end();
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Options backtester listening on 0.0.0.0:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});

function authorized(req) {
  if (!INTERNAL_KEY || INTERNAL_KEY.length < 32) return false;
  return req.headers["x-internal-secret"] === INTERNAL_KEY;
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/status") {
    return sendJson(res, 200, { datasets: await datasetStatus(), queue: queue.length, running: running > 0, activeJobs: running });
  }

  if (req.method === "POST" && url.pathname === "/api/backtest") {
    const body = await readJsonBody(req);
    const userId = String(body.userId || "");
    const underlying = String(body.underlying || "BTC").toUpperCase();
    const strategy = body.strategy;
    if (!userId) return sendJson(res, 400, { error: "userId is required" });
    if (!strategy || typeof strategy !== "object" || !Array.isArray(strategy.rules)) {
      return sendJson(res, 400, { error: "A strategy with rules[] is required." });
    }
    if (!UNDERLYINGS.includes(underlying)) {
      return sendJson(res, 400, { error: "Underlying must be BTC, ETH or XAUT." });
    }
    const mismatched = legUnderlyings(strategy.rules).filter((item) => item !== underlying);
    if (mismatched.length) {
      return sendJson(res, 400, { error: `Strategy legs use ${mismatched[0]} but the request is for ${underlying}.` });
    }
    pruneJobs();
    const jobId = randomUUID();
    const job = {
      jobId,
      userId,
      underlying,
      strategy,
      status: "queued",
      createdAt: Date.now(),
    };
    jobs.set(jobId, job);
    queue.push(jobId);
    log("queued", { jobId, userId, underlying, strategy: strategy.name, startAt: strategy.startAt, endAt: strategy.endAt, queue: queue.length });
    pump();
    return sendJson(res, 202, { job_id: jobId, status: "queued" });
  }

  const jobMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/i);
  if (req.method === "GET" && jobMatch) {
    const job = jobs.get(jobMatch[1]);
    if (!job) return sendJson(res, 404, { error: "Job not found" });
    const userId = url.searchParams.get("userId") || "";
    if (userId && job.userId !== userId) return sendJson(res, 404, { error: "Job not found" });
    const wait = Math.min(MAX_WAIT_MS, Math.max(0, Number(url.searchParams.get("wait")) || 0));
    const since = url.searchParams.get("since");
    // Hold the request until the state the client already has changes, or the wait runs out.
    if (wait && since === jobState(job)) await waitForChange(job.jobId, wait, res);
    if (res.destroyed) return;
    return sendJson(res, 200, publicJob(job));
  }

  return sendJson(res, 404, { error: "Not found" });
}

function legUnderlyings(node) {
  if (!node || typeof node !== "object") return [];
  const own = node.selector?.underlying ? [String(node.selector.underlying)] : [];
  return own.concat(Object.values(node).flatMap(legUnderlyings));
}

// Finished jobs hold full results in memory; keep only the latest ones.
function pruneJobs() {
  const finished = [...jobs.values()].filter((job) => job.status === "done" || job.status === "failed");
  for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) jobs.delete(job.jobId);
}

async function datasetStatus() {
  const out = [];
  for (const underlying of UNDERLYINGS) {
    const dir = path.join(DATA_DIR, underlying);
    try {
      const manifest = await readManifest(dir);
      out.push({
        underlying,
        startAt: manifest.range.startAt,
        endAt: manifest.range.endAt,
        instruments: manifest.instruments.length,
        optionCandleCount: manifest.optionCandleCount,
        markCandleCount: manifest.markCandleCount,
      });
    } catch {
      out.push({ underlying, missing: true });
    }
  }
  return out;
}

function pump() {
  if (running >= CONCURRENCY) return;
  const jobId = queue.shift();
  if (!jobId) return;
  const job = jobs.get(jobId);
  if (!job) return pump();
  running += 1;
  job.status = "running";
  job.startedAt = Date.now();
  notify(jobId);
  // Everyone still queued moved up one place.
  for (const queuedId of queue) notify(queuedId);
  log("started", { jobId, underlying: job.underlying, waitMs: job.startedAt - job.createdAt });
  runJob(job).finally(() => {
    running -= 1;
    pump();
  });
  pump();
}

async function runJob(job) {
  const started = Date.now();
  try {
    const dir = path.join(DATA_DIR, job.underlying);
    if (!isDatasetDirectory(dir)) {
      log("dataset_missing", { jobId: job.jobId, dir });
      const pullStarted = Date.now();
      const pulled = await pullUnderlyingCache(job.underlying, dir).catch((error) => {
        log("r2_pull_failed", { jobId: job.jobId, error: error instanceof Error ? error.message : String(error) });
        return false;
      });
      log("r2_pull", { jobId: job.jobId, pulled, ms: Date.now() - pullStarted });
      if (!pulled || !isDatasetDirectory(dir)) {
        throw new Error(`${job.underlying} options history is not ready. Wait for the R2 backfill to finish, then retry.`);
      }
    }
    const result = await runBacktestWorker(job.jobId, dir, job.strategy);
    const resultPath = path.join(RESULTS_DIR, `${job.jobId}.json.gz`);
    await writeFile(resultPath, gzipSync(JSON.stringify(result)));
    job.status = "done";
    job.runtimeMs = Date.now() - started;
    job.result = {
      ...summary(result),
      ...tradeStats(result.trades),
      strategy: job.strategy,
      equityCurve: downsample(result.equityCurve, 400),
      trades: result.trades.slice(0, 2000),
      fills: result.fills.slice(0, 4000),
      // Only problems that change trades or P&L reach the user; the saved result file keeps all of them.
      warnings: result.warnings.filter((warning) => MAJOR_WARNINGS.has(warning.code)).slice(0, 500),
      skippedEntries: result.skippedEntries,
      resultPath,
    };
    log("done", {
      jobId: job.jobId,
      runtimeMs: job.runtimeMs,
      trades: result.totalTrades,
      netPnl: result.netPnl,
      warnings: result.warnings.length,
    });
  } catch (error) {
    job.status = "failed";
    job.error = error instanceof Error ? error.message : String(error);
    job.runtimeMs = Date.now() - started;
    log("failed", { jobId: job.jobId, runtimeMs: job.runtimeMs, error: job.error });
  } finally {
    notify(job.jobId);
  }
}

function jobState(job) {
  return job.status === "queued" ? `queued:${queue.indexOf(job.jobId) + 1}` : job.status;
}

function waitForChange(jobId, ms, res) {
  return new Promise((resolve) => {
    let set = waiters.get(jobId);
    if (!set) waiters.set(jobId, (set = new Set()));
    const done = () => {
      clearTimeout(timer);
      res.off("close", done);
      set.delete(done);
      if (!set.size && waiters.get(jobId) === set) waiters.delete(jobId);
      resolve();
    };
    const timer = setTimeout(done, ms);
    res.on("close", done);
    set.add(done);
  });
}

function notify(jobId) {
  for (const done of [...(waiters.get(jobId) || [])]) done();
}

function runBacktestWorker(jobId, dir, strategy) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(ROOT, "dist/src/cli/backtest-job-worker.js"), {
      workerData: { jobId, dir, strategy },
    });
    let settled = false;
    const timer = setTimeout(() => {
      worker.terminate();
      finish(new Error(`Backtest took longer than ${Math.round(JOB_TIMEOUT_MS / 60_000)} min and was stopped. Try a shorter date range.`));
    }, JOB_TIMEOUT_MS);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    worker.on("message", (message) => {
      if (message?.progress) {
        log(message.stage || "progress", { jobId, ...message, progress: undefined });
        return;
      }
      if (message?.ok) finish(undefined, message.result);
      else finish(new Error(message?.error || "Backtest worker failed"));
    });
    worker.on("error", (error) => finish(error));
    worker.on("exit", (code) => {
      finish(new Error(`Backtest worker exited ${code} without a result`));
    });
  });
}

function log(event, fields) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), src: "options-backtest", event, ...fields }));
}

function summary(result) {
  return {
    strategyId: result.strategyId,
    strategyName: result.strategyName,
    startingCapital: result.startingCapital,
    endingEquity: result.endingEquity,
    netPnl: result.netPnl,
    returnPct: result.returnPct,
    maxDrawdown: result.maxDrawdown,
    winRate: result.winRate,
    profitFactor: result.profitFactor,
    totalTrades: result.totalTrades,
    totalFees: result.totalFees,
    totalSlippage: result.totalSlippage,
    assumptions: result.assumptions,
  };
}

function tradeStats(trades) {
  let winSum = 0;
  let lossSum = 0;
  let wins = 0;
  let losses = 0;
  let maxProfit = 0;
  let maxLoss = 0;
  let winStreak = 0;
  let lossStreak = 0;
  let currentWin = 0;
  let currentLoss = 0;
  for (const trade of trades || []) {
    const pnl = Number(trade.netPnl) || 0;
    if (pnl > 0) {
      wins += 1;
      winSum += pnl;
      maxProfit = Math.max(maxProfit, pnl);
      currentWin += 1;
      currentLoss = 0;
      winStreak = Math.max(winStreak, currentWin);
    } else if (pnl < 0) {
      losses += 1;
      lossSum += pnl;
      maxLoss = Math.min(maxLoss, pnl);
      currentLoss += 1;
      currentWin = 0;
      lossStreak = Math.max(lossStreak, currentLoss);
    } else {
      currentWin = 0;
      currentLoss = 0;
    }
  }
  return {
    avgWinningTrade: wins ? winSum / wins : 0,
    avgLosingTrade: losses ? lossSum / losses : 0,
    maxProfit,
    maxLoss,
    winningStreak: winStreak,
    losingStreak: lossStreak,
  };
}

function publicJob(job) {
  return {
    job_id: job.jobId,
    status: job.status,
    state: jobState(job),
    error: job.error,
    runtimeMs: job.runtimeMs,
    ...(job.status === "queued" ? { queuePosition: queue.indexOf(job.jobId) + 1 } : {}),
    result: job.result,
  };
}

function downsample(items, limit) {
  if (!items?.length || items.length <= limit) return items || [];
  const sampled = [];
  const step = (items.length - 1) / (limit - 1);
  for (let index = 0; index < limit; index += 1) sampled.push(items[Math.round(index * step)]);
  return sampled;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
