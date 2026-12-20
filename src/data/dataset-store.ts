import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, stat as statAsync, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MarketDataset, OptionInstrument } from "../domain/types";
import { MarketDataBook } from "./market-data";
import { packedFileName, parsePacked, serializePacked, type PackedCandleSeries } from "./packed-candles";
import { parquetFileName, readParquetSeries, writeParquetSeries } from "./parquet-candles";

export type CandleKind = "underlying" | "option" | "mark";

export interface DatasetManifest {
  source: MarketDataset["source"];
  exchange: string;
  resolution: "1m";
  timezone: string;
  generatedAt?: string;
  range: { startAt: number; endAt: number };
  instruments: OptionInstrument[];
  dataQuality?: MarketDataset["dataQuality"];
  optionSymbols: string[];
  markSymbols: string[];
  underlyingSymbols: string[];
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
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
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
      if (!name.endsWith(".parquet")) continue;
      const parquetPath = join(folder, name);
      const jsonPath = join(folder, name.replace(/\.parquet$/, ".json"));
      const parquetStat = statSync(parquetPath);
      const jsonStat = existsSync(jsonPath) ? statSync(jsonPath) : undefined;
      if (jsonStat && jsonStat.mtimeMs >= parquetStat.mtimeMs) continue;
      const series = await readParquetSeries(parquetPath);
      await writeFile(jsonPath, serializePacked(series), "utf8");
    }
  }
}

export async function loadMarketDataBook(path: string): Promise<MarketDataBook> {
  if (isDatasetDirectory(path)) {
    await ensureEngineCache(path);
    const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as DatasetManifest;
    const underlying: Record<string, PackedCandleSeries> = {};
    for (const symbol of manifest.underlyingSymbols) {
      underlying[symbol] = readPackedFile(join(path, "candles", "underlying", packedFileName(symbol)));
    }
    const dataset: MarketDataset = {
      source: manifest.source,
      exchange: manifest.exchange,
      resolution: "1m",
      timezone: manifest.timezone,
      generatedAt: manifest.generatedAt,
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
