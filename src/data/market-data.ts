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
import { parquetFileName, readParquetSeriesSync } from "./parquet-candles";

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
  readonly instrumentsByRight: Map<string, OptionInstrument[]>;
  private readonly packed: Record<PriceSource, Map<string, PackedCandleSeries>>;
  private readonly missing: Record<PriceSource, Set<string>>;
  private readonly lazyDir?: string;
  private readonly storedOnDisk = new Map<string, boolean>();
  private cacheLimit: number;
  private readonly sortedUnderlyingTimestamps: Map<string, Float64Array>;

  constructor(dataset: MarketDataset, options: MarketDataBookOptions = {}) {
    if (dataset.resolution !== "1m") throw new Error("Options backtests require 1-minute data");
    this.dataset = dataset;
    this.lazyDir = options.lazyDir;
    this.cacheLimit = Math.max(32, Number(process.env.OPTIONS_SERIES_CACHE || 1024));
    this.instrumentsBySymbol = new Map();
    this.instrumentsByUnderlying = new Map();
    this.instrumentsByRight = new Map();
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
      const rightKey = `${instrument.underlying}\0${instrument.right}`;
      const rightList = this.instrumentsByRight.get(rightKey) ?? [];
      rightList.push(instrument);
      this.instrumentsByRight.set(rightKey, rightList);
    }
    for (const list of this.instrumentsByRight.values()) {
      list.sort((a, b) => a.expiryAt - b.expiryAt || a.strike - b.strike);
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

  async preloadRange(_startAt: number, _endAt: number): Promise<void> {
    // Chosen ATM/OTM contracts load on first quote. Preloading the whole near-spot
    // chain for a long window re-reads hundreds of unused parquet files on small hosts.
  }

  instrument(symbol: string): OptionInstrument | undefined {
    return this.instrumentsBySymbol.get(symbol);
  }

  instruments(underlying: string): readonly OptionInstrument[] {
    return this.instrumentsByUnderlying.get(underlying) ?? [];
  }

  instrumentsFor(underlying: string, right: OptionInstrument["right"]): readonly OptionInstrument[] {
    return this.instrumentsByRight.get(`${underlying}\0${right}`) ?? [];
  }

  candle(source: PriceSource, symbol: string, timestamp: number): Candle | undefined {
    const series = this.series(source, symbol);
    if (!series) return undefined;
    const index = searchExact(series.t, timestamp);
    return index < 0 ? undefined : unpackCandle(series, index);
  }

  hasCandle(source: PriceSource, symbol: string, timestamp: number): boolean {
    const series = this.series(source, symbol);
    return series !== undefined && searchExact(series.t, timestamp) >= 0;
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

  /** True when this contract has candle files/series — does not load parquet. */
  hasStoredSeries(source: PriceSource, symbol: string): boolean {
    const cached = this.packed[source].get(symbol);
    if (cached) return packedLength(cached) > 0;
    if (this.missing[source].has(symbol)) return false;
    if (!this.lazyDir) return false;
    const key = `${source}:${symbol}`;
    let stored = this.storedOnDisk.get(key);
    if (stored === undefined) {
      const folder = join(this.lazyDir, "candles", SOURCE_DIR[source]);
      stored = existsSync(join(folder, parquetFileName(symbol)))
        || existsSync(join(folder, packedFileName(symbol)));
      this.storedOnDisk.set(key, stored);
    }
    return stored;
  }

  private series(source: PriceSource, symbol: string): PackedCandleSeries | undefined {
    const cached = this.packed[source].get(symbol);
    if (cached) return cached;
    if (this.missing[source].has(symbol)) return undefined;
    if (!this.lazyDir) return undefined;
    if (!this.hasStoredSeries(source, symbol)) {
      this.missing[source].add(symbol);
      return undefined;
    }
    // A file that exists but cannot be read is an error. Treating it as "no data" silently drops trades.
    const loaded = this.readLazyFile(source, symbol);
    this.acceptLoaded(loaded, `${source}:${symbol}`, source);
    this.remember(source, symbol, loaded);
    return loaded;
  }

  private readLazyFile(source: PriceSource, symbol: string): PackedCandleSeries {
    const folder = join(this.lazyDir!, "candles", SOURCE_DIR[source]);
    const parquetPath = join(folder, parquetFileName(symbol));
    if (existsSync(parquetPath)) return readParquetSeriesSync(parquetPath);
    return parsePacked(JSON.parse(readFileSync(join(folder, packedFileName(symbol)), "utf8")));
  }

  private acceptLoaded(series: PackedCandleSeries, label: string, source: PriceSource): void {
    if (!series.t.length) return;
    validateCandle(unpackCandle(series, 0), label, source);
    if (series.t.length > 1) {
      const last = series.t.length - 1;
      validateCandle(unpackCandle(series, last), label, source);
      if (series.t[last]! < series.t[0]!) throw new Error(`Unsorted candles in ${label}`);
    }
  }

  private remember(source: PriceSource, symbol: string, series: PackedCandleSeries): void {
    const cache = this.packed[source];
    cache.set(symbol, series);
    if (source === "underlying") return;
    while (cache.size > this.cacheLimit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined || oldest === symbol) break;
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
