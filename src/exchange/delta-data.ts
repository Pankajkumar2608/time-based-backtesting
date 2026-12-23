import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Candle, MarketDataset, OptionInstrument } from "../domain/types";
import { readManifest, writeDatasetManifest, writePackedSeries, type DatasetManifest } from "../data/dataset-store";
import { packCandleObjects, packedLength, packedMissingMinutes, unpackAll, type PackedCandleSeries } from "../data/packed-candles";
import { parquetFileName, readParquetSeries } from "../data/parquet-candles";
import { lastTimestamp, mergePackedSeries } from "../data/series-merge";
import { settlementSeries } from "../data/series-names";
import { parseDeltaOptionSymbol } from "../utils/time";

const DEFAULT_BASE_URL = "https://api.india.delta.exchange";
const IST = "Asia/Kolkata";
const MINUTE_MS = 60_000;
const MAX_CANDLES_PER_REQUEST = 2_000;

type JsonObject = Record<string, unknown>;

export interface DeltaDownloadOptions {
  startAt: number;
  endAt: number;
  underlyings: string[];
  /** Index series, used only for expiry settlement. */
  indexSymbols: Record<string, string>;
  /** Futures series that drives strikes, conditions, fees and margin. */
  futuresSymbols?: Record<string, string>;
  baseUrl?: string;
  /** Injectable transport for deterministic adapter tests; omit in normal use. */
  fetcher?: typeof fetch;
  includeMarkPrice?: boolean;
  strikeBandPct?: number;
  /** Optional smoke-test budget. 0 / omitted keeps the full backtest chain. */
  maxSymbols?: number;
  /** Listed strikes to keep on each side of an expiry's observed spot range. */
  chainSteps?: number;
  concurrency?: number;
  onProgress?: (message: string) => void;
  /** When set, each candle series is written to disk and dropped from RAM. */
  outDir?: string;
}

export interface DeltaDirectoryDownload {
  outDir: string;
  instruments: OptionInstrument[];
  optionCandleCount: number;
  markCandleCount: number;
  underlyingCandleCount: number;
  notes: string[];
  /** Files written by this run, relative to outDir (manifest excluded). */
  changedFiles: string[];
}

export const DEFAULT_CHAIN_STEPS = 6;
const WEEK_MS = 7 * 86_400_000;

interface DeltaEnvelope<T> {
  success?: boolean;
  result?: T;
  meta?: { after?: string | null };
  error?: unknown;
}

interface ProductRecord extends JsonObject {
  id?: number;
  symbol?: string;
  contract_type?: string;
  contract_value?: string | number;
  tick_size?: string | number;
  state?: string;
  created_at?: string;
  launch_time?: string;
  settlement_time?: string | number | null;
  settlement_price?: string | number | null;
  initial_margin?: string | number | null;
  maintenance_margin?: string | number | null;
  initial_margin_scaling_factor?: string | number | null;
  maintenance_margin_scaling_factor?: string | number | null;
  maker_commission_rate?: string | number | null;
  taker_commission_rate?: string | number | null;
  quoting_asset?: { symbol?: string };
  settling_asset?: { symbol?: string };
  product_specs?: JsonObject;
}

const DEFAULT_CONCURRENCY = 24;
const MAX_CONCURRENCY = 24;

