import { localClockParts } from "../src/utils/time";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MarketDataBook } from "../src/data/market-data";
import test from "node:test";
import assert from "node:assert/strict";
import { OptionsBacktester, type BacktestStrategy, type Candle, type MarketDataset, type OptionInstrument } from "../src/index";
import { zonedDateTimeToEpoch } from "../src/utils/time";

const TZ = "Asia/Kolkata";
const t0 = zonedDateTimeToEpoch("2026-12-15", "09:00", TZ);
const expiry = zonedDateTimeToEpoch("2026-12-18", "17:30", TZ);

function candle(timestamp: number, open: number, high = open, low = open, close = open): Candle {
  return { timestamp, open, high, low, close, volume: 100 };
}

function instrument(symbol: string, right: "call" | "put", strike: number, expiryAt = expiry, settlementPrice?: number): OptionInstrument {
  return {
    symbol,
    underlying: "BTC",
    right,
    strike,
    expiryAt,
    contractMultiplier: 1,
    tickSize: 0.1,
    quoteCurrency: "USD",
    settlementPrice,
  };
}

function baseDataset(options: Record<string, Candle[]>, instruments: OptionInstrument[], minutes = 10): MarketDataset {
  const underlying: Candle[] = [];
  for (let i = 0; i < minutes; i += 1) underlying.push(candle(t0 + i * 60_000, 100, 101, 99, 100));
  return {
    source: "synthetic",
    exchange: "fixture",
    resolution: "1m",
    timezone: TZ,
    range: { startAt: t0, endAt: t0 + (minutes - 1) * 60_000 },
    instruments,
    optionCandles: options,
    underlyingCandles: { BTC: underlying },
  };
}

function baseStrategy(startAt = t0, endAt = t0 + 9 * 60_000): BacktestStrategy {
  return {
    id: "test-strategy",
    name: "Test strategy",
    timezone: TZ,
    startAt,
    endAt,
    startingCapital: 1_000,
    currency: "USD",
    execution: { slippageBps: 0, stopAndTargetConflict: "stop_first" },
    rules: [],
  };
}

test("a scheduled multi-leg short straddle opens at 09:00 and closes at 09:05 without indicators", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const put = instrument("P-BTC-100-181226", "put", 100);
  const callBars: Candle[] = [];
  const putBars: Candle[] = [];
  for (let i = 0; i < 10; i += 1) {
    const at = t0 + i * 60_000;
    const callPrice = i < 5 ? 100 - i * 2 : 80;
    const putPrice = i < 5 ? 90 - i * 2 : 70;
    callBars.push(candle(at, callPrice, callPrice + 1, callPrice - 1, callPrice));
    putBars.push(candle(at, putPrice, putPrice + 1, putPrice - 1, putPrice));
  }
  const dataset = baseDataset({ [call.symbol]: callBars, [put.symbol]: putBars }, [call, put]);
  const strategy = baseStrategy(t0, t0 + 9 * 60_000);
  strategy.rules = [
    {
      id: "open-straddle",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "daily" },
      actions: [{
        type: "open_position",
        groupId: "straddle",
        legs: [
          { id: "short-call", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
          { id: "short-put", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
        ],
      }],
    },
    {
      id: "close-straddle",
      trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "daily" },
      actions: [{ type: "close_position", groupId: "straddle", reason: "scheduled_exit" }],
    },
  ];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.filter((fill) => fill.action === "open").length, 2);
  assert.equal(result.fills.filter((fill) => fill.action === "close").length, 2);
  assert.equal(result.totalTrades, 2);
  assert.equal(result.realizedGrossPnl, 40);
  assert.ok(Math.abs(result.totalFees - 0.0472) < 1e-9);
  assert.ok(Math.abs(result.netPnl - 39.9528) < 1e-9);
  assert.equal(result.warnings.length, 0);
});

test("ATM selection chooses the closest listed strike, not the first strike in the chain", () => {
  const lower = instrument("C-BTC-100-181226", "call", 100);
  const upper = instrument("C-BTC-105-181226", "call", 105);
  const dataset = baseDataset({
    [lower.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
    [upper.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 12)),
  }, [lower, upper]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 103));
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, upper.symbol);
});

test("a missing leg candle rejects the entire multi-leg package atomically", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const put = instrument("P-BTC-100-181226", "put", 100);
  const dataset = baseDataset({
    [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
  }, [call, put]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "pair", legs: [
      { id: "call", side: "buy", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
      { id: "put", side: "buy", contracts: 1, selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
    ] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 0);
  assert.ok(result.warnings.some((warning) => warning.code === "NO_MATCHING_OPTION" || warning.code === "MISSING_OPTION_CANDLE"));
});

test("a multi-leg package does not pair a call and put from different expiries", () => {
  const nearExpiry = zonedDateTimeToEpoch("2026-12-16", "17:30", TZ);
  const farExpiry = zonedDateTimeToEpoch("2026-12-18", "17:30", TZ);
  const call = instrument("C-BTC-105-161226", "call", 105, nearExpiry);
  const put = instrument("P-BTC-95-181226", "put", 95, farExpiry);
  const dataset = baseDataset({
    [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 8)),
    [put.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 8)),
  }, [call, put]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{
      type: "open_position",
      groupId: "strangle",
      legs: [
        { id: "call", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "otm", steps: 1 } } },
        { id: "put", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "otm", steps: 1 } } },
      ],
    }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 0);
  assert.ok(result.warnings.some((warning) => warning.code === "NO_COMMON_EXPIRY"));
});

test("1-OTM and 1-ITM count from ATM when spot sits just off the ATM strike", () => {
  const strikes = [46200, 46400, 46600];
  // Spot below and above the ATM strike (46400) must select the same contracts.
  for (const spot of [46350, 46450]) {
    for (const [kind, right, expected] of [["otm", "call", 46600], ["otm", "put", 46200], ["itm", "call", 46200], ["itm", "put", 46600]] as const) {
      const options = strikes.map((strike) => instrument(`${right}-${strike}`, right, strike));
      const dataset = baseDataset(Object.fromEntries(options.map((option) => [
        option.symbol, Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 12)),
      ])), options);
      dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, spot));
      const strategy = baseStrategy();
      strategy.rules = [{
        id: "entry",
        trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
        actions: [{ type: "open_position", groupId: "g", legs: [{
          id: "leg", side: "sell", contracts: 1,
          selector: { underlying: "BTC", right, expiry: { kind: "nearest" }, strike: { kind, steps: 1 } },
        }] }],
      }];
      const result = new OptionsBacktester().run(dataset, strategy);
      assert.equal(result.fills[0]?.symbol, `${right}-${expected}`, `${kind} ${right} at spot ${spot}`);
    }
  }
});

