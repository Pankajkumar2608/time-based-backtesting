import test from "node:test";
import assert from "node:assert/strict";
import { MarketDataBook, OptionsBacktester, type Candle, type MarketDataset, type OptionInstrument } from "../src/index";
import { parseDeltaOptionSymbol, zonedDateTimeToEpoch } from "../src/utils/time";

const TZ = "Asia/Kolkata";

function candle(timestamp: number, open: number, high = open, low = open, close = open): Candle {
  return { timestamp, open, high, low, close, volume: 0 };
}

test("a worthless option expiry candle with zero premium is accepted", () => {
  const symbol = "P-BTC-61800-240626";
  const parsed = parseDeltaOptionSymbol(symbol);
  if (!parsed) throw new Error("expected P-BTC-61800-240626 to parse");
  const expiryAt = parsed.expiryAt;
  assert.equal(expiryAt, 1_782_302_400_000);

  const start = expiryAt - 2 * 60_000;
  const instrument: OptionInstrument = {
    symbol,
    underlying: "BTC",
    right: "put",
    strike: 61_800,
    expiryAt,
    contractMultiplier: 0.001,
    tickSize: 0.1,
    quoteCurrency: "USD",
  };
  const dataset: MarketDataset = {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: TZ,
    range: { startAt: start, endAt: expiryAt },
    instruments: [instrument],
    optionCandles: {
      [symbol]: [
        candle(start, 0.5, 0.5, 0.1, 0.1),
        candle(start + 60_000, 0.1, 0.1, 0, 0),
        candle(expiryAt, 0, 0, 0, 0),
      ],
    },
    markCandles: {
      [symbol]: [candle(expiryAt, 0, 0, 0, 0)],
    },
    underlyingCandles: {
      BTC: [
        candle(start, 95_000),
        candle(start + 60_000, 95_100),
        candle(expiryAt, 95_200),
      ],
    },
  };

  const book = new MarketDataBook(dataset);
  assert.deepEqual(book.candle("traded", symbol, expiryAt), candle(expiryAt, 0, 0, 0, 0));
  assert.equal(book.candle("mark", symbol, expiryAt)?.close, 0);
});

test("underlying candles still reject a non-positive price", () => {
  const timestamp = zonedDateTimeToEpoch("2026-06-24", "17:30", TZ);
  const dataset: MarketDataset = {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: TZ,
    range: { startAt: timestamp, endAt: timestamp },
    instruments: [],
    optionCandles: {},
    underlyingCandles: { BTC: [candle(timestamp, 0, 0, 0, 0)] },
  };
  assert.throws(
    () => new MarketDataBook(dataset),
    /Non-positive price in underlying:BTC at 1782302400000/,
  );
});

test("negative option premiums are still rejected", () => {
  const timestamp = zonedDateTimeToEpoch("2026-06-24", "17:30", TZ);
  const symbol = "P-BTC-61800-240626";
  const dataset: MarketDataset = {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: TZ,
    range: { startAt: timestamp, endAt: timestamp },
    instruments: [{
      symbol,
      underlying: "BTC",
      right: "put",
      strike: 61_800,
      expiryAt: timestamp,
      contractMultiplier: 0.001,
      tickSize: 0.1,
      quoteCurrency: "USD",
    }],
    optionCandles: { [symbol]: [candle(timestamp, 1, 1, -0.1, 0)] },
    underlyingCandles: { BTC: [candle(timestamp, 95_000)] },
  };
  assert.throws(
    () => new MarketDataBook(dataset),
    /Negative price in traded:P-BTC-61800-240626 at 1782302400000/,
  );
});

test("a backtest can settle a put that prints a zero-premium expiry bar", () => {
  const symbol = "P-BTC-61800-240626";
  const expiryAt = 1_782_302_400_000;
  const start = expiryAt - 30 * 60_000;
  const entryAt = expiryAt - 10 * 60_000;
  const optionBars = Array.from({ length: 11 }, (_, i) => {
    const timestamp = entryAt + i * 60_000;
    return timestamp === expiryAt ? candle(timestamp, 0, 0, 0, 0) : candle(timestamp, 0.5, 0.6, 0.4, 0.5);
  });
  const underlying = Array.from({ length: 31 }, (_, i) => candle(start + i * 60_000, 95_000));
  const dataset: MarketDataset = {
    source: "delta",
    exchange: "delta-india",
    resolution: "1m",
    timezone: TZ,
    range: { startAt: start, endAt: expiryAt },
    instruments: [{
      symbol,
      underlying: "BTC",
      right: "put",
      strike: 61_800,
      expiryAt,
      contractMultiplier: 1,
      tickSize: 0.1,
      quoteCurrency: "USD",
      settlementPrice: 0,
    }],
    optionCandles: { [symbol]: optionBars },
    underlyingCandles: { BTC: underlying },
  };
  const result = new OptionsBacktester().run(dataset, {
    id: "zero-expiry",
    name: "Zero expiry premium",
    timezone: TZ,
    startAt: start,
    endAt: expiryAt,
    startingCapital: 1_000,
    currency: "USD",
    execution: { slippageBps: 0, stopAndTargetConflict: "stop_first" },
    rules: [{
      id: "entry",
      trigger: { type: "time", at: "17:20", timezone: TZ, frequency: "once" },
      actions: [{
        type: "open_position",
        groupId: "otm-put",
        legs: [{
          id: "put",
          side: "sell",
          contracts: 1,
          selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
        }],
      }],
    }],
  });
  assert.equal(result.totalTrades, 1);
  assert.equal(result.trades[0]?.exitReason, "expiry_settlement");
  assert.equal(result.trades[0]?.exitPrice, 0);
});
