import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { downloadDeltaIndiaOptions } from "../exchange/delta-data";
import { zonedDateTimeToEpoch } from "../utils/time";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const days = numberArg(args, "days", 90);
  const startAt = args.from ? zonedDateTimeToEpoch(String(args.from), "00:00", "Asia/Kolkata") : now - days * 86_400_000;
  const endAt = args.to ? zonedDateTimeToEpoch(addDays(String(args.to), 1), "00:00", "Asia/Kolkata") - 60_000 : now;
  const underlyings = String(args.underlyings ?? "BTC,ETH").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean);
  const indexSymbols = parsePairs(String(args.indexSymbols ?? "BTC:.DEXBTUSD,ETH:.DEETHUSD,SOL:.DESOLUSD"));
  const includeMarkPrice = !Boolean(args.noMark);
  const out = resolve(String(args.out ?? "data/delta-options-90d/dataset.json"));

  if (!(days > 0) || !Number.isFinite(days)) throw new Error("--days must be a positive number");
  console.log(`Downloading Delta India 1m options dataset: ${new Date(startAt).toISOString()} → ${new Date(endAt).toISOString()}`);
  const chainSteps = numberArg(args, "chainSteps", 6);
  const maxSymbols = numberArg(args, "maxSymbols", 0);
  console.log(`Underlyings: ${underlyings.join(", ")}`);
  console.log(`Chain: every expiry, ATM ±${chainSteps} listed strikes around that expiry's spot range${maxSymbols > 0 ? `; maxSymbols=${maxSymbols}` : " (no symbol cap)"}`);
  console.log(`Mark-price candles: ${includeMarkPrice ? "enabled" : "disabled (--no-mark)"}`);
  console.log("This is a public-data download; no API key is required.");

  const dataset = await downloadDeltaIndiaOptions({
    startAt,
    endAt,
    underlyings,
    indexSymbols,
    includeMarkPrice,
    strikeBandPct: numberArg(args, "strikeBand", 0.20),
    chainSteps,
    maxSymbols,
    concurrency: numberArg(args, "concurrency", 12),
    onProgress: (message) => console.log(`[delta-data] ${message}`),
  });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(dataset), "utf8");
  const candles = Object.values(dataset.optionCandles).reduce((sum, items) => sum + items.length, 0);
  const underlyingCandles = Object.values(dataset.underlyingCandles).reduce((sum, items) => sum + items.length, 0);
  console.log("\nDownload complete");
  console.log(`Dataset: ${out}`);
  console.log(`Option symbols: ${dataset.instruments.length}`);
  console.log(`Option candles: ${candles.toLocaleString()}`);
  console.log(`Underlying index candles: ${underlyingCandles.toLocaleString()}`);
  console.log(`Mark candles: ${Object.values(dataset.markCandles ?? {}).reduce((sum, items) => sum + items.length, 0).toLocaleString()}`);
  for (const note of dataset.dataQuality?.notes ?? []) console.log(`NOTE: ${note}`);
  console.log("\nNext: npm run data:validate -- --file " + out);
}

function parseArgs(values: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let index = 0; index < values.length; index += 1) {
    const item = values[index]!;
    if (!item.startsWith("--")) throw new Error(`Unexpected argument: ${item}`);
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

function parsePairs(value: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of value.split(",")) {
    const [key, symbol] = pair.split(":", 2);
    if (key && symbol) result[key.trim().toUpperCase()] = symbol.trim();
  }
  return result;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year!, month! - 1, day! + days));
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