test("an unreadable candle file fails the run instead of looking like missing data", () => {
  const dir = mkdtempSync(join(tmpdir(), "bad-series-"));
  mkdirSync(join(dir, "candles", "option"), { recursive: true });
  writeFileSync(join(dir, "candles", "option", "C-BTC-100-181226.json"), "not json");
  const book = new MarketDataBook(baseDataset({}, [instrument("C-BTC-100-181226", "call", 100)]), { lazyDir: dir });
  assert.throws(() => book.candle("traded", "C-BTC-100-181226", t0));
  assert.equal(book.candle("traded", "absent", t0), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("short data gaps are silent and long ones are reported", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  for (const gap of [1, 6]) {
    const dataset = baseDataset({ [call.symbol]: Array.from({ length: 20 }, (_, i) => candle(t0 + i * 60_000, 12)) }, [call], 20);
    dataset.underlyingCandles.BTC = dataset.underlyingCandles.BTC!.filter((item) =>
      item.timestamp < t0 + 5 * 60_000 || item.timestamp >= t0 + (5 + gap) * 60_000);
    const strategy = baseStrategy(t0, t0 + 19 * 60_000);
    strategy.rules = [{
      id: "entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{ type: "open_position", groupId: "g", legs: [{
        id: "call", side: "sell", contracts: 1,
        selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      }] }],
    }, {
      id: "exit",
      trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "once" },
      actions: [{ type: "close_position", groupId: "g", reason: "scheduled_exit" }],
    }];
    const result = new OptionsBacktester().run(dataset, strategy);
    assert.equal(result.trades[0]?.exitAt, t0 + (5 + gap) * 60_000);
    assert.equal(result.warnings.some((warning) => warning.code === "LATE_SCHEDULED_EXIT"), gap > 5);
  }
});

test("cached timezone conversion matches Intl across DST changes", () => {
  for (const zone of ["Asia/Kolkata", "America/New_York", "Australia/Lord_Howe"]) {
    const format = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    for (let at = Date.UTC(2026, 0, 1); at < Date.UTC(2027, 0, 1); at += 17 * 60_000) {
      const local = localClockParts(at, zone);
      const expected = format.format(new Date(at));
      assert.equal(`${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`, expected);
    }
  }
});

test("expiry settles on the index series when the dataset has one", () => {
  const expiryAt = zonedDateTimeToEpoch("2026-12-16", "17:30", TZ);
  const start = expiryAt - 30 * 60_000;
  const option = instrument("C-BTC-100-161226", "call", 100, expiryAt);
  const minutes = Array.from({ length: 31 }, (_, i) => start + i * 60_000);
  const dataset = baseDataset({ [option.symbol]: minutes.slice(0, 30).map((at) => candle(at, 12)) }, [option]);
  dataset.underlyingCandles = {
    BTC: minutes.map((at) => candle(at, 130)),
    "BTC:INDEX": minutes.map((at) => candle(at, 110)),
  };
  const strategy = baseStrategy(start, expiryAt);
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "17:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "g", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "fixed", value: 100 } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades[0]?.exitPrice, 10);
});

test("1-OTM miss names the loaded strikes and spot", () => {
  const call = instrument("C-BTC-90-181226", "call", 90);
  const dataset = baseDataset({
    [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 12)),
  }, [call]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "otm", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "otm", steps: 1 } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 0);
  const warning = result.warnings.find((item) => item.code === "NO_MATCHING_OPTION");
  assert.ok(warning?.message.includes("strike > spot"));
  assert.ok(warning?.message.includes("90"));
});

test("stop wins when a one-minute OHLC bar contains both stop and target", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const options: Candle[] = [candle(t0, 100, 120, 80, 105)];
  const dataset = baseDataset({ [call.symbol]: options }, [call], 1);
  const strategy = baseStrategy(t0, t0 + 1);
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "long-call", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      risk: { stopLossPct: 0.1, takeProfitPct: 0.1 },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.totalTrades, 1);
  assert.equal(result.trades[0]?.exitPrice, 90);
  assert.equal(result.trades[0]?.exitReason, "stop_loss");
  assert.equal(result.trades[0]?.ambiguousIntrabar, true);
  assert.ok(result.warnings.some((warning) => warning.code === "AMBIGUOUS_INTRABAR_STOP_TARGET"));
});

test("option expires at Delta 17:30 IST using supplied exchange settlement price", () => {
  const expiryAt = zonedDateTimeToEpoch("2026-12-16", "17:30", TZ);
  const start = expiryAt - 30 * 60_000;
  const option = instrument("C-BTC-100-161226", "call", 100, expiryAt, 20);
  const optionBars = Array.from({ length: 10 }, (_, i) => candle(expiryAt - (10 - i) * 60_000, 10));
  const underlying = Array.from({ length: 31 }, (_, i) => candle(start + i * 60_000, 120));
  const dataset: MarketDataset = {
    source: "synthetic", exchange: "fixture", resolution: "1m", timezone: TZ,
    range: { startAt: start, endAt: expiryAt }, instruments: [option],
    optionCandles: { [option.symbol]: optionBars }, underlyingCandles: { BTC: underlying },
  };
  const strategy = baseStrategy(start, expiryAt);
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "17:20", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "expiry-test", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.totalTrades, 1);
  assert.equal(result.trades[0]?.exitReason, "expiry_settlement");
  assert.equal(result.trades[0]?.exitPrice, 20);
  assert.ok(Math.abs(result.trades[0]!.grossPnl - 10) < 1e-12);
  assert.ok(!result.warnings.some((warning) => warning.code === "APPROXIMATE_EXPIRY_TWAP"));
});

test("time-zone conversion schedules local wall-clock times correctly", () => {
  const scheduledAt = zonedDateTimeToEpoch("2026-12-15", "09:00", "Asia/Kolkata");
  assert.equal(new Date(scheduledAt).toISOString(), "2026-12-15T03:30:00.000Z");
});

