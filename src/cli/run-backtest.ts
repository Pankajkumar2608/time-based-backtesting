import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { BacktestStrategy } from "../domain/types";
import { loadMarketDataBook } from "../data/dataset-store";
import { OptionsBacktester } from "../engine/options-backtester";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dataPath = resolve(String(args.data ?? "data/delta-options-90d/dataset.json"));
  const strategyPath = resolve(String(args.strategy ?? "examples/strategies/time-based-btc-short-strangle.json"));
  const outPath = resolve(String(args.out ?? "results/backtest-result.json"));
  const book = await loadMarketDataBook(dataPath);
  const dataset = book.dataset;
  const strategy = JSON.parse(await readFile(strategyPath, "utf8")) as BacktestStrategy;
  if (args["use-data-range"] === true || args["use-data-range"] === "true") {
    strategy.startAt = dataset.range.startAt;
    strategy.endAt = dataset.range.endAt;
  }
  await book.preloadRange(strategy.startAt, strategy.endAt);
  const result = new OptionsBacktester().run(book, strategy);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2), "utf8");

  console.log("Backtest complete");
  console.log(`Strategy:       ${result.strategyName}`);
  console.log(`Market:         ${dataset.exchange}`);
  console.log(`Trades:         ${result.totalTrades}`);
  console.log(`Net P&L:        ${result.netPnl.toFixed(4)} ${strategy.currency}`);
  console.log(`Return:         ${result.returnPct.toFixed(2)}%`);
  console.log(`Max drawdown:   ${result.maxDrawdown.toFixed(2)}%`);
  console.log(`Win rate:       ${result.winRate.toFixed(2)}%`);
  console.log(`Profit factor:  ${Number.isFinite(result.profitFactor) ? result.profitFactor.toFixed(3) : "∞"}`);
  console.log(`Fees:           ${result.totalFees.toFixed(4)} ${strategy.currency}`);
  console.log(`Open positions: ${result.openPositions.length}`);
  console.log(`Warnings:       ${result.warnings.length}`);
  console.log(`Results:        ${outPath}`);
  for (const warning of result.warnings) console.warn(`[${warning.code}] ${warning.message}`);
}

function parseArgs(values: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let index = 0; index < values.length; index += 1) {
    const item = values[index]!;
    if (!item.startsWith("--")) throw new Error(`Unexpected argument: ${item}`);
    const [key, inline] = item.slice(2).split("=", 2);
    if (inline !== undefined) result[key!] = inline;
    else if (values[index + 1] && !values[index + 1]!.startsWith("--")) result[key!] = values[++index]!;
    else result[key!] = true;
  }
  return result;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
