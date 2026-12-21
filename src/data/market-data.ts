import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { Candle, MarketDataset, OptionInstrument } from "../domain/types";
import {
  packedFileName,
  parsePacked,
  packedLength,
  searchAtOrBefore,
  searchExact,
  unpackCandle,
  packCandleObjects,
  type PackedCandleSeries,
} from "./packed-candles";
import { parquetFileName, readParquetSeries, readParquetSeriesSync } from "./parquet-candles";

export type PriceSource = "traded" | "mark" | "underlying";

export interface MarketDataBookOptions {
  lazyDir?: string;
  packed?: Partial<Record<PriceSource, Record<string, PackedCandleSeries>>>;
}

const SOURCE_DIR: Record<PriceSource, "option" | "mark" | "underlying"> = {
  traded: "option",
  mark: "mark",
  underlying: "underlying",
};

export class MarketDataBook {
  readonly dataset: MarketDataset;
  readonly instrumentsBySymbol: Map<string, OptionInstrument>;
  readonly instrumentsByUnderlying: Map<string, OptionInstrument[]>;
  private readonly packed: Record<PriceSource, Map<string, PackedCandleSeries>>;
  private readonly missing: Record<PriceSource, Set<string>>;
  private readonly lazyDir?: string;
  private cacheLimit: number;
  private readonly sortedUnderlyingTimestamps: Map<string, Float64Array>;

  constructor(dataset: MarketDataset, options: MarketDataBookOptions = {}) {
    if (dataset.resolution !== "1m") throw new Error("Options backtests require 1-minute data");
    this.dataset = dataset;
    this.lazyDir = options.lazyDir;
    this.cacheLimit = Math.max(32, Number(process.env.OPTIONS_SERIES_CACHE || 1024));
    this.instrumentsBySymbol = new Map();
    this.instrumentsByUnderlying = new Map();
    this.missing = { traded: new Set(), mark: new Set(), underlying: new Set() };

    for (const instrument of dataset.instruments) {
      if (this.instrumentsBySymbol.has(instrument.symbol)) {
        throw new Error(`Duplicate option instrument: ${instrument.symbol}`);
      }
      if (instrument.contractMultiplier <= 0 || instrument.tickSize <= 0) {
        throw new Error(`Invalid contract specification: ${instrument.symbol}`);
      }
      this.instrumentsBySymbol.set(instrument.symbol, instrument);
      const list = this.instrumentsByUnderlying.get(instrument.underlying) ?? [];
      list.push(instrument);
      this.instrumentsByUnderlying.set(instrument.underlying, list);
    }

    this.packed = {
      traded: this.indexCandles(dataset.optionCandles, "traded", options.packed?.traded),
      mark: this.indexCandles(dataset.markCandles ?? {}, "mark", options.packed?.mark),
      underlying: this.indexCandles(dataset.underlyingCandles, "underlying", options.packed?.underlying),
    };
    this.sortedUnderlyingTimestamps = new Map(
      [...this.packed.underlying].map(([symbol, series]) => [symbol, series.t]),
    );
  }

  private indexCandles(
    input: Record<string, Candle[]>,
    source: PriceSource,
    packedOverride?: Record<string, PackedCandleSeries>,
  ): Map<string, PackedCandleSeries> {
    const indexed = new Map<string, PackedCandleSeries>();
    if (packedOverride) {
      for (const [symbol, series] of Object.entries(packedOverride)) {
        this.validateSeries(series, `${source}:${symbol}`, source);
        indexed.set(symbol, series);
      }
    }
    for (const [symbol, candles] of Object.entries(input)) {
      if (indexed.has(symbol)) continue;
      const series = packCandleObjects(candles);
      this.validateSeries(series, `${source}:${symbol}`, source);
      indexed.set(symbol, series);
    }
    return indexed;
  }

  private validateSeries(series: PackedCandleSeries, label: string, source: PriceSource): void {
    let previous = -Infinity;
    for (let index = 0; index < series.t.length; index += 1) {
      const candle = unpackCandle(series, index);
      validateCandle(candle, label, source);
      if (candle.timestamp === previous) {
        throw new Error(`Duplicate candle timestamp in ${label}: ${candle.timestamp}`);
      }
      previous = candle.timestamp;
    }
  }

