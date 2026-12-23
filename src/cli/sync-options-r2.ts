import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { downloadDeltaIndiaOptionsToDirectory } from "../exchange/delta-data";
import { readManifest } from "../data/dataset-store";
import { optionsPrefix, r2List, r2PutFile } from "../data/r2";
import { pullUnderlyingCache } from "../data/r2-dataset";

const INDEX: Record<string, string> = { BTC: ".DEXBTUSD", ETH: ".DEETHUSD", SOL: ".DESOLUSD" };
const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  loadEnvFiles();
  const args = parseArgs(process.argv.slice(2));
  const command = String(args._[0] ?? "sync");
  const underlyings = String(args.underlyings ?? "BTC").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
  const cacheRoot = resolve(String(args.cache ?? process.env.DATA_DIR ?? "data/r2-cache"));
  if (command === "measure") {
    await measure(underlyings);
    return;
  }
  if (command === "pull") {
    for (const underlying of underlyings) await pullUnderlyingCache(underlying, join(cacheRoot, underlying));
    return;
  }
  if (command !== "sync" && command !== "backfill") throw new Error("Usage: sync-options-r2 [backfill|sync|pull|measure]");
  const endAt = Date.now();
  // Default: everything Delta India has. Options there began in mid-2024.
  const startAt = args.days === undefined
    ? Date.parse(`${String(args.from ?? "2024-06-01")}T00:00:00+05:30`)
    : endAt - numberArg(args, "days", 180) * DAY_MS;
  if (!Number.isFinite(startAt)) throw new Error("--from must be a date like 2024-06-01");
  for (const underlying of underlyings) {
    await syncUnderlying({
      underlying,
      startAt,
      endAt,
      cacheDir: join(cacheRoot, underlying),
    });
  }
  await measure(underlyings);
}

async function syncUnderlying(options: {
  underlying: string;
  startAt: number;
  endAt: number;
  cacheDir: string;
}): Promise<void> {
  const { underlying, startAt, endAt, cacheDir } = options;
  if (await promoteUnfinishedDownload(cacheDir)) console.log(`[${underlying}] resuming an unfinished download`);
  await mkdir(cacheDir, { recursive: true });
  let manifest = await readManifest(cacheDir).catch(() => undefined);
  // The disk is the working copy. R2 is only read when the disk is empty (new server).
  if (!manifest && await pullUnderlyingCache(underlying, cacheDir)) manifest = await readManifest(cacheDir);
  // Spot-based history cannot be extended with futures candles, so it is rebuilt.
  if (manifest && manifest.underlyingPrice !== "futures") await rm(cacheDir, { recursive: true, force: true });
  await rm(`${cacheDir}.incoming`, { recursive: true, force: true });
  await mkdir(cacheDir, { recursive: true });
  console.log(`[${underlying}] updating ${new Date(startAt).toISOString()} → ${new Date(endAt).toISOString()}`);
  const result = await downloadDeltaIndiaOptionsToDirectory({
    startAt,
    endAt,
    underlyings: [underlying],
    indexSymbols: INDEX[underlying] ? { [underlying]: INDEX[underlying] } : {},
    includeMarkPrice: true,
    strikeBandPct: 0.2,
    chainSteps: 6,
    maxSymbols: 0,
    concurrency: 16,
    outDir: cacheDir,
    onProgress: (message) => console.log(`[${underlying}] ${message}`),
  });
  const uploaded = await uploadChanged(underlying, cacheDir, new Set(result.changedFiles));
  console.log(`[${underlying}] uploaded ${uploaded} changed file(s) to R2`);
}

export async function promoteUnfinishedDownload(cacheDir: string): Promise<boolean> {
  const tmpDir = `${cacheDir}.incoming`;
  if (await readManifest(cacheDir).catch(() => undefined)) return false;
  if (await hasOptionParquet(cacheDir)) return false;
  if (!(await hasOptionParquet(tmpDir))) return false;
  await rm(cacheDir, { recursive: true, force: true });
  await rename(tmpDir, cacheDir);
  return true;
}

async function hasOptionParquet(dir: string): Promise<boolean> {
  const names = await readdir(join(dir, "candles", "option")).catch(() => [] as string[]);
  return names.some((name) => name.endsWith(".parquet"));
}

/** Uploads files written by this run, plus any that R2 is missing after an interrupted run. */
async function uploadChanged(underlying: string, cacheDir: string, changed: Set<string>): Promise<number> {
  const prefix = optionsPrefix(underlying);
  const remote = new Map((await r2List(`${prefix}/`)).map((object) => [object.key, object.size]));
  const pending: Array<{ key: string; path: string }> = [];
  for (const kind of ["underlying", "option", "mark"] as const) {
    const folder = join(cacheDir, "candles", kind);
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      if (!name.endsWith(".parquet")) continue;
      const key = `${prefix}/${kind}/${name}`;
      const path = join(folder, name);
      if (changed.has(`candles/${kind}/${name}`) || remote.get(key) !== (await stat(path)).size) pending.push({ key, path });
    }
  }
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < pending.length) {
      const file = pending[next++]!;
      await r2PutFile(file.key, file.path);
    }
  }));
  // Uploaded after the candles it lists, so readers never see a manifest ahead of its files.
  await r2PutFile(`${prefix}/manifest.json`, join(cacheDir, "manifest.json"), "application/json");
  return pending.length;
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

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