test("position-closed event can schedule a delayed re-entry after a stop-loss", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = [
    candle(t0, 100, 101, 99, 100),
    candle(t0 + 60_000, 100, 102, 80, 85),
    candle(t0 + 2 * 60_000, 100, 102, 98, 101),
    candle(t0 + 3 * 60_000, 100, 102, 98, 101),
    candle(t0 + 4 * 60_000, 100, 102, 98, 101),
  ];
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 5);
  const leg = {
    id: "call",
    side: "buy" as const,
    contracts: 1,
    selector: { underlying: "BTC", right: "call" as const, expiry: { kind: "nearest" as const }, strike: { kind: "atm" as const } },
    risk: { stopLossPct: 0.1 },
  };
  const strategy = baseStrategy(t0, t0 + 4 * 60_000);
  strategy.rules = [
    {
      id: "initial-entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{ type: "open_position", groupId: "re-entry", legs: [leg] }],
    },
    {
      id: "re-enter-after-stop",
      trigger: { type: "position_closed" },
      condition: { type: "compare", left: { type: "event", field: "closeReason" }, operator: "eq", right: "stop_loss" },
      actions: [{ type: "open_position", groupId: "re-entry", legs: [leg] }],
    },
    {
      id: "scheduled-exit",
      trigger: { type: "time", at: "09:03", timezone: TZ, frequency: "once" },
      actions: [{ type: "close_position", groupId: "re-entry", reason: "scheduled_exit" }],
    },
  ];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.filter((fill) => fill.action === "open").length, 2);
  assert.equal(result.trades.length, 2);
  assert.equal(result.trades[0]?.exitReason, "stop_loss");
  assert.equal(result.trades[1]?.exitReason, "scheduled_exit");
});

test("trailing stop uses the previous completed bar's high, not same-bar future information", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = [
    candle(t0, 100, 120, 95, 115),
    candle(t0 + 60_000, 115, 116, 108, 110),
    candle(t0 + 2 * 60_000, 110, 112, 107, 108),
  ];
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 3);
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.rules = [{
    id: "trailing-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "trail", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      risk: { stopLossPct: 0.1, trailingStopPct: 0.1, trailingActivationPct: 0.1 },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0]?.exitReason, "trailing_stop");
  assert.equal(result.trades[0]?.exitPrice, 108);
});

test("estimated margin utilization can reject an entire option package", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const dataset = baseDataset({ [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)) }, [call]);
  const strategy = baseStrategy();
  strategy.margin = { enabled: true, maxMarginUtilization: 0.01, shortInitialMarginRate: 0.005 };
  strategy.rules = [{
    id: "short-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "short-call", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 0);
  const warning = result.warnings.find((item) => item.code === "MARGIN_LIMIT_REJECTED");
  assert.match(warning?.message ?? "", /sell 1 lots C-BTC-100-181226 .* needs about .* margin, but equity is/);
  assert.deepEqual(result.skippedEntries, [{ code: "MARGIN_LIMIT_REJECTED", count: 1, example: warning!.message, exampleAt: t0 }]);
});

test("premium selector chooses the closest contract premium at the scheduled entry", () => {
  const low = instrument("C-BTC-100-181226", "call", 100);
  const middle = instrument("C-BTC-105-181226", "call", 105);
  const high = instrument("C-BTC-110-181226", "call", 110);
  const dataset = baseDataset({
    [low.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 8)),
    [middle.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 14)),
    [high.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 22)),
  }, [low, middle, high]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "premium-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "premium", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "premium", target: 15, maxDifference: 2 } },
    }] }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0]?.symbol, middle.symbol);
});

test("mark-price maintenance breach schedules a conservative estimated liquidation", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  call.initialMarginRate = 0.005;
  call.maintenanceMarginRate = 0.0025;
  const traded = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 120, 10, 120),
    candle(t0 + 2 * 60_000, 125, 126, 124, 125),
    candle(t0 + 3 * 60_000, 125, 126, 124, 125),
  ];
  const mark = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 120, 10, 120),
    candle(t0 + 2 * 60_000, 125, 126, 124, 125),
    candle(t0 + 3 * 60_000, 125, 126, 124, 125),
  ];
  const dataset = baseDataset({ [call.symbol]: traded }, [call], 4);
  dataset.markCandles = { [call.symbol]: mark };
  const strategy = baseStrategy(t0, t0 + 3 * 60_000);
  strategy.startingCapital = 100;
  strategy.margin = { liquidationPenaltyRate: 0.001 };
  strategy.rules = [{
    id: "short-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "short-call", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.totalTrades, 1);
  assert.equal(result.trades[0]?.exitReason, "liquidation");
  assert.equal(result.trades[0]?.exitAt, t0 + 2 * 60_000);
  assert.ok((result.trades[0]?.liquidationPenalty ?? 0) > 0);
  assert.ok(result.warnings.some((warning) => warning.code === "ESTIMATED_LIQUIDATION"));
  assert.equal(result.openPositions.length, 0);
});

test("a scheduled nested open action is included in the market-data timeline dependencies", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const dataset = baseDataset({
    [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
  }, [call]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "delayed-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{
      type: "schedule",
      delayMinutes: 1,
      actions: [{ type: "open_position", groupId: "scheduled", legs: [{
        id: "call", side: "buy", contracts: 1,
        selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      }] }],
    }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0]?.timestamp, t0 + 60_000);
});

test("multi-leg group stop-loss measures combined net P&L and closes every leg together", () => {
  const call = instrument("C-BTC-110-181226", "call", 110);
  const put = instrument("P-BTC-90-181226", "put", 90);
  const callBars = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 20, 10, 20),
    candle(t0 + 2 * 60_000, 21, 22, 20, 21),
    candle(t0 + 3 * 60_000, 21, 22, 20, 21),
  ];
  const putBars = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 10, 10, 10),
    candle(t0 + 2 * 60_000, 10, 10, 10, 10),
    candle(t0 + 3 * 60_000, 10, 10, 10, 10),
  ];
  const dataset = baseDataset({ [call.symbol]: callBars, [put.symbol]: putBars }, [call, put], 4);
  const strategy = baseStrategy(t0, t0 + 3 * 60_000);
  strategy.rules = [{
    id: "short-strangle",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{
      type: "open_position",
      groupId: "strangle",
      groupRisk: { maxLoss: 5 },
      legs: [
        { id: "call", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "fixed", value: 110 } } },
        { id: "put", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "fixed", value: 90 } } },
      ],
    }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.totalTrades, 2);
  assert.ok(result.trades.every((trade) => trade.exitReason === "strategy_stop_loss"));
  assert.ok(result.trades.every((trade) => trade.exitAt === t0 + 60_000));
  assert.equal(result.openPositions.length, 0);
  assert.ok(result.warnings.some((warning) => warning.code === "GROUP_RISK_EXIT"));
});

test("quote-to-account FX converts P&L and fees consistently", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, i < 5 ? 10 : 12));
  const dataset = baseDataset({ [call.symbol]: bars }, [call]);
  const strategy = baseStrategy(t0, t0 + 9 * 60_000);
  strategy.margin = { quoteToAccountFx: 80 };
  strategy.rules = [{
    id: "fx-test",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "fx", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }, {
    id: "fx-close",
    trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "once" },
    actions: [{ type: "close_position", groupId: "fx" }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades[0]?.grossPnl, 160);
  assert.ok(Math.abs(result.totalFees - 1.888) < 1e-9);
});

