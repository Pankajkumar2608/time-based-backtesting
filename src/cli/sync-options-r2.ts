import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { downloadDeltaIndiaOptionsToDirectory } from "../exchange/delta-data";
import { readManifest, writeDatasetManifest, type DatasetManifest } from "../data/dataset-store";
import { parquetFileName, readParquetSeries, writeParquetSeries } from "../data/parquet-candles";
import { mergePackedSeries, trimPackedSeries } from "../data/series-merge";
import { optionsPrefix, r2Delete, r2GetToFile, r2List, r2PutBytes, r2PutFile } from "../data/r2";
import type { OptionInstrument } from "../domain/types";
import type { PackedCandleSeries } from "../data/packed-candles";

const INDEX: Record<string, string> = { BTC: ".DEXBTUSD", ETH: ".DEETHUSD", SOL: ".DESOLUSD" };
const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  loadEnvFiles();
  const args = parseArgs(process.argv.slice(2));
  const command = String(args._[0] ?? "sync");
  const days = numberArg(args, "days", 180);
  const underlyings = String(args.underlyings ?? "BTC,ETH").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
  const cacheRoot = resolve(String(args.cache ?? process.env.DATA_DIR ?? "data/r2-cache"));
  if (command === "measure") {
    await measure(underlyings);
    return;
  }
  if (command === "pull") {
    for (const underlying of underlyings) await pullUnderlying(underlying, join(cacheRoot, underlying));
    return;
  }
  if (command !== "sync" && command !== "backfill") throw new Error("Usage: sync-options-r2 [backfill|sync|pull|measure]");
  const endAt = Date.now();
  const startAt = endAt - days * DAY_MS;
  for (const underlying of underlyings) {
    await syncUnderlying({
      underlying,
      startAt,
      endAt,
      cacheDir: join(cacheRoot, underlying),
      full: command === "backfill",
    });
  }
  await measure(underlyings);
}

async function syncUnderlying(options: {
  underlying: string;
  startAt: number;
  endAt: number;
  cacheDir: string;
  full: boolean;
}): Promise<void> {
  const { underlying, startAt, endAt, cacheDir } = options;
  await mkdir(cacheDir, { recursive: true });
  const pulled = options.full ? false : await pullUnderlying(underlying, cacheDir);
  const existing = pulled ? await readManifest(cacheDir).catch(() => undefined) : undefined;
  const fetchFrom = existing
    ? Math.max(startAt, (lastCachedTimestamp(existing) ?? startAt) - 2 * 60 * 60 * 1000)
    : startAt;
  const tmpDir = `${cacheDir}.incoming`;
  await rm(tmpDir, { recursive: true, force: true });
  console.log(`[${underlying}] downloading ${new Date(fetchFrom).toISOString()} → ${new Date(endAt).toISOString()}`);
  await downloadDeltaIndiaOptionsToDirectory({
    startAt: fetchFrom,
    endAt,
    underlyings: [underlying],
    indexSymbols: { [underlying]: INDEX[underlying] ?? `.DE${underlying}USD` },
    includeMarkPrice: true,
    strikeBandPct: 0.2,
    chainSteps: 6,
    maxSymbols: 0,
    concurrency: 8,
    outDir: tmpDir,
    onProgress: (message) => console.log(`[${underlying}] ${message}`),
  });
  const incoming = await readManifest(tmpDir);
  const merged = existing
    ? await mergeManifests(cacheDir, tmpDir, existing, incoming, startAt, endAt)
    : await trimDataset(tmpDir, incoming, startAt, endAt);
  await rm(cacheDir, { recursive: true, force: true });
  await mkdir(cacheDir, { recursive: true });
  await writeDatasetManifest(cacheDir, merged.manifest);
  for (const kind of ["underlying", "option", "mark"] as const) {
    for (const [symbol, series] of merged.series[kind]) {
      await writeParquetSeries(join(cacheDir, "candles", kind, parquetFileName(symbol)), series);
    }
  }
  await rm(tmpDir, { recursive: true, force: true });
  await uploadUnderlying(underlying, cacheDir, merged.manifest);
  console.log(`[${underlying}] uploaded ${merged.manifest.optionSymbols.length} option series`);
}

async function mergeManifests(
  cacheDir: string,
  incomingDir: string,
  existing: DatasetManifest,
  incoming: DatasetManifest,
  startAt: number,
  endAt: number,
) {
  const instruments = mergeInstruments(existing.instruments, incoming.instruments, startAt);
  const series = {
    underlying: await mergeKind(cacheDir, incomingDir, "underlying", unique([...existing.underlyingSymbols, ...incoming.underlyingSymbols]), startAt, endAt),
    option: await mergeKind(cacheDir, incomingDir, "option", unique([...existing.optionSymbols, ...incoming.optionSymbols]), startAt, endAt),
    mark: await mergeKind(cacheDir, incomingDir, "mark", unique([...existing.markSymbols, ...incoming.markSymbols]), startAt, endAt),
  };
  const manifest: DatasetManifest = {
    ...incoming,
    generatedAt: new Date().toISOString(),
    range: { startAt, endAt },
    instruments,
    underlyingSymbols: [...series.underlying.keys()].sort(),
    optionSymbols: [...series.option.keys()].sort(),
    markSymbols: [...series.mark.keys()].sort(),
    underlyingCandleCount: countBars(series.underlying),
    optionCandleCount: countBars(series.option),
    markCandleCount: countBars(series.mark),
  };
  return { manifest, series };
}