/** Public, unauthenticated Delta Exchange India market-data adapter. */
export class DeltaIndiaDataClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly maxConcurrent: number;
  private inFlight = 0;
  private pausedUntil = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(baseUrl = DEFAULT_BASE_URL, fetcher: typeof fetch = fetch, maxConcurrent = DEFAULT_CONCURRENCY) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.fetcher = fetcher;
    this.maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(maxConcurrent)));
  }

  async getOptionProducts(
    underlyings: string[],
    options?: { startAt?: number; onProgress?: (message: string) => void },
  ): Promise<ProductRecord[]> {
    const targetUnderlyings = [...new Set(underlyings.map((item) => item.toUpperCase()))];
    const products: ProductRecord[] = [];
    let after: string | undefined;
    const seenCursors = new Set<string>();
    let page = 0;
    let stalePages = 0;
    const launchCutoff = options?.startAt !== undefined ? options.startAt - 90 * 86_400_000 : undefined;

    for (;;) {
      const params = new URLSearchParams({
        contract_types: "call_options,put_options",
        states: "upcoming,live,expired,settled",
        page_size: "1000",
      });
      if (targetUnderlyings.length > 0) {
        params.set("underlying_asset_symbols", targetUnderlyings.join(","));
      }
      if (after) params.set("after", after);
      const response = await this.get<DeltaEnvelope<ProductRecord[]>>(`/v2/products?${params.toString()}`);
      if (!Array.isArray(response.result)) {
        throw new Error("Delta /v2/products returned no result array");
      }
      if (response.result.length === 0) break;

      page += 1;
      let pageMaxSettlement = Number.NEGATIVE_INFINITY;
      let pageMaxLaunch = Number.NEGATIVE_INFINITY;

      for (const product of response.result) {
        const parsed = typeof product.symbol === "string" ? parseDeltaOptionSymbol(product.symbol) : null;
        if (parsed && targetUnderlyings.includes(parsed.underlying)) products.push(product);

        const settlementAt = parseTimestamp(product.settlement_time) ?? parsed?.expiryAt;
        if (settlementAt !== undefined && settlementAt > pageMaxSettlement) pageMaxSettlement = settlementAt;
        const launchAt = parseTimestamp(product.launch_time ?? product.created_at);
        if (launchAt !== undefined && launchAt > pageMaxLaunch) pageMaxLaunch = launchAt;
      }

      options?.onProgress?.(
        `Fetching Delta India option product catalogue for ${targetUnderlyings.join(", ")} (page ${page}, ${products.length} matched)…`,
      );

      if (
        options?.startAt !== undefined &&
        launchCutoff !== undefined &&
        Number.isFinite(pageMaxSettlement) &&
        Number.isFinite(pageMaxLaunch) &&
        pageMaxSettlement < options.startAt &&
        pageMaxLaunch < launchCutoff
      ) {
        stalePages += 1;
        if (stalePages >= 3) break;
      } else {
        stalePages = 0;
      }

      const next = response.meta?.after;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      after = next;
    }
    return products;
  }

  /** The index a futures contract settles against, as listed by Delta. */
  async getIndexSymbol(futuresSymbol: string): Promise<string | undefined> {
    const response = await this.get<DeltaEnvelope<{ spot_index?: { symbol?: string } }>>(`/v2/products/${encodeURIComponent(futuresSymbol)}`);
    return response.result?.spot_index?.symbol;
  }

  async getCandles(symbol: string, startAt: number, endAt: number): Promise<Candle[]> {
    return unpackAll(await this.getPackedCandles(symbol, startAt, endAt));
  }

  async getPackedCandles(symbol: string, startAt: number, endAt: number): Promise<PackedCandleSeries> {
    if (endAt < startAt) return packCandleObjects([]);
    const firstMinute = Math.floor(startAt / MINUTE_MS) * MINUTE_MS;
    const lastMinute = Math.floor(endAt / MINUTE_MS) * MINUTE_MS;
    const windows: Array<{ start: number; end: number }> = [];
    for (let cursor = firstMinute; cursor <= lastMinute; ) {
      // API response is capped at 2,000 points; using 1,999 intervals avoids inclusive-boundary overlap.
      const chunkEnd = Math.min(lastMinute, cursor + (MAX_CANDLES_PER_REQUEST - 1) * MINUTE_MS);
      windows.push({ start: cursor, end: chunkEnd });
      cursor = chunkEnd + MINUTE_MS;
    }

    const candles = new Map<number, Candle>();
    await Promise.all(windows.map(async (window) => {
      const params = new URLSearchParams({
        resolution: "1m",
        symbol,
        start: String(Math.floor(window.start / 1_000)),
        end: String(Math.floor(window.end / 1_000)),
      });
      const response = await this.get<DeltaEnvelope<JsonObject[]>>(`/v2/history/candles?${params.toString()}`);
      if (!Array.isArray(response.result)) {
        throw new Error(`Delta candle response for ${symbol} did not contain a result array`);
      }
      for (const raw of response.result) {
        const candle = normalizeDeltaCandle(raw);
        if (candle.timestamp >= firstMinute && candle.timestamp <= lastMinute) {
          candles.set(candle.timestamp, candle);
        }
      }
    }));
    return packCandleObjects([...candles.values()]);
  }

  private async get<T>(pathAndQuery: string): Promise<T> {
    const url = `${this.baseUrl}${pathAndQuery}`;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await this.waitIfPaused();
      let outcome: { ok: true; json: T } | { ok: false; status: number; retryAfterMs?: number; error: Error };
      try {
        outcome = await this.withSlot(async () => {
          const response = await this.fetcher(url, {
            method: "GET",
            headers: { Accept: "application/json", "User-Agent": "tradzy-options-backtester/0.1" },
            signal: AbortSignal.timeout(30_000),
          });
          if (response.ok) {
            const json = await response.json() as T & { success?: boolean; error?: unknown };
            if (json && typeof json === "object" && "success" in json && json.success === false) {
              throw new Error(`Delta API returned success=false for ${pathAndQuery}: ${JSON.stringify(json.error)}`);
            }
            return { ok: true as const, json: json as T };
          }
          const body = await response.text().catch(() => "");
          return {
            ok: false as const,
            status: response.status,
            retryAfterMs: retryWaitMs(response, body),
            error: new Error(`Delta API ${response.status} ${response.statusText} for ${pathAndQuery}: ${body.slice(0, 500)}`),
          };
        });
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 39) break;
        await delay(Math.min(15_000, 500 * 2 ** Math.min(attempt, 5)));
        continue;
      }

      if (outcome.ok) return outcome.json;
      lastError = outcome.error;
      if (outcome.status !== 429 && outcome.status < 500) break;
      const waitMs = outcome.retryAfterMs ?? Math.min(20_000, 750 * 2 ** Math.min(attempt, 5));
      if (outcome.status === 429) this.pausedUntil = Math.max(this.pausedUntil, Date.now() + waitMs);
      if (attempt < 39) await delay(waitMs);
    }
    throw lastError ?? new Error(`Delta API request failed: ${pathAndQuery}`);
  }

  private async waitIfPaused(): Promise<void> {
    const waitMs = this.pausedUntil - Date.now();
    if (waitMs > 0) await delay(waitMs);
  }

  private async withSlot<T>(work: () => Promise<T>): Promise<T> {
    await this.waitIfPaused();
    while (this.inFlight >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waitQueue.push(resolve));
    }
    this.inFlight += 1;
    try {
      return await work();
    } finally {
      this.inFlight -= 1;
      this.waitQueue.shift()?.();
    }
  }
}

