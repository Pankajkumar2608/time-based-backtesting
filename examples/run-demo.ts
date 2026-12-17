import { OptionsBacktester } from "../src/engine/options-backtester";
import type { Candle, MarketDataset, OptionInstrument, BacktestStrategy } from "../src/domain/types";
import { zonedDateTimeToEpoch } from "../src/utils/time";

const timezone = "Asia/Kolkata";
const start = zonedDateTimeToEpoch("2026-12-15", "09:00", timezone);
const expiry = zonedDateTimeToEpoch("2026-12-18", "17:30", timezone);
const minute = 60_000;

function makeCandle(timestamp: number, open: number, high: number, low: number, close: number): Candle {
  return { timestamp, open, high, low, close, volume: 100 };
}

const call: OptionInstrument = {
  symbol: "C-BTC-100000-181226",
  underlying: "BTC",
  right: "call",
  strike: 100_000,
  expiryAt: expiry,
  contractMultiplier: 0.001,
  tickSize: 0.1,
  quoteCurrency: "USD",
  makerFeeRate: 0.0001,
  takerFeeRate: 0.0001,
  initialMarginRate: 0.005,
  maintenanceMarginRate: 0.0025,
};
const put: OptionInstrument = {
  ...call,
  symbol: "P-BTC-100000-181226",
  right: "put",
};
const underlyingCandles: Candle[] = [];
const callCandles: Candle[] = [];
const putCandles: Candle[] = [];
const callMarks: Candle[] = [];
const putMarks: Candle[] = [];

for (let index = 0; index < 12; index += 1) {
  const timestamp = start + index * minute;
  const spot = 100_000 + index * 12;
  const callPrice = 720 - index * 20;
  const putPrice = 690 - index * 18;
  underlyingCandles.push(makeCandle(timestamp, spot, spot + 20, spot - 20, spot));
  callCandles.push(makeCandle(timestamp, callPrice, callPrice + 8, callPrice - 8, callPrice));
  putCandles.push(makeCandle(timestamp, putPrice, putPrice + 8, putPrice - 8, putPrice));
  callMarks.push(makeCandle(timestamp, callPrice, callPrice + 5, callPrice - 5, callPrice));
  putMarks.push(makeCandle(timestamp, putPrice, putPrice + 5, putPrice - 5, putPrice));
}

const dataset: MarketDataset = {
  source: "synthetic",
  exchange: "demo-fixture-not-live-market-data",
  resolution: "1m",
  timezone,
  range: { startAt: start, endAt: start + 11 * minute },
  instruments: [call, put],
  optionCandles: { [call.symbol]: callCandles, [put.symbol]: putCandles },
  markCandles: { [call.symbol]: callMarks, [put.symbol]: putMarks },
  underlyingCandles: { BTC: underlyingCandles },
  dataQuality: {
    notes: ["Synthetic demonstration data. Not Delta historical prices and not evidence of strategy profitability."],
  },
};

const strategy: BacktestStrategy = {
  id: "demo-time-driven-short-straddle",
  name: "Demo: scheduled BTC short straddle",
  timezone,
  startAt: start,
  endAt: start + 11 * minute,
  startingCapital: 10_000,
  currency: "USD",
  execution: { slippageBps: 0, stopAndTargetConflict: "stop_first", defaultLiquidity: "taker" },
  margin: { enabled: true, quoteToAccountFx: 1, maxMarginUtilization: 0.8 },
  rules: [
    {
      id: "enter-at-0900",
      trigger: { type: "time", at: "09:00", timezone, frequency: "once" },
      actions: [{
        type: "open_position",
        groupId: "demo-straddle",
        groupRisk: { maxLoss: 500, maxProfit: 1000 },
        legs: [
          {
            id: "short-call",
            side: "sell",
            contracts: 1,
            selector: { underlying: "BTC", right: "call", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
            risk: { stopLossPct: 0.4, takeProfitPct: 0.5, triggerSource: "mark" },
          },
          {
            id: "short-put",
            side: "sell",
            contracts: 1,
            selector: { underlying: "BTC", right: "put", expiry: { kind: "nearest" }, strike: { kind: "atm" } },
            risk: { stopLossPct: 0.4, takeProfitPct: 0.5, triggerSource: "mark" },
          },
        ],
      }],
    },
    {
      id: "exit-at-0910",
      trigger: { type: "time", at: "09:10", timezone, frequency: "once" },
      actions: [{ type: "close_position", groupId: "demo-straddle", reason: "scheduled_exit" }],
    },
  ],
};

const result = new OptionsBacktester().run(dataset, strategy);
console.log("Synthetic event-driven options backtest demo (not live market data)");
console.log(`Trades: ${result.totalTrades}`);
console.log(`Fills: ${result.fills.length}`);
console.log(`Net P&L: ${result.netPnl.toFixed(4)} ${strategy.currency}`);
console.log(`Fees: ${result.totalFees.toFixed(4)} ${strategy.currency}`);
console.log(`Warnings: ${result.warnings.length}`);
for (const warning of result.warnings) console.log(`[${warning.code}] ${warning.message}`);