test("completed-bar condition enters on the following minute open, not the completed candle close", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = Array.from({ length: 4 }, (_, index) => candle(t0 + index * 60_000, 10 + index, 11 + index, 9 + index, 10 + index));
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 4);
  dataset.underlyingCandles.BTC = [
    candle(t0, 100, 102, 99, 101),
    candle(t0 + 60_000, 101, 103, 100, 102),
    candle(t0 + 120_000, 102, 104, 101, 103),
    candle(t0 + 180_000, 103, 105, 102, 104),
  ];
  const strategy = baseStrategy(t0, t0 + 3 * 60_000);
  strategy.rules = [{
    id: "bar-close-breakout",
    trigger: { type: "bar_close" },
    condition: {
      type: "compare",
      left: { type: "underlying", symbol: "BTC", field: "close" },
      operator: "gt",
      right: 100,
    },
    actions: [{
      type: "open_position",
      groupId: "next-minute-entry",
      legs: [{
        id: "long-call",
        side: "buy",
        contracts: 1,
        selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      }],
    }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.timestamp, t0 + 60_000);
  assert.equal(result.fills[0]?.price, 11);
});

test("partial close creates a closed trade for the closed quantity and retains the remainder", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = Array.from({ length: 5 }, (_, index) => candle(t0 + index * 60_000, 10 + index, 11 + index, 9 + index, 10 + index));
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 5);
  const strategy = baseStrategy(t0, t0 + 4 * 60_000);
  strategy.rules = [
    {
      id: "open-two",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{
        type: "open_position",
        groupId: "scale-out",
        legs: [{
          id: "long-call",
          side: "buy",
          contracts: 2,
          selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
        }],
      }],
    },
    {
      id: "close-one",
      trigger: { type: "time", at: "09:02", timezone: TZ, frequency: "once" },
      actions: [{ type: "close_position", groupId: "scale-out", contracts: 1, reason: "rule_exit" }],
    },
  ];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0]?.contracts, 1);
  assert.equal(result.openPositions.length, 1);
  assert.equal(result.openPositions[0]?.contracts, 1);
});

test("dated fee schedule switches the taker fee rate at its effective timestamp", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = Array.from({ length: 4 }, (_, index) => candle(t0 + index * 60_000, 10, 10, 10, 10));
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 4);
  const strategy = baseStrategy(t0, t0 + 3 * 60_000);
  strategy.feeSchedule = [
    { effectiveFrom: t0, takerNotionalFeeRate: 0.001, premiumCapRate: 0.9, gstRate: 0 },
    { effectiveFrom: t0 + 2 * 60_000, takerNotionalFeeRate: 0.002, premiumCapRate: 0.9, gstRate: 0 },
  ];
  strategy.rules = [
    {
      id: "entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{
        type: "open_position",
        groupId: "dated-fees",
        legs: [{
          id: "call",
          side: "buy",
          contracts: 1,
          selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
        }],
      }],
    },
    {
      id: "exit",
      trigger: { type: "time", at: "09:02", timezone: TZ, frequency: "once" },
      actions: [{ type: "close_position", groupId: "dated-fees", reason: "scheduled_exit" }],
    },
  ];

  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 2);
  assert.ok(Math.abs(result.fills[0]!.fee - 0.1) < 1e-12);
  assert.ok(Math.abs(result.fills[1]!.fee - 0.2) < 1e-12);
});

test("mark price triggers a stop but traded-price OHLC supplies the conservative fill proxy", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const optionBars = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 15, 9, 14),
    candle(t0 + 120_000, 14, 14, 14, 14),
  ];
  const markBars = [
    candle(t0, 10, 10, 10, 10),
    candle(t0 + 60_000, 10, 14, 10, 13),
    candle(t0 + 120_000, 13, 13, 13, 13),
  ];
  const dataset = baseDataset({ [call.symbol]: optionBars }, [call], 3);
  dataset.markCandles = { [call.symbol]: markBars };
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.rules = [{
    id: "open-short-with-mark-stop",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{
      type: "open_position",
      groupId: "mark-trigger",
      legs: [{
        id: "short-call",
        side: "sell",
        contracts: 1,
        selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
        risk: { stopLossPct: 0.3, triggerSource: "mark" },
      }],
    }],
  }];

  const result = new OptionsBacktester().run(dataset, strategy);
  const closingFill = result.fills.find((fill) => fill.action === "close");
  assert.equal(closingFill?.price, 15);
  assert.ok(result.warnings.some((warning) => warning.code === "MARK_TRIGGER_TRADE_FILL_PROXY"));
});

test("ATM straddle premium entry filter skips sessions above the configured premium threshold", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const put = instrument("P-BTC-100-181226", "put", 100);
  const optionBars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10));
  const putBars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 15));
  const dataset = baseDataset({ [call.symbol]: optionBars, [put.symbol]: putBars }, [call, put]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry-filtered-by-atm-premium",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    condition: {
      type: "compare",
      left: { type: "option_metric", field: "atm_straddle_premium", underlying: "BTC", priceSource: "traded" },
      operator: "lte",
      right: 20,
    },
    actions: [{ type: "open_position", groupId: "filtered", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }, {
      id: "put", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const engine = new OptionsBacktester();
  const skipped = engine.run(dataset, strategy);
  assert.equal(skipped.fills.length, 0);
  strategy.rules[0]!.condition = {
    type: "compare",
    left: { type: "option_metric", field: "atm_straddle_premium", underlying: "BTC", priceSource: "traded" },
    operator: "lte",
    right: 30,
  };
  const accepted = engine.run(dataset, strategy);
  assert.equal(accepted.fills.filter((fill) => fill.action === "open").length, 2);
});

test("underlying momentum filter uses only completed close-to-close candles", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const dataset = baseDataset({ [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)) }, [call]);
  dataset.underlyingCandles.BTC = [
    candle(t0, 100, 100, 100, 100),
    candle(t0 + 60_000, 100, 101, 100, 101),
    candle(t0 + 120_000, 103, 104, 102, 103),
    ...Array.from({ length: 7 }, (_, i) => candle(t0 + (i + 3) * 60_000, 103)),
  ];
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "momentum-entry",
    trigger: { type: "time", at: "09:02", timezone: TZ, frequency: "once" },
    condition: {
      type: "compare",
      left: { type: "underlying_change_pct", symbol: "BTC", lookbackMinutes: 1 },
      operator: "gte",
      right: 0.5,
    },
    actions: [{ type: "open_position", groupId: "momentum", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.filter((fill) => fill.action === "open").length, 1);
  assert.equal(result.fills[0]?.timestamp, t0 + 2 * 60_000);
});

