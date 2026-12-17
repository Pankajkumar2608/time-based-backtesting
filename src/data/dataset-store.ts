import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MarketDataset, OptionInstrument } from "../domain/types";
import { MarketDataBook } from "./market-data";
import { packedFileName, parsePacked, serializePacked, type PackedCandleSeries } from "./packed-candles";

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
  await writeFile(join(folder, packedFileName(symbol)), serializePacked(series), "utf8");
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

export function loadMarketDataBook(path: string): MarketDataBook {
  if (isDatasetDirectory(path)) {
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

export function readPackedFile(path: string): PackedCandleSeries {
  return parsePacked(JSON.parse(readFileSync(path, "utf8")));
}

export async function datasetBytes(path: string): Promise<number> {
  const info = await stat(path);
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
