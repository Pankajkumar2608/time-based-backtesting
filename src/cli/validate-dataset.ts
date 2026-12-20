import { resolve } from "node:path";
import { isDatasetDirectory, loadMarketDataBook, readManifest } from "../data/dataset-store";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fileIndex = args.indexOf("--file");
  const file = resolve(fileIndex >= 0 ? args[fileIndex + 1] ?? "" : "data/datasets/delta-options-90d");
  if (!file) throw new Error("Usage: npm run data:validate -- --file path/to/dataset");
  const book = await loadMarketDataBook(file);
  const dataset = book.dataset;
  const counts = isDatasetDirectory(file)
    ? await readManifest(file)
    : {
        optionCandleCount: Object.values(dataset.optionCandles).reduce((sum, rows) => sum + rows.length, 0),
        markCandleCount: Object.values(dataset.markCandles ?? {}).reduce((sum, rows) => sum + rows.length, 0),
        underlyingCandleCount: Object.values(dataset.underlyingCandles).reduce((sum, rows) => sum + rows.length, 0),
      };
  console.log("Dataset validation passed");
  console.log(`Exchange:             ${dataset.exchange}`);
  console.log(`Source:               ${dataset.source}`);
  console.log(`Range:                ${new Date(dataset.range.startAt).toISOString()} → ${new Date(dataset.range.endAt).toISOString()}`);
  console.log(`Option products:      ${book.instrumentsBySymbol.size}`);
  console.log(`Option candles:       ${counts.optionCandleCount.toLocaleString()}`);
  console.log(`Mark-price candles:   ${counts.markCandleCount.toLocaleString()}`);
  console.log(`Underlying candles:   ${counts.underlyingCandleCount.toLocaleString()}`);
  for (const note of dataset.dataQuality?.notes ?? []) console.log(`NOTE: ${note}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