async function trimDataset(dir: string, manifest: DatasetManifest, startAt: number, endAt: number) {
  const series = {
    underlying: await mergeKind(dir, dir, "underlying", manifest.underlyingSymbols, startAt, endAt),
    option: await mergeKind(dir, dir, "option", manifest.optionSymbols, startAt, endAt),
    mark: await mergeKind(dir, dir, "mark", manifest.markSymbols, startAt, endAt),
  };
  return {
    manifest: {
      ...manifest,
      range: { startAt, endAt },
      instruments: manifest.instruments.filter((item) => item.expiryAt >= startAt),
      underlyingCandleCount: countBars(series.underlying),
      optionCandleCount: countBars(series.option),
      markCandleCount: countBars(series.mark),
    },
    series,
  };
}

async function mergeKind(
  leftDir: string,
  rightDir: string,
  kind: "underlying" | "option" | "mark",
  symbols: string[],
  startAt: number,
  endAt: number,
): Promise<Map<string, PackedCandleSeries>> {
  const out = new Map<string, PackedCandleSeries>();
  for (const symbol of symbols) {
    const left = await readSeriesIfPresent(join(leftDir, "candles", kind, parquetFileName(symbol)));
    const right = leftDir === rightDir ? undefined : await readSeriesIfPresent(join(rightDir, "candles", kind, parquetFileName(symbol)));
    const merged = right ? mergePackedSeries(left, right) : left;
    if (!merged) continue;
    const trimmed = trimPackedSeries(merged, startAt, endAt);
    if (trimmed.t.length) out.set(symbol, trimmed);
  }
  return out;
}

async function readSeriesIfPresent(path: string): Promise<PackedCandleSeries | undefined> {
  try {
    await stat(path);
    return await readParquetSeries(path);
  } catch {
    return undefined;
  }
}

function mergeInstruments(left: OptionInstrument[], right: OptionInstrument[], startAt: number): OptionInstrument[] {
  const bySymbol = new Map<string, OptionInstrument>();
  for (const item of [...left, ...right]) {
    if (item.expiryAt >= startAt) bySymbol.set(item.symbol, item);
  }
  return [...bySymbol.values()].sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike);
}

function lastCachedTimestamp(manifest: DatasetManifest): number | undefined {
  return manifest.range?.endAt;
}

async function uploadUnderlying(underlying: string, cacheDir: string, manifest: DatasetManifest): Promise<void> {
  const prefix = optionsPrefix(underlying);
  await r2PutBytes(`${prefix}/manifest.json`, JSON.stringify(manifest), "application/json");
  const keep = new Set<string>([`${prefix}/manifest.json`]);
  for (const kind of ["underlying", "option", "mark"] as const) {
    const folder = join(cacheDir, "candles", kind);
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".parquet")) continue;
      const key = `${prefix}/${kind}/${name}`;
      await r2PutFile(key, join(folder, name));
      keep.add(key);
    }
  }
  for (const object of await r2List(`${prefix}/`)) {
    if (!keep.has(object.key)) await r2Delete(object.key);
  }
}

async function pullUnderlying(underlying: string, cacheDir: string): Promise<boolean> {
  const prefix = optionsPrefix(underlying);
  const objects = await r2List(`${prefix}/`);
  if (!objects.length) return false;
  await mkdir(cacheDir, { recursive: true });
  for (const object of objects) {
    const relative = object.key.slice(prefix.length + 1);
    const dest = relative === "manifest.json"
      ? join(cacheDir, "manifest.json")
      : join(cacheDir, "candles", relative);
    await r2GetToFile(object.key, dest);
  }
  return true;
}

async function measure(underlyings: string[]): Promise<void> {
  let total = 0;
  let files = 0;
  for (const underlying of underlyings) {
    const objects = await r2List(`${optionsPrefix(underlying)}/`);
    const bytes = objects.reduce((sum, item) => sum + item.size, 0);
    total += bytes;
    files += objects.length;
    console.log(`${underlying}: ${objects.length} objects, ${formatBytes(bytes)}`);
  }
  console.log(`Total: ${files} objects, ${formatBytes(total)}`);
}

function countBars(series: Map<string, PackedCandleSeries>): number {
  let total = 0;
  for (const item of series.values()) total += item.t.length;
  return total;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function loadEnvFiles(): void {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  for (const file of [resolve(".env"), resolve("../traddzybackend/.env"), resolve("../gridBot/.env")]) {
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
        if (!match || process.env[match[1]!]) continue;
        process.env[match[1]!] = match[2]!.trim().replace(/^['"]|['"]$/g, "");
      }
    } catch {
      // missing env file is fine
    }
  }
}

function parseArgs(values: string[]): Record<string, string | boolean> & { _: string[] } {
  const result = { _: [] as string[] } as Record<string, string | boolean> & { _: string[] };
  for (let index = 0; index < values.length; index += 1) {
    const item = values[index]!;
    if (!item.startsWith("--")) {
      result._.push(item);
      continue;
    }
    const [rawKey, inlineValue] = item.slice(2).split("=", 2);
    if (inlineValue !== undefined) result[camelCase(rawKey!)] = inlineValue;
    else if (values[index + 1] && !values[index + 1]!.startsWith("--")) result[camelCase(rawKey!)] = values[++index]!;
    else result[camelCase(rawKey!)] = true;
  }
  return result;
}

function camelCase(value: string): string {
  return value.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function numberArg(args: Record<string, string | boolean>, key: string, fallback: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${key} must be numeric`);
  return parsed;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
