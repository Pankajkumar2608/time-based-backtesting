import type { Candle, MarketDataset, OptionInstrument } from "../domain/types";

export type PriceSource = "traded" | "mark" | "underlying";

export class MarketDataBook {
  readonly dataset: MarketDataset;
  readonly instrumentsBySymbol: Map<string, OptionInstrument>;
  readonly instrumentsByUnderlying: Map<string, OptionInstrument[]>;
  private readonly candles: Record<PriceSource, Map<string, Map<number, Candle>>>;
  private readonly sortedUnderlyingTimestamps: Map<string, number[]>;
  private readonly sortedTimesBySource: Record<PriceSource, Map<string, number[]>>;

  constructor(dataset: MarketDataset) {
    if (dataset.resolution !== "1m") throw new Error("Options backtests require 1-minute data");
    this.dataset = dataset;
    this.instrumentsBySymbol = new Map();
    this.instrumentsByUnderlying = new Map();
    this.sortedUnderlyingTimestamps = new Map();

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

    const traded = this.indexCandles(dataset.optionCandles, "traded");
    const mark = this.indexCandles(dataset.markCandles ?? {}, "mark");
    const underlying = this.indexCandles(dataset.underlyingCandles, "underlying");
    this.candles = { traded, mark, underlying };
    this.sortedTimesBySource = {
      traded: new Map([...traded].map(([symbol, values]) => [symbol, [...values.keys()].sort((a, b) => a - b)])),
      mark: new Map([...mark].map(([symbol, values]) => [symbol, [...values.keys()].sort((a, b) => a - b)])),
      underlying: new Map([...underlying].map(([symbol, values]) => [symbol, [...values.keys()].sort((a, b) => a - b)])),
    };

    for (const [symbol, values] of dataset.underlyingCandles ? Object.entries(dataset.underlyingCandles) : []) {
      this.sortedUnderlyingTimestamps.set(
        symbol,
        [...(this.candles.underlying.get(symbol)?.keys() ?? [])].sort((a, b) => a - b),
      );
      if (values.length === 0) continue;
    }
  }

  private indexCandles(
    input: Record<string, Candle[]>,
    source: PriceSource,
  ): Map<string, Map<number, Candle>> {
    const indexed = new Map<string, Map<number, Candle>>();
    for (const [symbol, candles] of Object.entries(input)) {
      const byTime = new Map<number, Candle>();
      let previous = -Infinity;
      for (const candle of [...candles].sort((a, b) => a.timestamp - b.timestamp)) {
        validateCandle(candle, `${source}:${symbol}`, source);
        if (candle.timestamp === previous) {
          throw new Error(`Duplicate candle timestamp in ${source}:${symbol}: ${candle.timestamp}`);
        }
        previous = candle.timestamp;
        byTime.set(candle.timestamp, candle);
      }
      indexed.set(symbol, byTime);
    }
    return indexed;
  }

  instrument(symbol: string): OptionInstrument | undefined {
    return this.instrumentsBySymbol.get(symbol);
  }

  instruments(underlying: string): readonly OptionInstrument[] {
    return this.instrumentsByUnderlying.get(underlying) ?? [];
  }

  candle(source: PriceSource, symbol: string, timestamp: number): Candle | undefined {
    return this.candles[source].get(symbol)?.get(timestamp);
  }

  candleAtOrBefore(source: PriceSource, symbol: string, timestamp: number): Candle | undefined {
    const byTime = this.candles[source].get(symbol);
    const times = this.sortedTimesBySource[source].get(symbol);
    if (!byTime || !times?.length) return undefined;
    let low = 0;
    let high = times.length - 1;
    let answer = -1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (times[mid]! <= timestamp) {
        answer = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return answer < 0 ? undefined : byTime.get(times[answer]!);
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
    const times = this.sortedTimesBySource[source].get(symbol);
    return times?.length ? times[times.length - 1] : undefined;
  }

  allUnderlyingSymbols(): string[] {
    return [...this.candles.underlying.keys()];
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