  async preloadRange(startAt: number, endAt: number): Promise<void> {
    if (!this.lazyDir) return;
    const symbols = [...new Set(this.dataset.instruments
      .filter((item) => item.expiryAt >= startAt && (item.launchTime ?? 0) <= endAt)
      .map((item) => item.symbol))];
    this.cacheLimit = Math.max(this.cacheLimit, symbols.length + 8);
    const jobs: Array<{ source: PriceSource; symbol: string }> = [];
    for (const symbol of symbols) {
      jobs.push({ source: "traded", symbol });
      if (this.dataset.markCandles) jobs.push({ source: "mark", symbol });
    }
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        await this.loadSeriesAsync(job.source, job.symbol);
      }
    }));
  }

  instrument(symbol: string): OptionInstrument | undefined {
    return this.instrumentsBySymbol.get(symbol);
  }

  instruments(underlying: string): readonly OptionInstrument[] {
    return this.instrumentsByUnderlying.get(underlying) ?? [];
  }

  candle(source: PriceSource, symbol: string, timestamp: number): Candle | undefined {
    const series = this.series(source, symbol);
    if (!series) return undefined;
    const index = searchExact(series.t, timestamp);
    return index < 0 ? undefined : unpackCandle(series, index);
  }

  candleAtOrBefore(source: PriceSource, symbol: string, timestamp: number): Candle | undefined {
    const series = this.series(source, symbol);
    if (!series || series.t.length === 0) return undefined;
    const index = searchAtOrBefore(series.t, timestamp);
    return index < 0 ? undefined : unpackCandle(series, index);
  }

  timestamps(startAt: number, endAt: number, underlyings?: string[]): number[] {
    const symbols = underlyings ?? [...this.sortedUnderlyingTimestamps.keys()];
    const all = new Set<number>();
    for (const symbol of symbols) {
      for (const timestamp of this.sortedUnderlyingTimestamps.get(symbol) ?? []) {
        if (timestamp >= startAt && timestamp <= endAt) all.add(timestamp);
      }
    }
    return [...all].sort((a, b) => a - b);
  }

  lastTimestamp(source: PriceSource, symbol: string): number | undefined {
    const series = this.series(source, symbol);
    return series && series.t.length ? series.t[series.t.length - 1] : undefined;
  }

  allUnderlyingSymbols(): string[] {
    return [...this.packed.underlying.keys()];
  }

  seriesLength(source: PriceSource, symbol: string): number {
    const series = this.series(source, symbol);
    return series ? packedLength(series) : 0;
  }

  private async loadSeriesAsync(source: PriceSource, symbol: string): Promise<void> {
    if (this.packed[source].has(symbol) || this.missing[source].has(symbol) || !this.lazyDir) return;
    try {
      const folder = join(this.lazyDir, "candles", SOURCE_DIR[source]);
      const parquetPath = join(folder, parquetFileName(symbol));
      const loaded = existsSync(parquetPath)
        ? await readParquetSeries(parquetPath)
        : parsePacked(JSON.parse(readFileSync(join(folder, packedFileName(symbol)), "utf8")));
      this.validateSeries(loaded, `${source}:${symbol}`, source);
      this.remember(source, symbol, loaded);
    } catch {
      this.missing[source].add(symbol);
    }
  }

  private series(source: PriceSource, symbol: string): PackedCandleSeries | undefined {
    const cached = this.packed[source].get(symbol);
    if (cached) {
      this.remember(source, symbol, cached);
      return cached;
    }
    if (this.missing[source].has(symbol)) return undefined;
    if (!this.lazyDir) return undefined;
    try {
      const folder = join(this.lazyDir, "candles", SOURCE_DIR[source]);
      const parquetPath = join(folder, parquetFileName(symbol));
      const loaded = existsSync(parquetPath)
        ? readParquetSeriesSync(parquetPath)
        : parsePacked(JSON.parse(readFileSync(join(folder, packedFileName(symbol)), "utf8")));
      this.validateSeries(loaded, `${source}:${symbol}`, source);
      this.remember(source, symbol, loaded);
      return loaded;
    } catch {
      this.missing[source].add(symbol);
      return undefined;
    }
  }

  private remember(source: PriceSource, symbol: string, series: PackedCandleSeries): void {
    const cache = this.packed[source];
    if (cache.has(symbol)) cache.delete(symbol);
    cache.set(symbol, series);
    if (source === "underlying") return;
    while (cache.size > this.cacheLimit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}

export function validateCandle(candle: Candle, label: string, source: PriceSource = "traded"): void {
  const fields = [candle.timestamp, candle.open, candle.high, candle.low, candle.close];
  if (fields.some((value) => !Number.isFinite(value))) {
    throw new Error(`Non-finite OHLC value in ${label}`);
  }
  const prices = [candle.open, candle.high, candle.low, candle.close];
  // Option premiums can print at 0 (worthless / expired OTM). Underlying index prices cannot.
  if (source === "underlying") {
    if (prices.some((value) => value <= 0)) {
      throw new Error(`Non-positive price in ${label} at ${candle.timestamp}`);
    }
  } else if (prices.some((value) => value < 0)) {
    throw new Error(`Negative price in ${label} at ${candle.timestamp}`);
  }
  if (candle.high < Math.max(candle.open, candle.close, candle.low)) {
    throw new Error(`Invalid high in ${label} at ${candle.timestamp}`);
  }
  if (candle.low > Math.min(candle.open, candle.close, candle.high)) {
    throw new Error(`Invalid low in ${label} at ${candle.timestamp}`);
  }
  if (candle.volume !== undefined && (!Number.isFinite(candle.volume) || candle.volume < 0)) {
    throw new Error(`Invalid volume in ${label} at ${candle.timestamp}`);
  }
}