export async function downloadDeltaIndiaOptions(options: DeltaDownloadOptions): Promise<MarketDataset> {
  validateDownloadOptions(options);
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const client = new DeltaIndiaDataClient(options.baseUrl, options.fetcher, concurrency);
  const underlyings = [...new Set(options.underlyings.map((item) => item.toUpperCase()))];
  const indexSymbols = { ...defaultIndexSymbols(), ...options.indexSymbols };
  const futuresSymbols = { ...defaultFuturesSymbols(), ...options.futuresSymbols };
  const progress = options.onProgress ?? (() => undefined);

  progress(`Fetching Delta India option product catalogue for ${underlyings.join(", ")}…`);
  const rawProducts = await client.getOptionProducts(underlyings, {
    startAt: options.startAt,
    onProgress: progress,
  });
  const products = rawProducts
    .map((raw) => ({ raw, parsed: typeof raw.symbol === "string" ? parseDeltaOptionSymbol(raw.symbol) : null }))
    .filter((item): item is { raw: ProductRecord; parsed: NonNullable<ReturnType<typeof parseDeltaOptionSymbol>> } => item.parsed !== null)
    .filter(({ raw, parsed }) => {
      const createdAt = parseTimestamp(raw.launch_time ?? raw.created_at);
      return parsed.expiryAt >= options.startAt && (createdAt === undefined || createdAt <= options.endAt);
    });

  progress(`Found ${products.length} option products. Downloading futures and settlement index candles…`);
  const underlyingCandles: Record<string, Candle[]> = {};
  await Promise.all(underlyings.map(async (underlying) => {
    const futuresSymbol = futuresSymbols[underlying];
    if (!futuresSymbol) throw new Error(`No Delta futures symbol known for ${underlying}`);
    const indexSymbol = indexSymbols[underlying] ?? await client.getIndexSymbol(futuresSymbol);
    if (!indexSymbol) throw new Error(`No Delta index symbol known for ${underlying}; pass --index-symbols ${underlying}:.DE...`);
    const [futures, index] = await Promise.all([
      client.getCandles(futuresSymbol, options.startAt, options.endAt),
      client.getCandles(indexSymbol, options.startAt, options.endAt),
    ]);
    if (futures.length === 0) throw new Error(`Delta returned no futures candles for ${underlying} (${futuresSymbol})`);
    if (index.length === 0) throw new Error(`Delta returned no index candles for ${underlying} (${indexSymbol})`);
    underlyingCandles[underlying] = futures;
    underlyingCandles[settlementSeries(underlying)] = index;
  }));

  const spotRanges = new Map<string, { low: number; high: number }>();
  for (const [underlying, candles] of Object.entries(underlyingCandles)) {
    spotRanges.set(underlying, candles.reduce((range, candle) => ({
      low: Math.min(range.low, candle.low),
      high: Math.max(range.high, candle.high),
    }), { low: Number.POSITIVE_INFINITY, high: Number.NEGATIVE_INFINITY }));
  }

  const instruments = products
    .filter(({ parsed }) => withinStrikeBand(parsed.underlying, parsed.strike, spotRanges, options.strikeBandPct ?? 0.2))
    .map(({ raw, parsed }) => toInstrument(raw, parsed))
    .sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike || a.right.localeCompare(b.right));
  const maxSymbols = options.maxSymbols ?? 0;
  const chainSteps = options.chainSteps ?? DEFAULT_CHAIN_STEPS;
  const selected = selectSpreadInstruments(instruments, maxSymbols, underlyingCandles, chainSteps);
  if (!selected.length) throw new Error("No option products remain after the underlying, date and strike filters");
  const selectedExpiries = new Set(selected.map((instrument) => instrument.expiryAt)).size;
  const listedExpiries = new Set(instruments.map((instrument) => instrument.expiryAt)).size;
  progress(
    `Backtest chain: ${selected.length} contracts across ${selectedExpiries} expiries (ATM ±${chainSteps} listed strikes around each expiry's spot range). Downloading at ${concurrency} concurrent requests…`,
  );
  const optionCandles: Record<string, Candle[]> = {};
  const markCandles: Record<string, Candle[]> = {};
  let completed = 0;
  await Promise.all(selected.map(async (instrument) => {
    const instrumentStart = Math.max(options.startAt, instrument.launchTime ?? options.startAt);
    const instrumentEnd = Math.min(options.endAt, instrument.expiryAt);
    const [traded, marks] = await Promise.all([
      client.getCandles(instrument.symbol, instrumentStart, instrumentEnd),
      options.includeMarkPrice
        ? client.getCandles(`MARK:${instrument.symbol}`, instrumentStart, instrumentEnd)
        : Promise.resolve([] as Candle[]),
    ]);
    if (traded.length) optionCandles[instrument.symbol] = traded;
    if (marks.length) markCandles[instrument.symbol] = marks;
    completed += 1;
    if (completed === 1 || completed % 25 === 0 || completed === selected.length) {
      progress(`Downloaded ${completed}/${selected.length} option contracts…`);
    }
  }));

  const noDataSymbols = selected.filter((instrument) => !optionCandles[instrument.symbol]?.length).map((instrument) => instrument.symbol);
  const missingMinuteCount: Record<string, number> = {};
  for (const [symbol, candles] of Object.entries({ ...underlyingCandles, ...optionCandles })) {
    let missing = 0;
    for (let index = 1; index < candles.length; index += 1) {
      const gap = Math.round((candles[index]!.timestamp - candles[index - 1]!.timestamp) / MINUTE_MS) - 1;
      if (gap > 0) missing += gap;
    }
    if (missing > 0) missingMinuteCount[symbol] = missing;
  }

  return {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: IST,
    generatedAt: new Date().toISOString(),
    range: { startAt: options.startAt, endAt: options.endAt },
    instruments: selected,
    optionCandles,
    ...(options.includeMarkPrice ? { markCandles } : {}),
    underlyingCandles,
    underlyingPrice: "futures",
    dataQuality: {
      missingMinuteCount,
      notes: qualityNotes({
        rawCount: rawProducts.length,
        matchedCount: products.length,
        selectedCount: selected.length,
        listedCount: instruments.length,
        selectedExpiries,
        listedExpiries,
        chainSteps,
        maxSymbols,
        noDataSymbols,
      }),
    },
  };
}

