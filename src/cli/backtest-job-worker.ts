import { parentPort, workerData } from "node:worker_threads";
import { loadMarketDataBook } from "../data/dataset-store";
import { OptionsBacktester } from "../engine/options-backtester";
import type { BacktestStrategy, BacktestWarning } from "../domain/types";

function progress(stage: string, fields: Record<string, unknown> = {}): void {
  parentPort?.postMessage({ progress: true, stage, ...fields });
}

function countByCode(warnings: BacktestWarning[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { code } of warnings) counts[code] = (counts[code] ?? 0) + 1;
  return counts;
}

async function main(): Promise<void> {
  const { jobId, dir, strategy } = workerData as { jobId?: string; dir: string; strategy: BacktestStrategy };
  const loadStarted = Date.now();
  progress("load_start", { jobId, dir, strategy: strategy.name, startAt: strategy.startAt, endAt: strategy.endAt });
  const book = await loadMarketDataBook(dir);
  progress("load_done", {
    jobId,
    ms: Date.now() - loadStarted,
    instruments: book.dataset.instruments.length,
    underlyings: book.allUnderlyingSymbols(),
  });
  await book.preloadRange(strategy.startAt, strategy.endAt);
  const runStarted = Date.now();
  progress("engine_start", { jobId, rules: strategy.rules.length });
  const result = new OptionsBacktester().run(book, strategy);
  progress("engine_done", {
    jobId,
    ms: Date.now() - runStarted,
    trades: result.totalTrades,
    fills: result.fills.length,
    warnings: result.warnings.length,
    netPnl: result.netPnl,
    warningCodes: countByCode(result.warnings),
  });
  if (result.skippedEntries.length) progress("entries_skipped", { jobId, trades: result.totalTrades, reasons: result.skippedEntries });
  parentPort?.postMessage({ ok: true, result });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  progress("worker_failed", { error: message });
  parentPort?.postMessage({ ok: false, error: message });
});
