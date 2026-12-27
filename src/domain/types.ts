export type OptionRight = "call" | "put";
export type TradeSide = "buy" | "sell";
export type Liquidity = "maker" | "taker";
export type ExitReason =
  | "stop_loss"
  | "take_profit"
  | "trailing_stop"
  | "scheduled_exit"
  | "rule_exit"
  | "strategy_stop_loss"
  | "strategy_take_profit"
  | "expiry_settlement"
  | "liquidation"
  | "manual"
  | "data_end";

export interface Candle {
  /** UTC epoch milliseconds; timestamp is the candle's opening time. */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface OptionInstrument {
  id?: number;
  symbol: string;
  underlying: string;
  right: OptionRight;
  strike: number;
  expiryAt: number;
  contractMultiplier: number;
  tickSize: number;
  quoteCurrency: string;
  settlementCurrency?: string;
  settlementPrice?: number;
  settlementTime?: number;
  launchTime?: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  premiumFeeCapRate?: number;
  initialMarginRate?: number;
  maintenanceMarginRate?: number;
  raw?: Record<string, unknown>;
}

export interface MarketDataset {
  /** What the underlying candles are. Delta downloads use "futures". */
  underlyingPrice?: "futures";
  source: "delta" | "synthetic" | "custom";
  exchange: string;
  resolution: "1m";
  timezone: string;
  generatedAt?: string;
  range: { startAt: number; endAt: number };
  instruments: OptionInstrument[];
  /** Traded-price OHLC candles, indexed by option product symbol. */
  optionCandles: Record<string, Candle[]>;
  /** Fair-mark OHLC candles, indexed by option product symbol. */
  markCandles?: Record<string, Candle[]>;
  /** Underlying index OHLC candles, indexed by underlying symbol (BTC, ETH...). */
  underlyingCandles: Record<string, Candle[]>;
  /** Optional quality metadata populated by the downloader. */
  dataQuality?: DatasetQuality;
}

export interface DatasetQuality {
  missingMinuteCount?: Record<string, number>;
  duplicateCount?: Record<string, number>;
  invalidCandleCount?: Record<string, number>;
  zeroVolumeCount?: Record<string, number>;
  notes?: string[];
}

export type ExpirySelector =
  | { kind: "nearest" }
  | { kind: "second_nearest" }
  | { kind: "exact"; date: string }
  | { kind: "at_least_days"; days: number };

export type StrikeSelector =
  | { kind: "atm" }
  | { kind: "otm"; steps?: number }
  | { kind: "itm"; steps?: number }
  | { kind: "offset"; steps: number }
  | { kind: "fixed"; value: number }
  | { kind: "premium"; target: number; maxDifference?: number };

export interface OptionContractSelector {
  underlying: string;
  right: OptionRight;
  expiry: ExpirySelector;
  strike: StrikeSelector;
}

export interface PremiumRiskControl {
  /** Percentage is expressed as 0.25 for 25%, not 25. */
  stopLossPct?: number;
  takeProfitPct?: number;
  stopLossPremium?: number;
  takeProfitPremium?: number;
  trailingStopPct?: number;
  trailingActivationPct?: number;
  triggerSource?: "traded" | "mark";
}

export interface OptionLegDefinition {
  id: string;
  side: TradeSide;
  contracts: number;
  selector: OptionContractSelector;
  risk?: PremiumRiskControl;
  liquidity?: Liquidity;
}

export interface GroupRiskControl {
  /** Net group P&L thresholds in account currency. */
  maxLoss?: number;
  maxProfit?: number;
  trailing?: { activationProfit: number; giveback: number };
  /**
   * Combined-premium stop: close every leg when the group's net loss reaches this share of the
   * net premium at entry (1 = 100%). Resolved to a currency maxLoss when the package opens.
   */
  maxLossPctOfPremium?: number;
}

/**
 * How many contracts each leg gets. "lots" (default) uses each leg's `contracts`.
 * Risk modes size from current equity × riskPct (0.01 = 1%) and the stop distance:
 * - risk_per_leg: each leg on its own, so a leg's stop-loss loses about riskPct of equity.
 * - risk_per_trade: legs scale together (keeping their `contracts` ratio) so the whole package
 *   at its stops (combined-premium stop if set, else every leg's stop) loses about riskPct.
 */
export type PositionSizing =
  | { mode: "lots" }
  | { mode: "risk_per_leg"; riskPct: number }
  | { mode: "risk_per_trade"; riskPct: number };

export interface OpenPositionAction {
  type: "open_position";
  groupId: string;
  legs: OptionLegDefinition[];
  groupRisk?: GroupRiskControl;
  sizing?: PositionSizing;
}

export interface ClosePositionAction {
  type: "close_position";
  groupId?: string;
  legId?: string;
  contracts?: number;
  reason?: ExitReason;
  liquidity?: Liquidity;
}

export interface SetVariableAction {
  type: "set_variable";
  name: string;
  value: Operand;
}

export interface IncrementVariableAction {
  type: "increment_variable";
  name: string;
  by?: number | Operand;
}

export interface ScheduleAction {
  type: "schedule";
  delayMinutes: number;
  actions: StrategyAction[];
}

/** Move the remaining legs in a group to a premium stop equal to their own entry price. */
export interface MoveGroupStopToCostAction {
  type: "move_group_stop_to_cost";
  groupId: string;
  /** Optional leg to leave untouched. Useful when a closed leg triggered the adjustment. */
  exceptLegId?: string;
  triggerSource?: "traded" | "mark";
}

export type StrategyAction =
  | OpenPositionAction
  | ClosePositionAction
  | SetVariableAction
  | IncrementVariableAction
  | ScheduleAction
  | MoveGroupStopToCostAction;

export type Operand =
  | number
  | string
  | boolean
  | { type: "underlying"; symbol: string; field: "open" | "high" | "low" | "close" }
  | { type: "portfolio"; field: "realizedPnl" | "unrealizedPnl" | "netPnl" | "equity" | "openPositionCount" }
  | { type: "position"; field: "unrealizedPnl" | "averagePremium" | "contracts" | "markPremium" | "tradedPremium"; groupId?: string; legId?: string }
  | { type: "variable"; name: string }
  | { type: "clock"; field: "hour" | "minute" | "weekday" }
  /** Close-to-close underlying percentage change over completed one-minute bars. */
  | { type: "underlying_change_pct"; symbol: string; lookbackMinutes: number }
  /** Combined ATM call + put premium for the nearest common expiry/strike. */
  | { type: "option_metric"; field: "atm_straddle_premium"; underlying: string; priceSource?: "traded" | "mark" }
  | { type: "event"; field: "closeReason" | "closedGroupId" | "closedLegId" };

export type Condition =
  | { type: "all"; conditions: Condition[] }
  | { type: "any"; conditions: Condition[] }
  | { type: "not"; condition: Condition }
  | { type: "compare"; left: Operand; operator: "eq" | "neq" | "gt" | "gte" | "lt" | "lte"; right: Operand };

export type RuleTrigger =
  | { type: "time"; at: string; timezone: string; frequency: "once" | "daily" | "weekdays"; weekdays?: number[] }
  | { type: "bar_close" }
  | { type: "position_closed" };

export interface StrategyRule {
  id: string;
  trigger: RuleTrigger;
  condition?: Condition;
  actions: StrategyAction[];
  priority?: number;
}

export interface PortfolioRiskControls {
  maxLoss?: number;
  maxProfit?: number;
  trailing?: {
    activationProfit: number;
    giveback: number;
  };
}

export interface BacktestStrategy {
  id: string;
  name: string;
  timezone: string;
  startAt: number;
  endAt: number;
  startingCapital: number;
  currency: string;
  feeModel?: {
    notionalFeeRate?: number;
    premiumCapRate?: number;
    gstRate?: number;
  };
  /** Optional historical fee schedule. Entries are effective from UTC epoch milliseconds. */
  feeSchedule?: Array<{
    effectiveFrom: number;
    makerNotionalFeeRate?: number;
    takerNotionalFeeRate?: number;
    premiumCapRate?: number;
    gstRate?: number;
  }>;
  execution?: {
    slippageBps?: number;
    stopAndTargetConflict?: "stop_first" | "target_first";
    missingOptionCandle?: "reject_entry_and_warn" | "carry_last_mark_and_warn";
    defaultLiquidity?: Liquidity;
  };
  margin?: {
    enabled?: boolean;
    quoteToAccountFx?: number;
    maxMarginUtilization?: number;
    shortInitialMarginRate?: number;
    shortMaintenanceMarginRate?: number;
    liquidationPenaltyRate?: number;
  };
  risk?: PortfolioRiskControls;
  rules: StrategyRule[];
  maxOpenGroups?: number;
  maxEntriesPerDay?: number;
}

export interface Fill {
  id: string;
  timestamp: number;
  symbol: string;
  groupId: string;
  legId: string;
  side: TradeSide;
  action: "open" | "close";
  contracts: number;
  price: number;
  spotPrice: number;
  liquidity: Liquidity;
  fee: number;
  /** Slippage cost in account currency; `price` does not include it. */
  slippage?: number;
  feeBreakdown: {
    notional: number;
    premiumValue: number;
    baseFee: number;
    gst: number;
    liquidationPenalty: number;
  };
  reason?: ExitReason;
}

export interface ClosedTrade {
  id: string;
  groupId: string;
  legId: string;
  symbol: string;
  side: TradeSide;
  contracts: number;
  entryAt: number;
  exitAt: number;
  entrySide: TradeSide;
  exitSide: TradeSide;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  entryFee: number;
  exitFee: number;
  /** Entry + exit slippage cost in account currency; deducted from netPnl only. */
  slippage?: number;
  netPnl: number;
  exitReason: ExitReason;
  ambiguousIntrabar?: boolean;
  liquidationPenalty?: number;
}

export interface EquityPoint {
  timestamp: number;
  balance: number;
  realizedPnl: number;
  unrealizedPnl: number;
  fees: number;
  netPnl: number;
  equity: number;
  usedMargin: number;
}

export interface BacktestWarning {
  code: string;
  message: string;
  timestamp?: number;
  symbol?: string;
}

/** Entries that were due but not opened, grouped by warning code. */
export interface SkippedEntries {
  code: string;
  count: number;
  /** First occurrence, with its actual numbers. */
  example: string;
  exampleAt?: number;
}

export interface BacktestResult {
  strategyId: string;
  strategyName: string;
  source: MarketDataset["source"];
  startedAt: number;
  endedAt: number;
  startingCapital: number;
  endingEquity: number;
  realizedGrossPnl: number;
  unrealizedPnl: number;
  totalFees: number;
  totalSlippage?: number;
  netPnl: number;
  returnPct: number;
  maxDrawdown: number;
  winRate: number;
  profitFactor: number;
  totalTrades: number;
  fills: Fill[];
  trades: ClosedTrade[];
  equityCurve: EquityPoint[];
  warnings: BacktestWarning[];
  skippedEntries: SkippedEntries[];
  openPositions: BacktestPosition[];
  dataQuality?: DatasetQuality;
  assumptions: string[];
}

export interface BacktestPosition {
  id: string;
  groupId: string;
  legId: string;
  instrument: OptionInstrument;
  side: TradeSide;
  contracts: number;
  entryAt: number;
  entryPrice: number;
  entrySpotPrice: number;
  entryFeeRemaining: number;
  entrySlippageRemaining?: number;
  risk: PremiumRiskControl;
  groupRisk?: GroupRiskControl;
  liquidity: Liquidity;
  bestFavourablePremium: number;
  latestPremium: number;
  latestMarkPremium?: number;
  latestSpotPrice: number;
}