test("position-closed rule can move remaining group legs' stop to their own entry premium", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const put = instrument("P-BTC-100-181226", "put", 100);
  const callBars = [
    candle(t0, 10),
    candle(t0 + 60_000, 10, 16, 9, 12),
    candle(t0 + 2 * 60_000, 12),
    candle(t0 + 3 * 60_000, 12),
    candle(t0 + 4 * 60_000, 12),
  ];
  const putBars = [
    candle(t0, 10),
    candle(t0 + 60_000, 10, 10, 8, 9),
    candle(t0 + 2 * 60_000, 11, 12, 9, 11),
    candle(t0 + 3 * 60_000, 11),
    candle(t0 + 4 * 60_000, 11),
  ];
  const dataset = baseDataset({ [call.symbol]: callBars, [put.symbol]: putBars }, [call, put], 5);
  const strategy = baseStrategy(t0, t0 + 4 * 60_000);
  strategy.rules = [
    {
      id: "entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{ type: "open_position", groupId: "straddle", legs: [
        { id: "call", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } }, risk: { stopLossPct: 0.5 } },
        { id: "put", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
      ] }],
    },
    {
      id: "move-other-leg-to-cost",
      trigger: { type: "position_closed" },
      condition: { type: "all", conditions: [
        { type: "compare", left: { type: "event", field: "closedGroupId" }, operator: "eq", right: "straddle" },
        { type: "compare", left: { type: "event", field: "closeReason" }, operator: "eq", right: "stop_loss" },
      ] },
      actions: [{ type: "move_group_stop_to_cost", groupId: "straddle", triggerSource: "traded" }],
    },
  ];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 2);
  assert.equal(result.trades[0]?.legId, "call");
  assert.equal(result.trades[1]?.legId, "put");
  assert.equal(result.trades[1]?.exitReason, "stop_loss");
  assert.ok(result.warnings.some((warning) => warning.code === "GROUP_LEGS_STOP_MOVED_TO_COST"));
});


test("custom weekday selection fires only on the configured local weekday", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const dataset = baseDataset({ [call.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)) }, [call]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "tuesday-only-entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "weekdays", weekdays: [2] },
    actions: [{ type: "open_position", groupId: "weekday", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const tuesday = new OptionsBacktester().run(dataset, strategy);
  assert.equal(tuesday.fills.filter((fill) => fill.action === "open").length, 1);
  strategy.rules[0]!.trigger = { type: "time", at: "09:00", timezone: TZ, frequency: "weekdays", weekdays: [1] };
  const monday = new OptionsBacktester().run(dataset, strategy);
  assert.equal(monday.fills.length, 0);
});

test("absolute option-premium stop and target values trigger without percentage conversion", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = [
    candle(t0, 100),
    candle(t0 + 60_000, 100, 121, 99, 118),
    candle(t0 + 2 * 60_000, 118),
  ];
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 3);
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.rules = [{
    id: "absolute-premium-target",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "premium-target", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      risk: { takeProfitPremium: 120 },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0]?.exitReason, "take_profit");
  assert.equal(result.trades[0]?.exitPrice, 120);
});

test("a short option can use a stop-loss above 100 percent of entry premium", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = [
    candle(t0, 100),
    candle(t0 + 60_000, 100, 260, 100, 250),
  ];
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 2);
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.rules = [{
    id: "wide-short-stop",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "short-call", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      risk: { stopLossPct: 1.5 },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0]?.exitReason, "stop_loss");
  assert.equal(result.trades[0]?.exitPrice, 250);
});

test("absolute option-premium stop-loss closes a long option at its configured premium", () => {
  const call = instrument("C-BTC-100-181226", "call", 100);
  const bars = [
    candle(t0, 100),
    candle(t0 + 60_000, 100, 105, 89, 94),
    candle(t0 + 2 * 60_000, 94),
  ];
  const dataset = baseDataset({ [call.symbol]: bars }, [call], 3);
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.rules = [{
    id: "absolute-premium-stop",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "premium-stop", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      risk: { stopLossPremium: 90 },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0]?.exitReason, "stop_loss");
  assert.equal(result.trades[0]?.exitPrice, 90);
});

test("carry_last_mark_and_warn falls back to mark candle when traded entry candle is missing", () => {
  const shortCall = instrument("C-BTC-100-181226", "call", 100);
  const longCall = instrument("C-BTC-110-181226", "call", 110);
  const dataset = baseDataset(
    {
      [shortCall.symbol]: [candle(t0, 50), candle(t0 + 60_000, 48)],
      [longCall.symbol]: [candle(t0 + 60_000, 20)],
    },
    [shortCall, longCall],
    3,
  );
  dataset.markCandles = {
    [shortCall.symbol]: [candle(t0, 50), candle(t0 + 60_000, 48)],
    [longCall.symbol]: [candle(t0, 22), candle(t0 + 60_000, 20)],
  };
  const strategy = baseStrategy(t0, t0 + 2 * 60_000);
  strategy.execution = { ...strategy.execution, missingOptionCandle: "carry_last_mark_and_warn" };
  strategy.rules = [
    {
      id: "entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
      actions: [{
        type: "open_position",
        groupId: "bear-call",
        legs: [
          { id: "short", side: "sell", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } } },
          { id: "long", side: "buy", contracts: 1, selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "otm", steps: 1 } } },
        ],
      }],
    },
    {
      id: "exit",
      trigger: { type: "time", at: "09:01", timezone: TZ, frequency: "once" },
      actions: [{ type: "close_position", groupId: "bear-call" }],
    },
  ];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades.length, 2);
  assert.ok(result.warnings.some((w) => w.code === "MARK_FALLBACK_ENTRY" && w.symbol === longCall.symbol));
});

test("nearest expiry selection does not need a later expiry's candles", () => {
  const nearExpiry = zonedDateTimeToEpoch("2026-12-16", "17:30", TZ);
  const farExpiry = zonedDateTimeToEpoch("2026-12-18", "17:30", TZ);
  const near = instrument("C-BTC-100-161226", "call", 100, nearExpiry);
  const far = instrument("C-BTC-100-181226", "call", 100, farExpiry);
  const dataset = baseDataset({
    [near.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
  }, [near, far]);
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "near", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, near.symbol);
});

test("ATM uses the nearest listed strike, not a farther contract that happened to trade", () => {
  const lower = instrument("C-BTC-44200-181226", "call", 44_200);
  const atm = instrument("C-BTC-44400-181226", "call", 44_400);
  const dataset = baseDataset({
    [lower.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 443.55)),
    [atm.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 420.1)),
  }, [lower, atm]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 44_355));
  const strategy = baseStrategy();
  strategy.execution = { ...strategy.execution, slippageBps: 3 };
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, atm.symbol);
  assert.equal(result.fills[0]?.price, 420.1);
  assert.notEqual(result.fills[0]?.price, 442);
  assert.notEqual(result.fills[0]?.price, 44_200);
});

