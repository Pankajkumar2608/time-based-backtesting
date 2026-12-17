import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { MarketDataset } from "../domain/types";
import { MarketDataBook } from "../data/market-data";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fileIndex = args.indexOf("--file");
  const file = resolve(fileIndex >= 0 ? args[fileIndex + 1] ?? "" : "data/delta-options-90d/dataset.json");
  if (!file) throw new Error("Usage: npm run data:validate -- --file path/to/dataset.json");
  const dataset = JSON.parse(await readFile(file, "utf8")) as MarketDataset;
  const book = new MarketDataBook(dataset);
  const optionBars = Object.values(dataset.optionCandles).reduce((sum, rows) => sum + rows.length, 0);
  const indexBars = Object.values(dataset.underlyingCandles).reduce((sum, rows) => sum + rows.length, 0);
  console.log("Dataset validation passed");
  console.log(`Exchange:             ${dataset.exchange}`);
  console.log(`Source:               ${dataset.source}`);
  console.log(`Range:                ${new Date(dataset.range.startAt).toISOString()} → ${new Date(dataset.range.endAt).toISOString()}`);
  console.log(`Option products:      ${book.instrumentsBySymbol.size}`);
  console.log(`Option candles:       ${optionBars.toLocaleString()}`);
  console.log(`Mark-price candles:   ${Object.values(dataset.markCandles ?? {}).reduce((sum, rows) => sum + rows.length, 0).toLocaleString()}`);
  console.log(`Underlying candles:   ${indexBars.toLocaleString()}`);
  for (const note of dataset.dataQuality?.notes ?? []) console.log(`NOTE: ${note}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