export async function downloadDeltaIndiaOptionsToDirectory(
  options: DeltaDownloadOptions & { outDir: string },
): Promise<DeltaDirectoryDownload> {
  validateDownloadOptions(options);
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const client = new DeltaIndiaDataClient(options.baseUrl, options.fetcher, concurrency);
  const underlyings = [...new Set(options.underlyings.map((item) => item.toUpperCase()))];
  const indexSymbols = { ...defaultIndexSymbols(), ...options.indexSymbols };
  const futuresSymbols = { ...defaultFuturesSymbols(), ...options.futuresSymbols };
  const progress = options.onProgress ?? (() => undefined);
  const outDir = options.outDir;
  const saved = await readManifest(outDir).catch(() => undefined);
  const previous = saved?.underlyingPrice === "futures" ? saved : undefined;
  // Everything that expired before this point is already on disk and is never fetched again.
  const coveredUntil = previous && (previous.requestedStartAt ?? previous.range.startAt) <= options.startAt
    ? previous.range.endAt
    : undefined;
  const productsFrom = coveredUntil === undefined ? options.startAt : Math.max(options.startAt, coveredUntil - 60 * MINUTE_MS);
  const changedFiles: string[] = [];
  const save = async (kind: "underlying" | "option" | "mark", symbol: string, series: PackedCandleSeries) => {
    await writePackedSeries(outDir, kind, symbol, series);
    changedFiles.push(`candles/${kind}/${parquetFileName(symbol)}`);
  };

  progress(`Fetching Delta India option product catalogue for ${underlyings.join(", ")}…`);
  const rawProducts = await client.getOptionProducts(underlyings, {
    startAt: productsFrom,
    onProgress: progress,
  });
  const products = rawProducts
    .map((raw) => ({ raw, parsed: typeof raw.symbol === "string" ? parseDeltaOptionSymbol(raw.symbol) : null }))
    .filter((item): item is { raw: ProductRecord; parsed: NonNullable<ReturnType<typeof parseDeltaOptionSymbol>> } => item.parsed !== null)
    .filter(({ raw, parsed }) => {
      const createdAt = parseTimestamp(raw.launch_time ?? raw.created_at);
      return parsed.expiryAt >= productsFrom && (createdAt === undefined || createdAt <= options.endAt);
    });

  progress(`Found ${products.length} option products. Downloading futures and settlement index candles…`);
  const packedUnderlying: Record<string, PackedCandleSeries> = {};
  const underlyingCandles: Record<string, Candle[]> = {};
  let underlyingCandleCount = 0;
  await Promise.all(underlyings.map(async (underlying) => {
    const futuresSymbol = futuresSymbols[underlying];
    if (!futuresSymbol) throw new Error(`No Delta futures symbol known for ${underlying}`);
    const indexSymbol = indexSymbols[underlying] ?? await client.getIndexSymbol(futuresSymbol);
    if (!indexSymbol) throw new Error(`No Delta index symbol known for ${underlying}; pass --index-symbols ${underlying}:.DE...`);
    // Without the index file, a saved futures file may be old spot data.
    const hasSettlement = existsSync(join(outDir, "candles", "underlying", parquetFileName(settlementSeries(underlying))));
    for (const [name, deltaSymbol] of [[underlying, futuresSymbol], [settlementSeries(underlying), indexSymbol]] as const) {
      const cached = hasSettlement ? await readExistingSeries(outDir, "underlying", name) : undefined;
      let packed = cached;
      if (!cached || !packedLength(cached)) {
        packed = await client.getPackedCandles(deltaSymbol, options.startAt, options.endAt);
      } else {
        if (coveredUntil === undefined && cached.t[0]! > options.startAt) {
          const older = await client.getPackedCandles(deltaSymbol, options.startAt, cached.t[0]! - MINUTE_MS);
          packed = mergePackedSeries(older, cached);
        }
        const from = Math.max(options.startAt, lastTimestamp(cached)! - 120 * MINUTE_MS);
        packed = mergePackedSeries(packed, await client.getPackedCandles(deltaSymbol, from, options.endAt));
      }
      if (!packed || !packedLength(packed)) {
        throw new Error(`Delta returned no candles for ${underlying} (${deltaSymbol})`);
      }
      packedUnderlying[name] = packed;
      underlyingCandles[name] = unpackAll(packed);
      underlyingCandleCount += packedLength(packed);
      await save("underlying", name, packed);
    }
  }));

  const spotRanges = new Map<string, { low: number; high: number }>();
  for (const [underlying, candles] of Object.entries(underlyingCandles)) {
    spotRanges.set(underlying, candles.reduce((range, candle) => ({
      low: Math.min(range.low, candle.low),
      high: Math.max(range.high, candle.high),
    }), { low: Number.POSITIVE_INFINITY, high: Number.NEGATIVE_INFINITY }));
  }

  const instruments = products
    .filter(({ parsed }) => withinStrikeBand(parsed.underlying, parsed.strike, spotRanges, options.strikeBandPct ?? 0.2))
    .map(({ raw, parsed }) => toInstrument(raw, parsed))
    .sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike || a.right.localeCompare(b.right));
  const maxSymbols = options.maxSymbols ?? 0;
  const chainSteps = options.chainSteps ?? DEFAULT_CHAIN_STEPS;
  const selected = selectSpreadInstruments(instruments, maxSymbols, underlyingCandles, chainSteps);
  if (!selected.length && !previous) throw new Error("No option products remain after the underlying, date and strike filters");
  const selectedExpiries = new Set(selected.map((instrument) => instrument.expiryAt)).size;
  const listedExpiries = new Set(instruments.map((instrument) => instrument.expiryAt)).size;
  progress(
    `Backtest chain: ${selected.length} contracts across ${selectedExpiries} expiries (ATM ±${chainSteps} listed strikes). Checking saved parquet and downloading missing contracts at ${concurrency} concurrent requests…`,
  );

  for (const underlying of underlyings) underlyingCandles[underlying] = [];

  const optionSymbols = new Set(previous?.optionSymbols ?? []);
  const markSymbols = new Set(previous?.markSymbols ?? []);
  const hadOption = new Set(previous?.optionSymbols ?? []);
  const hadMark = new Set(previous?.markSymbols ?? []);
  const noDataSymbols: string[] = [];
  const missingMinuteCount: Record<string, number> = { ...previous?.dataQuality?.missingMinuteCount };
  let optionCandleCount = previous?.optionCandleCount ?? 0;
  let markCandleCount = previous?.markCandleCount ?? 0;
  for (const [symbol, packed] of Object.entries(packedUnderlying)) {
    const missing = packedMissingMinutes(packed);
    if (missing > 0) missingMinuteCount[symbol] = missing;
  }

  let completed = 0;
  await mapPool(selected, concurrency, async (instrument) => {
    const instrumentStart = Math.max(options.startAt, instrument.launchTime ?? options.startAt);
    const instrumentEnd = Math.min(options.endAt, instrument.expiryAt);
    const cachedOption = await readExistingSeries(outDir, "option", instrument.symbol);
    const cachedMark = options.includeMarkPrice ? await readExistingSeries(outDir, "mark", instrument.symbol) : undefined;
    // A contract saved while still live stops short of this run's end and must be fetched again.
    const reachesEnd = (series: PackedCandleSeries | undefined): series is PackedCandleSeries =>
      (lastTimestamp(series) ?? Number.NEGATIVE_INFINITY) >= instrumentEnd - 60 * MINUTE_MS;
    const optionReady = reachesEnd(cachedOption);
    const markReady = !options.includeMarkPrice || reachesEnd(cachedMark);
    const traded = reachesEnd(cachedOption)
      ? cachedOption
      : await client.getPackedCandles(instrument.symbol, instrumentStart, instrumentEnd);
    const marks = !options.includeMarkPrice
      ? packCandleObjects([])
      : reachesEnd(cachedMark)
        ? cachedMark
        : await client.getPackedCandles(`MARK:${instrument.symbol}`, instrumentStart, instrumentEnd);
    if (packedLength(traded)) {
      if (!optionReady) await save("option", instrument.symbol, traded);
      optionSymbols.add(instrument.symbol);
      optionCandleCount += packedLength(traded) - (hadOption.has(instrument.symbol) ? cachedOption?.t.length ?? 0 : 0);
      const missing = packedMissingMinutes(traded);
      if (missing > 0) missingMinuteCount[instrument.symbol] = missing;
    } else {
      noDataSymbols.push(instrument.symbol);
    }
    if (packedLength(marks)) {
      if (!markReady) await save("mark", instrument.symbol, marks);
      markSymbols.add(instrument.symbol);
      markCandleCount += packedLength(marks) - (hadMark.has(instrument.symbol) ? cachedMark?.t.length ?? 0 : 0);
    }
    completed += 1;
    if (completed === 1 || completed % 25 === 0 || completed === selected.length) {
      progress(`Downloaded ${completed}/${selected.length} option contracts (${optionCandleCount.toLocaleString()} bars stored)…`);
    }
  });

  const notes = qualityNotes({
    rawCount: rawProducts.length,
    matchedCount: products.length,
    selectedCount: selected.length,
    listedCount: instruments.length,
    selectedExpiries,
    listedExpiries,
    chainSteps,
    maxSymbols,
    noDataSymbols,
  });
  const bySymbol = new Map((previous?.instruments ?? []).map((item) => [item.symbol, item]));
  for (const item of selected) bySymbol.set(item.symbol, item);
  const allInstruments = [...bySymbol.values()].sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike || a.right.localeCompare(b.right));
  const manifest: DatasetManifest = {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: IST,
    generatedAt: new Date().toISOString(),
    // Starts at the first candle that exists, which can be later than the date asked for.
    range: {
      startAt: Math.min(...Object.values(packedUnderlying).map((series) => series.t[0]!)),
      endAt: options.endAt,
    },
    requestedStartAt: coveredUntil === undefined ? options.startAt : previous!.requestedStartAt ?? previous!.range.startAt,
    instruments: allInstruments,
    optionSymbols: [...optionSymbols].sort(),
    markSymbols: [...markSymbols].sort(),
    underlyingSymbols: Object.keys(packedUnderlying).sort(),
    underlyingPrice: "futures",
    optionCandleCount,
    markCandleCount,
    underlyingCandleCount,
    dataQuality: { missingMinuteCount, notes },
  };
  await writeDatasetManifest(outDir, manifest);
  progress(`Download complete: ${selected.length} contracts fetched or checked, ${optionCandleCount.toLocaleString()} option bars.`);
  return {
    outDir,
    changedFiles,
    instruments: allInstruments,
    optionCandleCount,
    markCandleCount,
    underlyingCandleCount,
    notes,
  };
}