test("BTC D1 ATM ignores a 100-step strike even when that contract has candles", () => {
  const dayExpiry = zonedDateTimeToEpoch("2026-12-15", "17:30", TZ);
  const lower = instrument("C-BTC-46200-151226", "call", 46_200, dayExpiry);
  const hundred = instrument("C-BTC-46300-151226", "call", 46_300, dayExpiry);
  const listed = instrument("C-BTC-46400-151226", "call", 46_400, dayExpiry);
  const bars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 480));
  const dataset = baseDataset({
    [lower.symbol]: bars,
    [hundred.symbol]: bars,
    [listed.symbol]: bars,
  }, [lower, hundred, listed]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 46_345));
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, listed.symbol);
});

test("ATM skips a 100-step catalog strike that is not in the candle database", () => {
  const lower = instrument("C-BTC-46200-181226", "call", 46_200);
  const ghost = instrument("C-BTC-46300-181226", "call", 46_300);
  const listed = instrument("C-BTC-46400-181226", "call", 46_400);
  const dataset = baseDataset({
    [lower.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 500)),
    [listed.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 480)),
  }, [lower, ghost, listed]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 46_345));
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, listed.symbol);
  assert.notEqual(result.fills[0]?.symbol, ghost.symbol);
});

test("ATM does not silently substitute a farther strike when the true ATM has no quote", () => {
  const lower = instrument("C-BTC-44200-181226", "call", 44_200);
  const atm = instrument("C-BTC-44400-181226", "call", 44_400);
  const dataset = baseDataset({
    [lower.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 443.55)),
    [atm.symbol]: [candle(t0 + 5 * 60_000, 420.1)],
  }, [lower, atm]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 44_355));
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "sell", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.length, 0);
  assert.ok(result.warnings.some((warning) => warning.code === "NO_MATCHING_OPTION"));
});

test("equal-distance ATM tie picks the higher listed strike instead of flooring", () => {
  const lower = instrument("C-BTC-44200-181226", "call", 44_200);
  const upper = instrument("C-BTC-44400-181226", "call", 44_400);
  const dataset = baseDataset({
    [lower.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
    [upper.symbol]: Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 10)),
  }, [lower, upper]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 44_300));
  const strategy = baseStrategy();
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "atm", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills[0]?.symbol, upper.symbol);
});

test("Delta 0.001 BTC lots charge the published notional fee, not a 1.0 multiplier", () => {
  const call: OptionInstrument = { ...instrument("C-BTC-44400-181226", "call", 44_400), contractMultiplier: 0.001, tickSize: 0.1 };
  const bars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, i < 5 ? 400 : 350));
  const dataset = baseDataset({ [call.symbol]: bars }, [call]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 90_000));
  const strategy = baseStrategy(t0, t0 + 9 * 60_000);
  strategy.feeModel = { notionalFeeRate: 0.0001, premiumCapRate: 0.035, gstRate: 0.18 };
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "lot", legs: [{
      id: "call", side: "buy", contracts: 1,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }, {
    id: "exit",
    trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "once" },
    actions: [{ type: "close_position", groupId: "lot" }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.trades[0]?.symbol, call.symbol);
  assert.equal(result.trades[0]?.entrySide, "buy");
  assert.equal(result.trades[0]?.exitSide, "sell");
  assert.ok(Math.abs(result.trades[0]!.grossPnl + 0.05) < 1e-12);
  assert.ok(Math.abs(result.totalFees - 0.02124) < 1e-9);
});

test("100 lot short uses 0.001 multiplier so a $95.9 premium move is $9.59 not $9590", () => {
  const call: OptionInstrument = { ...instrument("C-BTC-44400-181226", "call", 44_400), contractMultiplier: 0.001, tickSize: 0.1 };
  const bars = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, i < 5 ? 183.8 : 279.7));
  const dataset = baseDataset({ [call.symbol]: bars }, [call]);
  dataset.underlyingCandles.BTC = Array.from({ length: 10 }, (_, i) => candle(t0 + i * 60_000, 50_000));
  const strategy = baseStrategy(t0, t0 + 9 * 60_000);
  strategy.feeModel = { notionalFeeRate: 0.0001, premiumCapRate: 0.035, gstRate: 0.18 };
  strategy.rules = [{
    id: "entry",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{ type: "open_position", groupId: "lot", legs: [{
      id: "call", side: "sell", contracts: 100,
      selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
    }] }],
  }, {
    id: "exit",
    trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "once" },
    actions: [{ type: "close_position", groupId: "lot" }],
  }];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.ok(Math.abs(result.trades[0]!.grossPnl + 9.59) < 1e-9);
  assert.equal(result.trades[0]?.entrySide, "sell");
  assert.equal(result.trades[0]?.exitSide, "buy");
});

test("idle minutes between daily time rules still allow the next day's entry", () => {
  const day2 = t0 + 24 * 60 * 60_000;
  const call = instrument("C-BTC-100-181226", "call", 100);
  const minutes = 24 * 60 + 6;
  const bars = Array.from({ length: minutes }, (_, i) => candle(t0 + i * 60_000, 10));
  const dataset = baseDataset({ [call.symbol]: bars }, [call], minutes);
  const strategy = baseStrategy(t0, t0 + (minutes - 1) * 60_000);
  strategy.rules = [
    {
      id: "entry",
      trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "daily" },
      actions: [{ type: "open_position", groupId: "daily", legs: [{
        id: "call", side: "buy", contracts: 1,
        selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
      }] }],
    },
    {
      id: "exit",
      trigger: { type: "time", at: "09:05", timezone: TZ, frequency: "daily" },
      actions: [{ type: "close_position", groupId: "daily" }],
    },
  ];
  const result = new OptionsBacktester().run(dataset, strategy);
  assert.equal(result.fills.filter((fill) => fill.action === "open").length, 2);
  assert.equal(result.fills.filter((fill) => fill.timestamp === day2 && fill.action === "open").length, 1);
  assert.equal(result.totalTrades, 2);
});

// --- Position sizing and combined-premium stop-loss ---

