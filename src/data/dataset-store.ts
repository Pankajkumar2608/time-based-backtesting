import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat as statAsync, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MarketDataset, OptionInstrument } from "../domain/types";
import { MarketDataBook } from "./market-data";
import { packedFileName, parsePacked, type PackedCandleSeries } from "./packed-candles";
import { parquetFileName, readParquetSeries, writeParquetSeries } from "./parquet-candles";

export type CandleKind = "underlying" | "option" | "mark";

export interface DatasetManifest {
  source: MarketDataset["source"];
  exchange: string;
  resolution: "1m";
  timezone: string;
  generatedAt?: string;
  range: { startAt: number; endAt: number };
  /** Earliest date the download asked for; history before range.startAt does not exist. */
  requestedStartAt?: number;
  instruments: OptionInstrument[];
  dataQuality?: MarketDataset["dataQuality"];
  optionSymbols: string[];
  markSymbols: string[];
  underlyingSymbols: string[];
  underlyingPrice?: MarketDataset["underlyingPrice"];
  optionCandleCount: number;
  markCandleCount: number;
  underlyingCandleCount: number;
}

export async function writePackedSeries(
  dir: string,
  kind: CandleKind,
  symbol: string,
  series: PackedCandleSeries,
): Promise<void> {
  const folder = join(dir, "candles", kind);
  await mkdir(folder, { recursive: true });
  await writeParquetSeries(join(folder, parquetFileName(symbol)), series);
}

export async function writeDatasetManifest(dir: string, manifest: DatasetManifest): Promise<void> {
  await mkdir(dir, { recursive: true });
  // Renamed into place so a backtest never reads a half-written file.
  const path = join(dir, "manifest.json");
  await writeFile(`${path}.tmp`, JSON.stringify(manifest), "utf8");
  await rename(`${path}.tmp`, path);
}

export function isDatasetDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory() && statSync(join(path, "manifest.json")).isFile();
  } catch {
    return false;
  }
}

export async function ensureEngineCache(path: string): Promise<void> {
  if (!isDatasetDirectory(path)) return;
  for (const kind of ["underlying", "option", "mark"] as const) {
    const folder = join(path, "candles", kind);
    if (!existsSync(folder)) continue;
    for (const name of await readdir(folder)) {
      if (!name.endsWith(".json")) continue;
      const parquetPath = join(folder, name.replace(/\.json$/, ".parquet"));
      if (existsSync(parquetPath)) await unlink(join(folder, name));
    }
  }
}

export async function loadMarketDataBook(path: string): Promise<MarketDataBook> {
  if (existsSync(path) && statSync(path).isDirectory()) {
    if (!isDatasetDirectory(path)) {
      throw new Error(`Options history is not ready at ${path}. Wait for the R2 backfill to finish, then retry.`);
    }
    await ensureEngineCache(path);
    const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as DatasetManifest;
    if (manifest.source === "delta" && manifest.underlyingPrice !== "futures") {
      throw new Error(`Data at ${path} was built from spot prices. Run the backfill again to download futures data.`);
    }
    const underlying: Record<string, PackedCandleSeries> = {};
    for (const symbol of manifest.underlyingSymbols) {
      underlying[symbol] = await readSeriesFile(join(path, "candles", "underlying"), symbol);
    }
    const dataset: MarketDataset = {
      source: manifest.source,
      exchange: manifest.exchange,
      resolution: "1m",
      timezone: manifest.timezone,
      generatedAt: manifest.generatedAt,
      underlyingPrice: manifest.underlyingPrice,
      range: manifest.range,
      instruments: manifest.instruments,
      optionCandles: {},
      markCandles: manifest.markSymbols.length ? {} : undefined,
      underlyingCandles: {},
      dataQuality: manifest.dataQuality,
    };
    return new MarketDataBook(dataset, { lazyDir: path, packed: { underlying } });
  }
  const dataset = JSON.parse(readFileSync(path, "utf8")) as MarketDataset;
  return new MarketDataBook(dataset);
}

export async function readSeriesFile(dir: string, symbol: string): Promise<PackedCandleSeries> {
  const parquetPath = join(dir, parquetFileName(symbol));
  try {
    return await readParquetSeries(parquetPath);
  } catch {
    return readPackedFile(join(dir, packedFileName(symbol)));
  }
}

export function readPackedFile(path: string): PackedCandleSeries {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`Missing candle file: ${path}`);
  }
  return parsePacked(JSON.parse(readFileSync(path, "utf8")));
}

export async function datasetBytes(path: string): Promise<number> {
  const info = await statAsync(path);
  if (info.isFile()) return info.size;
  let total = 0;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    total += await datasetBytes(join(path, entry.name));
  }
  return total;
}

export async function readManifest(path: string): Promise<DatasetManifest> {
  return JSON.parse(await readFile(join(path, "manifest.json"), "utf8")) as DatasetManifest;
}