function qualityNotes(input: {
  rawCount: number;
  matchedCount: number;
  selectedCount: number;
  listedCount: number;
  selectedExpiries: number;
  listedExpiries: number;
  chainSteps: number;
  maxSymbols: number;
  noDataSymbols: string[];
}): string[] {
  return [
    `Product catalogue returned ${input.rawCount} option records; ${input.matchedCount} matched requested underlyings and range.`,
    `Selected ${input.selectedCount} option symbols from ${input.listedCount} listed contracts, covering ${input.selectedExpiries} of ${input.listedExpiries} expiries with a near-spot call/put chain (ATM ±${input.chainSteps} listed strikes around each expiry's observed underlying range).`,
    input.maxSymbols > 0
      ? `An optional maxSymbols=${input.maxSymbols} budget was applied after building the chain.`
      : "No symbol cap was applied; every expiry in the window is included.",
    "Far OTM/ITM strikes outside that per-expiry chain are omitted because they are not required for ATM/OTM/straddle/strangle selection.",
    `${input.noDataSymbols.length} selected contracts returned no traded-price candles${input.noDataSymbols.length ? `: ${input.noDataSymbols.slice(0, 30).join(", ")}` : ""}.`,
    "Strikes, conditions, fees and margin use futures candles (BTC: BTCUSD perpetual). Expiry settlement uses the index (.DEXBTUSD).",
    "Missing option minutes are not forward-filled in the source dataset; the engine carries the last known close for MTM only and warns.",
    "Options with no candle at a required entry minute are rejected as a whole multi-leg package.",
  ];
}