function strangleRun(opts: {
  callBars: Candle[];
  putBars: Candle[];
  sizing?: import("../src/index").PositionSizing;
  groupRisk?: import("../src/index").GroupRiskControl;
  slippageBps?: number;
  feeModel?: import("../src/index").BacktestStrategy["feeModel"];
  callRisk?: import("../src/index").PremiumRiskControl;
  putRisk?: import("../src/index").PremiumRiskControl;
  minutes?: number;
}) {
  const call = instrument("C-BTC-110-181226", "call", 110);
  const put = instrument("P-BTC-90-181226", "put", 90);
  const minutes = opts.minutes ?? opts.callBars.length;
  const dataset = baseDataset({ [call.symbol]: opts.callBars, [put.symbol]: opts.putBars }, [call, put], minutes);
  const strategy = baseStrategy(t0, t0 + (minutes - 1) * 60_000);
  if (opts.slippageBps !== undefined) strategy.execution = { ...strategy.execution, slippageBps: opts.slippageBps };
  if (opts.feeModel) strategy.feeModel = opts.feeModel;
  strategy.rules = [{
    id: "open",
    trigger: { type: "time", at: "09:00", timezone: TZ, frequency: "once" },
    actions: [{
      type: "open_position",
      groupId: "strangle",
      ...(opts.sizing ? { sizing: opts.sizing } : {}),
      ...(opts.groupRisk ? { groupRisk: opts.groupRisk } : {}),
      legs: [
        { id: "call", side: "sell", contracts: 1, ...(opts.callRisk ? { risk: opts.callRisk } : {}), selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "fixed", value: 110 } } },
        { id: "put", side: "sell", contracts: 1, ...(opts.putRisk ? { risk: opts.putRisk } : {}), selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "fixed", value: 90 } } },
      ],
    }],
  }];
  return new OptionsBacktester().run(dataset, strategy);
}

const flat = (price: number, n = 4) => Array.from({ length: n }, (_, i) => candle(t0 + i * 60_000, price));
const openContracts = (result: ReturnType<typeof strangleRun>) =>
  Object.fromEntries(result.fills.filter((fill) => fill.action === "open").map((fill) => [fill.legId, fill.contracts]));

test("default sizing keeps the configured lots", () => {
  const result = strangleRun({ callBars: flat(10), putBars: flat(4), callRisk: { stopLossPct: 0.5 } });
  assert.deepEqual(openContracts(result), { call: 1, put: 1 });
});

test("risk % per leg sizes each leg so its own stop-loss risks the same share of equity", () => {
  // Equity 1000 × 1% = 10. Call: entry 10, 50% SL → 5 per contract → 2. Put: entry 4, 50% SL → 2 → 5.
  const result = strangleRun({
    callBars: flat(10), putBars: flat(4),
    sizing: { mode: "risk_per_leg", riskPct: 0.01 },
    callRisk: { stopLossPct: 0.5 }, putRisk: { stopLossPct: 0.5 },
  });
  assert.deepEqual(openContracts(result), { call: 2, put: 5 });
});

test("risk % per trade scales call and put together from their combined stop-loss", () => {
  // 3% of 1000 = 30. One set loses 5 (call) + 2 (put) = 7 at its stops → floor(30/7) = 4 of each.
  const result = strangleRun({
    callBars: flat(10), putBars: flat(4),
    sizing: { mode: "risk_per_trade", riskPct: 0.03 },
    callRisk: { stopLossPct: 0.5 }, putRisk: { stopLossPct: 0.5 },
  });
  assert.deepEqual(openContracts(result), { call: 4, put: 4 });
});

test("risk % per trade uses the combined-premium stop when one is set", () => {
  // Premium collected per set = 10 + 4 = 14; 100% stop → 14 per set; 30 / 14 → 2 of each. No leg stops needed.
  const result = strangleRun({
    callBars: flat(10), putBars: flat(4),
    sizing: { mode: "risk_per_trade", riskPct: 0.03 },
    groupRisk: { maxLossPctOfPremium: 1 },
  });
  assert.deepEqual(openContracts(result), { call: 2, put: 2 });
});

test("risk sizing skips the entry with a clear warning when a short leg has no stop-loss", () => {
  const result = strangleRun({
    callBars: flat(10), putBars: flat(4),
    sizing: { mode: "risk_per_leg", riskPct: 0.01 },
    callRisk: { stopLossPct: 0.5 },
  });
  assert.equal(result.fills.length, 0);
  const warning = result.warnings.find((item) => item.code === "SIZING_SKIPPED");
  assert.ok(warning);
  assert.match(warning.message, /leg put needs a stop-loss/);
});

test("risk sizing skips the entry when the budget is below one contract", () => {
  const result = strangleRun({
    callBars: flat(10), putBars: flat(4),
    sizing: { mode: "risk_per_leg", riskPct: 0.001 }, // budget 1 < 5 per call contract
    callRisk: { stopLossPct: 0.5 }, putRisk: { stopLossPct: 0.5 },
  });
  assert.equal(result.fills.length, 0);
  assert.ok(result.warnings.some((item) => item.code === "SIZING_SKIPPED" && /less than one contract/.test(item.message)));
});

test("combined-premium stop-loss closes both legs once the package loses that share of premium", () => {
  // Premium 10 + 10 = 20. A 50% stop = 10 loss. Call runs to 21 inside minute 1 → exit where the loss is 10, at 20, not at the close (21).
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 10, 21, 10, 21), candle(t0 + 120_000, 30), candle(t0 + 180_000, 30)];
  const result = strangleRun({ callBars, putBars: flat(10), groupRisk: { maxLossPctOfPremium: 0.5 } });
  assert.equal(result.totalTrades, 2);
  assert.ok(result.trades.every((trade) => trade.exitReason === "strategy_stop_loss" && trade.exitAt === t0 + 60_000));
  assert.equal(result.trades.find((trade) => trade.legId === "call")?.exitPrice, 20);
});

test("combined stop exits on a pump that returns to its start inside the candle, as live does", () => {
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 10, 25, 10, 10), candle(t0 + 120_000, 10), candle(t0 + 180_000, 10)];
  const result = strangleRun({ callBars, putBars: flat(10), groupRisk: { maxLossPctOfPremium: 0.5 } });
  assert.equal(result.totalTrades, 2);
  assert.ok(Math.abs(result.trades.reduce((sum, trade) => sum + trade.grossPnl, 0) + 10) < 1e-9);
});

test("combined stop does not add call and put highs that belong to opposite moves", () => {
  // Call high 18 comes with put low 4, put high 18 with call low 4: each way the loss is 2, never 16.
  const swing = (minute: number) => candle(t0 + minute * 60_000, 10, 18, 4, 10);
  const bars = [candle(t0, 10), swing(1), swing(2), candle(t0 + 180_000, 10)];
  const result = strangleRun({ callBars: bars, putBars: bars, groupRisk: { maxLoss: 5 } });
  assert.equal(result.totalTrades, 0);
});

