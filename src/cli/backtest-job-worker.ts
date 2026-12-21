import { parentPort, workerData } from "node:worker_threads";
import { loadMarketDataBook } from "../data/dataset-store";
import { OptionsBacktester } from "../engine/options-backtester";
import type { BacktestStrategy } from "../domain/types";

async function main(): Promise<void> {
  const { dir, strategy } = workerData as { dir: string; strategy: BacktestStrategy };
  const book = await loadMarketDataBook(dir);
  await book.preloadRange(strategy.startAt, strategy.endAt);
  const result = new OptionsBacktester().run(book, strategy);
  parentPort?.postMessage({ ok: true, result });
}

main().catch((error: unknown) => {
  parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
});