function toInstrument(raw: ProductRecord, parsed: NonNullable<ReturnType<typeof parseDeltaOptionSymbol>>): OptionInstrument {
  const multiplier = numeric(raw.contract_value);
  const tickSize = numeric(raw.tick_size);
  if (multiplier === undefined || multiplier <= 0) {
    throw new Error(`Delta product ${raw.symbol} has no valid contract_value; refusing to guess its option multiplier.`);
  }
  if (tickSize === undefined || tickSize <= 0) {
    throw new Error(`Delta product ${raw.symbol} has no valid tick_size; refusing to guess.`);
  }
  const productExpiry = parseTimestamp(raw.settlement_time);
  const expiryAt = productExpiry ?? parsed.expiryAt;
  return {
    id: typeof raw.id === "number" ? raw.id : undefined,
    symbol: String(raw.symbol),
    underlying: parsed.underlying,
    right: parsed.right,
    strike: numeric(raw.strike_price) ?? parsed.strike,
    expiryAt,
    contractMultiplier: multiplier,
    tickSize,
    quoteCurrency: raw.quoting_asset?.symbol ?? "USD",
    settlementCurrency: raw.settling_asset?.symbol,
    settlementPrice: numeric(raw.settlement_price),
    settlementTime: expiryAt,
    launchTime: parseTimestamp(raw.launch_time ?? raw.created_at),
    initialMarginRate: percentToRate(raw.initial_margin),
    maintenanceMarginRate: percentToRate(raw.maintenance_margin),
    makerFeeRate: numeric(raw.maker_commission_rate) ?? 0.0001,
    takerFeeRate: numeric(raw.taker_commission_rate) ?? 0.0001,
    premiumFeeCapRate: numeric(raw.product_specs && typeof raw.product_specs === "object"
      ? (raw.product_specs as JsonObject).premium_commission_rate
      : undefined),
  };
}

function normalizeDeltaCandle(raw: JsonObject): Candle {
  const rawTime = numeric(raw.time ?? raw.timestamp ?? raw.t);
  if (rawTime === undefined) throw new Error(`Delta candle is missing a numeric time field: ${JSON.stringify(raw)}`);
  const timestamp = rawTime > 1_000_000_000_000 ? rawTime : rawTime * 1_000;
  const open = numeric(raw.open ?? raw.o);
  const high = numeric(raw.high ?? raw.h);
  const low = numeric(raw.low ?? raw.l);
  const close = numeric(raw.close ?? raw.c);
  const volume = numeric(raw.volume ?? raw.v);
  if ([open, high, low, close].some((value) => value === undefined)) {
    throw new Error(`Delta candle contains missing OHLC values: ${JSON.stringify(raw)}`);
  }
  return { timestamp, open: open!, high: high!, low: low!, close: close!, ...(volume === undefined ? {} : { volume }) };
}