test("combined stop fills at the open when the candle gaps past it", () => {
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 30, 32, 28, 29), candle(t0 + 120_000, 29), candle(t0 + 180_000, 29)];
  const result = strangleRun({ callBars, putBars: flat(10), groupRisk: { maxLoss: 10 } });
  assert.equal(result.trades.find((trade) => trade.legId === "call")?.exitPrice, 30);
});

test("combined target fills at its level, and the stop wins when one candle holds both", () => {
  const drop = [candle(t0, 10), candle(t0 + 60_000, 10, 10, 2, 9), candle(t0 + 120_000, 9), candle(t0 + 180_000, 9)];
  const target = strangleRun({ callBars: drop, putBars: flat(10), groupRisk: { maxProfit: 5 } });
  assert.equal(target.trades.find((trade) => trade.legId === "call")?.exitPrice, 5);
  assert.ok(target.trades.every((trade) => trade.exitReason === "strategy_take_profit"));

  const both = [candle(t0, 10), candle(t0 + 60_000, 10, 18, 2, 10), candle(t0 + 120_000, 10), candle(t0 + 180_000, 10)];
  const stop = strangleRun({ callBars: both, putBars: flat(10), groupRisk: { maxProfit: 5, maxLoss: 5 } });
  assert.ok(stop.trades.every((trade) => trade.exitReason === "strategy_stop_loss" && trade.ambiguousIntrabar));
  assert.ok(stop.warnings.some((warning) => warning.code === "AMBIGUOUS_INTRABAR_STOP_TARGET"));
});

test("combined trail exits when the close gives back a profit made inside the same candle", () => {
  // Best +8 at call 2, give back 3 → exit at call 5.
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 10, 10, 2, 9), candle(t0 + 120_000, 9), candle(t0 + 180_000, 9)];
  const result = strangleRun({ callBars, putBars: flat(10), groupRisk: { trailing: { activationProfit: 5, giveback: 3 } } });
  assert.equal(result.trades.find((trade) => trade.legId === "call")?.exitPrice, 5);
});

test("after a leg stop, the combined stop uses only that candle's close for the other legs", () => {
  // Call stops at 15 (−5). The put's high of 16 in that candle may have come first, so it must not count.
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 10, 20, 10, 18), candle(t0 + 120_000, 18), candle(t0 + 180_000, 18)];
  const putBars = [candle(t0, 10), candle(t0 + 60_000, 10, 16, 8, 8), candle(t0 + 120_000, 8), candle(t0 + 180_000, 8)];
  const result = strangleRun({ callBars, putBars, callRisk: { stopLossPct: 0.5 }, groupRisk: { maxLoss: 8 } });
  assert.deepEqual(result.trades.map((trade) => [trade.legId, trade.exitReason]), [["call", "stop_loss"]]);
});

test("combined-premium stop-loss stays open while the loss is below that share of premium", () => {
  const callBars = [candle(t0, 10), candle(t0 + 60_000, 10, 21, 10, 21), candle(t0 + 120_000, 21), candle(t0 + 180_000, 21)];
  const result = strangleRun({ callBars, putBars: flat(10), groupRisk: { maxLossPctOfPremium: 1 } }); // 100% = 20 loss
  assert.ok(!result.trades.some((trade) => trade.exitReason === "strategy_stop_loss"));
});

test("combined-premium stop scales with risk-sized contracts and keeps a tighter USD cap", async () => {
  const { resolveGroupRisk, sizePackage } = await import("../src/index");
  const legs = [
    { id: "call", side: "sell" as const, contracts: 1, entryPrice: 10, unitValue: 1 },
    { id: "put", side: "sell" as const, contracts: 1, entryPrice: 4, unitValue: 1 },
  ];
  assert.deepEqual(resolveGroupRisk({ maxLossPctOfPremium: 1 }, legs, [3, 3]), { maxLossPctOfPremium: 1, maxLoss: 42 });
  assert.equal(resolveGroupRisk({ maxLossPctOfPremium: 1, maxLoss: 20 }, legs, [3, 3])!.maxLoss, 20);
  // A long leg without a stop risks its whole premium.
  assert.deepEqual(sizePackage([{ id: "long", side: "buy", contracts: 1, entryPrice: 5, unitValue: 1 }], { mode: "risk_per_leg", riskPct: 0.02 }, undefined, 1000), [4]);
  assert.throws(() => strangleRun({ callBars: flat(10), putBars: flat(4), sizing: { mode: "risk_per_trade", riskPct: 2 } }), /riskPct/);
});

test("fees and slippage never move prices or the combined stop, and are deducted from the finished trade", () => {
  // CE 74 + PE 26 = 100; a 100% stop exits when the pair costs 200, whatever the costs are.
  const callBars = [candle(t0, 74), candle(t0 + 60_000, 74, 190, 74, 190), candle(t0 + 120_000, 190), candle(t0 + 180_000, 190)];
  const run = (slippageBps: number, notionalFeeRate: number) => strangleRun({
    callBars, putBars: flat(26), groupRisk: { maxLossPctOfPremium: 1 }, slippageBps, feeModel: { notionalFeeRate, premiumCapRate: 1, gstRate: 0 },
  });
  const free = run(0, 0);
  const costly = run(100, 0.01);
  const prices = (result: typeof free) => result.trades.map((trade) => [trade.legId, trade.entryPrice, trade.exitPrice, trade.exitAt]);
  assert.deepEqual(prices(free), [["call", 74, 174, t0 + 60_000], ["put", 26, 26, t0 + 60_000]]);
  assert.deepEqual(prices(costly), prices(free));
  assert.ok(costly.totalFees > 0);
  assert.ok(Math.abs(costly.totalSlippage! - 3) < 1e-9); // 1% of 100 in + 1% of 200 out
  assert.ok(Math.abs(costly.netPnl - (-100 - costly.totalFees - 3)) < 1e-9);
  const tradeNet = costly.trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  assert.ok(Math.abs(tradeNet - costly.netPnl) < 1e-9);
  assert.ok(Math.abs(costly.equityCurve.at(-1)!.equity - costly.endingEquity) < 1e-9);
});

test("a loss just under the combined stop stays open even when costs would push it over", () => {
  const callBars = [candle(t0, 74), candle(t0 + 60_000, 74, 173.9, 74, 173.9), candle(t0 + 120_000, 173.9), candle(t0 + 180_000, 173.9)];
  const result = strangleRun({ callBars, putBars: flat(26), groupRisk: { maxLossPctOfPremium: 1 }, slippageBps: 100, feeModel: { notionalFeeRate: 0.01, premiumCapRate: 1, gstRate: 0 } });
  assert.equal(result.totalTrades, 0);
});