function percentToRate(value: unknown): number | undefined {
  const parsed = numeric(value);
  if (parsed === undefined) return undefined;
  // Delta's product endpoint reports margin values in percentage points (e.g. 0.5 = 0.5%).
  return parsed >= 0.1 ? parsed / 100 : parsed;
}

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number") return value > 1_000_000_000_000_000 ? value / 1_000 : value > 1_000_000_000_000 ? value : value * 1_000;
  if (typeof value === "string" && value.length) {
    const numericValue = numeric(value);
    if (numericValue !== undefined) return parseTimestamp(numericValue);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Full near-spot call/put chain for every expiry. `maxSymbols` 0 keeps the whole chain. */
export function selectSpreadInstruments(
  instruments: OptionInstrument[],
  maxSymbols: number,
  underlyingCandles: Record<string, Candle[]> = {},
  chainSteps: number = DEFAULT_CHAIN_STEPS,
): OptionInstrument[] {
  const chain = selectBacktestChain(instruments, underlyingCandles, chainSteps);
  if (!maxSymbols || chain.length <= maxSymbols) return chain;
  return selectBudgetedPairs(chain, maxSymbols, underlyingCandles);
}

export function selectBacktestChain(
  instruments: OptionInstrument[],
  underlyingCandles: Record<string, Candle[]> = {},
  chainSteps: number = DEFAULT_CHAIN_STEPS,
): OptionInstrument[] {
  const steps = Math.max(1, Math.min(20, Math.floor(chainSteps)));
  const selected: OptionInstrument[] = [];
  for (const members of groupByExpiry(instruments)) {
    const expiryAt = members[0]!.expiryAt;
    const candles = underlyingCandles[members[0]!.underlying] ?? [];
    const launch = Math.min(...members.map((item) => item.launchTime ?? expiryAt - WEEK_MS));
    const range = candleRange(candles, launch, expiryAt)
      ?? closeRange(lastCloseAtOrBefore(candles, expiryAt) ?? medianStrike(members));
    const strikes = [...new Set(members.map((item) => item.strike))].sort((a, b) => a - b);
    const lowIndex = nearestStrikeIndex(strikes, range.low);
    const highIndex = nearestStrikeIndex(strikes, range.high);
    const from = Math.max(0, lowIndex - steps);
    const to = Math.min(strikes.length - 1, highIndex + steps);
    const keep = new Set(strikes.slice(from, to + 1));
    for (const instrument of members) {
      if (keep.has(instrument.strike)) selected.push(instrument);
    }
  }
  return selected.sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike || a.right.localeCompare(b.right));
}

function selectBudgetedPairs(
  instruments: OptionInstrument[],
  maxSymbols: number,
  underlyingCandles: Record<string, Candle[]>,
): OptionInstrument[] {
  const groupList = groupByExpiry(instruments);
  const pairSlots = Math.max(1, Math.min(groupList.length, Math.floor(maxSymbols / 2)));
  const chosenGroups = evenlyPick(groupList, pairSlots);
  const rankedByGroup = chosenGroups.map((members) => {
    const spot = lastCloseAtOrBefore(underlyingCandles[members[0]!.underlying] ?? [], members[0]!.expiryAt)
      ?? medianStrike(members);
    return rankChain(members, spot);
  });
  const selected: OptionInstrument[] = [];
  const seen = new Set<string>();
  const take = (instrument: OptionInstrument | undefined): boolean => {
    if (!instrument || seen.has(instrument.symbol) || selected.length >= maxSymbols) return false;
    seen.add(instrument.symbol);
    selected.push(instrument);
    return true;
  };
  for (const ranked of rankedByGroup) {
    take(ranked[0]);
    take(ranked[1]);
  }
  let depth = 2;
  while (selected.length < maxSymbols) {
    let added = false;
    for (const ranked of rankedByGroup) {
      if (take(ranked[depth])) added = true;
      if (selected.length >= maxSymbols) break;
    }
    if (!added) break;
    depth += 1;
  }
  return selected.sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike || a.right.localeCompare(b.right));
}

function groupByExpiry(instruments: OptionInstrument[]): OptionInstrument[][] {
  const groups = new Map<string, OptionInstrument[]>();
  for (const instrument of instruments) {
    const key = `${instrument.underlying}|${instrument.expiryAt}`;
    const list = groups.get(key) ?? [];
    list.push(instrument);
    groups.set(key, list);
  }
  return [...groups.values()].sort((a, b) => {
    const left = a[0]!;
    const right = b[0]!;
    return left.expiryAt - right.expiryAt || left.underlying.localeCompare(right.underlying);
  });
}

function candleRange(candles: Candle[], startAt: number, endAt: number): { low: number; high: number } | undefined {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  // Candles are sorted; jump to the first one in range so years of history stay fast.
  let first = 0;
  let last = candles.length;
  while (first < last) {
    const mid = (first + last) >>> 1;
    if (candles[mid]!.timestamp < startAt) first = mid + 1;
    else last = mid;
  }
  for (let index = first; index < candles.length; index += 1) {
    const candle = candles[index]!;
    if (candle.timestamp > endAt) break;
    low = Math.min(low, candle.low);
    high = Math.max(high, candle.high);
  }
  return Number.isFinite(low) && Number.isFinite(high) ? { low, high } : undefined;
}

function closeRange(spot: number): { low: number; high: number } {
  return { low: spot, high: spot };
}

function nearestStrikeIndex(strikes: number[], spot: number): number {
  if (!strikes.length) return 0;
  return strikes.reduce((best, value, index) =>
    Math.abs(value - spot) < Math.abs(strikes[best]! - spot) ? index : best, 0);
}

function rankChain(instruments: OptionInstrument[], spot: number): OptionInstrument[] {
  const calls = instruments.filter((item) => item.right === "call").sort((a, b) => a.strike - b.strike);
  const puts = instruments.filter((item) => item.right === "put").sort((a, b) => a.strike - b.strike);
  const closest = (items: OptionInstrument[]): OptionInstrument | undefined => {
    if (!items.length) return undefined;
    return items.reduce((best, item) =>
      Math.abs(item.strike - spot) < Math.abs(best.strike - spot) ? item : best);
  };
  const ranked: OptionInstrument[] = [];
  const push = (item: OptionInstrument | undefined): void => {
    if (item && !ranked.some((existing) => existing.symbol === item.symbol)) ranked.push(item);
  };
  push(calls.find((item) => item.strike > spot));
  push([...puts].reverse().find((item) => item.strike < spot));
  push(closest(calls));
  push(closest(puts));
  for (const item of [...calls, ...puts].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))) {
    push(item);
  }
  return ranked;
}

function lastCloseAtOrBefore(candles: Candle[], timestamp: number): number | undefined {
  let low = 0;
  let high = candles.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (candles[mid]!.timestamp <= timestamp) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer < 0 ? undefined : candles[answer]!.close;
}

function medianStrike(instruments: OptionInstrument[]): number {
  const strikes = [...new Set(instruments.map((item) => item.strike))].sort((a, b) => a - b);
  return strikes[Math.floor(strikes.length / 2)] ?? 0;
}

function evenlyPick<T>(items: T[], count: number): T[] {
  if (count >= items.length) return items;
  return Array.from({ length: count }, (_, index) => items[Math.floor((index * items.length) / count)]!);
}

function withinStrikeBand(
  underlying: string,
  strike: number,
  ranges: Map<string, { low: number; high: number }>,
  bandPct: number,
): boolean {
  if (bandPct === 0) return true;
  const range = ranges.get(underlying);
  return !range || (strike >= range.low * (1 - bandPct) && strike <= range.high * (1 + bandPct));
}

function defaultFuturesSymbols(): Record<string, string> {
  return { BTC: "BTCUSD", ETH: "ETHUSD", SOL: "SOLUSD", XAUT: "XAUTUSD" };
}

function defaultIndexSymbols(): Record<string, string> {
  return { BTC: ".DEXBTUSD", ETH: ".DEETHUSD", SOL: ".DESOLUSD" };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapPool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      await work(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

function retryWaitMs(response: Response, body: string): number | undefined {
  const resetHeader = Number(response.headers.get("x-rate-limit-reset"));
  if (Number.isFinite(resetHeader) && resetHeader > 0) return Math.min(resetHeader, 5 * 60_000);
  try {
    const json = JSON.parse(body) as { context?: { limit_reset_in?: unknown }; limit_reset_in?: unknown };
    const fromBody = Number(json.context?.limit_reset_in ?? json.limit_reset_in);
    if (Number.isFinite(fromBody) && fromBody > 0) return Math.min(fromBody, 5 * 60_000);
  } catch {
    // body is not JSON
  }
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1_000;
  return undefined;
}

async function readExistingSeries(
  outDir: string,
  kind: "underlying" | "option" | "mark",
  symbol: string,
): Promise<PackedCandleSeries | undefined> {
  const path = join(outDir, "candles", kind, parquetFileName(symbol));
  if (!existsSync(path)) return undefined;
  try {
    return await readParquetSeries(path);
  } catch {
    return undefined;
  }
}

function validateDownloadOptions(options: DeltaDownloadOptions): void {
  if (!Number.isFinite(options.startAt) || !Number.isFinite(options.endAt) || options.startAt >= options.endAt) {
    throw new RangeError("Delta download range must have finite startAt < endAt");
  }
  if (!options.underlyings.length) throw new Error("At least one underlying must be specified");
  if (options.strikeBandPct !== undefined && (!Number.isFinite(options.strikeBandPct) || options.strikeBandPct < 0 || options.strikeBandPct > 2)) {
    throw new RangeError("strikeBandPct must be between 0 and 2; use 0 to download all strikes");
  }
  if (options.maxSymbols !== undefined && (!Number.isInteger(options.maxSymbols) || options.maxSymbols < 0)) {
    throw new RangeError("maxSymbols must be a non-negative integer; 0 means no cap");
  }
  if (options.chainSteps !== undefined && (!Number.isInteger(options.chainSteps) || options.chainSteps < 1 || options.chainSteps > 20)) {
    throw new RangeError("chainSteps must be an integer between 1 and 20");
  }
  if (options.concurrency !== undefined && (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > MAX_CONCURRENCY)) {
    throw new RangeError(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
}
