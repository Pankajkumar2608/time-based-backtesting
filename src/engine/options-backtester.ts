import { MarketDataBook } from "../data/market-data";
import { settlementSeries } from "../data/series-names";
import { calculateDeltaIndiaOptionFee } from "../exchange/delta-fees";
import { onStrikeGrid, roundToStrikeGrid, strikeStep } from "../exchange/delta-india-strikes";
import { localClockParts } from "../utils/time";
import { AT_OPEN, combinedExit, pickPrice, type CandlePick, type CombinedExitResult } from "./combined-exit";
import type {
  BacktestPosition,
  BacktestResult,
  BacktestStrategy,
  BacktestWarning,
  Candle,
  ClosedTrade,
  EquityPoint,
  ExitReason,
  Fill,
  Liquidity,
  MarketDataset,
  Operand,
  GroupRiskControl,
  OptionInstrument,
  OptionLegDefinition,
  PositionSizing,
  SkippedEntries,
  PortfolioRiskControls,
  PremiumRiskControl,
  RuleTrigger,
  StrategyAction,
  StrategyRule,
} from "../domain/types";

const MINUTE_MS = 60_000;
// Data holes up to this long are handled silently; longer ones change results enough to report.
const TOLERATED_GAP_MINUTES = 5;

type Scalar = number | string | boolean | undefined;

interface EvaluationContext {
  timestamp: number;
  market: MarketDataBook;
  currentUnderlyingCandles: Map<string, Candle>;
  positions: BacktestPosition[];
  variables: Map<string, Scalar>;
  event?: { closeReason: ExitReason; closedGroupId: string; closedLegId: string };
  realizedGrossPnl: number;
  totalFees: number;
  totalSlippage: number;
  startingCapital: number;
  quoteToAccountFx: number;
  timezone: string;
  phase: "open" | "close";
}

interface PendingActions {
  at: number;
  actions: StrategyAction[];
  ruleId: string;
}

interface RiskTrigger {
  positionId: string;
  reason: ExitReason;
  triggerPrice: number;
  ambiguous: boolean;
  triggerSource: "traded" | "mark";
}

// Warnings that mean a due entry was not opened.
const ENTRY_SKIP_CODES = new Set([
  "MISSED_SCHEDULED_ENTRY",
  "MISSING_UNDERLYING_PRICE",
  "NO_MATCHING_OPTION",
  "NO_COMMON_EXPIRY",
  "MISSING_OPTION_CANDLE",
  "SIZING_SKIPPED",
  "MARGIN_LIMIT_REJECTED",
]);

interface SimulationState {
  positions: BacktestPosition[];
  fills: Fill[];
  trades: ClosedTrade[];
  equityCurve: EquityPoint[];
  warnings: BacktestWarning[];
  warningKeys: Set<string>;
  skippedEntries: Map<string, SkippedEntries>;
  variables: Map<string, Scalar>;
  pending: PendingActions[];
  firedRules: Set<string>;
  lastOptionCloses: Map<string, number>;
  latestUnderlyingCloses: Map<string, number>;
  entryCountByDate: Map<string, number>;
  nextId: number;
  realizedGrossPnl: number;
  totalFees: number;
  totalSlippage: number;
  highestNetPnl: number;
  warnedMissingOption: Set<string>;
  tradingHalted: boolean;
  liquidationQueued: boolean;
  highestGroupPnl: Map<string, number>;
  groupRealizedBaseline: Map<string, number>;
  groupRealized: Map<string, number>;
  now: number;
}

export class OptionsBacktester {
  run(dataset: MarketDataset | MarketDataBook, strategy: BacktestStrategy): BacktestResult {
    validateStrategy(strategy);
    const market = dataset instanceof MarketDataBook ? dataset : new MarketDataBook(dataset);
    const meta = market.dataset;
    const state: SimulationState = {
      positions: [],
      fills: [],
      trades: [],
      equityCurve: [],
      warnings: [],
      warningKeys: new Set(),
      skippedEntries: new Map(),
      variables: new Map(),
      pending: [],
      firedRules: new Set(),
      lastOptionCloses: new Map(),
      latestUnderlyingCloses: new Map(),
      entryCountByDate: new Map(),
      nextId: 1,
      realizedGrossPnl: 0,
      totalFees: 0,
      totalSlippage: 0,
      highestNetPnl: 0,
      warnedMissingOption: new Set(),
      tradingHalted: false,
      liquidationQueued: false,
      highestGroupPnl: new Map(),
      groupRealizedBaseline: new Map(),
      groupRealized: new Map(),
      now: strategy.startAt,
    };

    const underlyings = [...new Set(strategy.rules.flatMap((rule) => collectActionUnderlyings(rule.actions)))];
    const timeline = market.timestamps(strategy.startAt, strategy.endAt, underlyings.length ? underlyings : undefined);
    if (!timeline.length) {
      throw new Error("No futures candles exist in the requested backtest range");
    }
    if (timeline[0]! > strategy.startAt + TOLERATED_GAP_MINUTES * MINUTE_MS) {
      const lagMinutes = Math.round((timeline[0]! - strategy.startAt) / MINUTE_MS);
      const start = localClockParts(strategy.startAt, strategy.timezone);
      const first = localClockParts(timeline[0]!, strategy.timezone);
      state.warnings.push({
        code: "DATA_START_GAP",
        message: `First underlying candle is ${lagMinutes} minute(s) after the requested start (${start.date} ${padClock(start.hour)}:${padClock(start.minute)} → ${first.date} ${padClock(first.hour)}:${padClock(first.minute)} ${strategy.timezone}).`,
      });
    }

    const timeRules = strategy.rules
      .filter((rule) => rule.trigger.type === "time")
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    const canSkipIdle = timeRules.length > 0 && !strategy.rules.some((rule) => rule.trigger.type === "bar_close");
    const fireTimes = canSkipIdle ? scheduledFireTimes(timeline, timeRules) : undefined;

    let previousTimestamp: number | undefined;
    for (const timestamp of timeline) {
      // Scheduled times that fell inside a hole in the underlying candles.
      const missed = previousTimestamp === undefined ? [] : missedSchedules(previousTimestamp, timestamp, timeRules);
      previousTimestamp = timestamp;
      if (
        fireTimes
        && !missed.length
        && state.positions.length === 0
        && state.pending.length === 0
        && !fireTimes.has(timestamp)
      ) {
        continue;
      }
      state.now = timestamp;
      const currentUnderlyingCandles = new Map<string, Candle>();
      for (const symbol of market.allUnderlyingSymbols()) {
        const candle = market.candle("underlying", symbol, timestamp);
        if (candle) {
          currentUnderlyingCandles.set(symbol, candle);
          state.latestUnderlyingCloses.set(symbol, candle.close);
        }
      }

      this.settleExpiredPositions(timestamp, market, strategy, state);
      this.executePendingActions(timestamp, market, strategy, state, currentUnderlyingCandles);
      this.handleMissedSchedules(missed, timestamp, market, strategy, state, currentUnderlyingCandles);
      this.fireTimeRules(timestamp, market, strategy, state, currentUnderlyingCandles);
      const tradesBeforeRisk = state.trades.length;
      this.processIntrabarRisk(timestamp, market, strategy, state, currentUnderlyingCandles);
      this.refreshPositionMarks(timestamp, market, strategy, state);
      this.applyCombinedRisk(timestamp, market, strategy, state, currentUnderlyingCandles, tradesBeforeRisk);
      this.checkMaintenanceMargin(timestamp, strategy, state);
      this.recordEquity(timestamp, strategy, state);
      this.fireBarCloseRules(timestamp + MINUTE_MS, market, strategy, state, currentUnderlyingCandles);
    }

    const endingEquity = this.calculateEquity(strategy, state);
    const unrealizedPnl = this.calculateUnrealizedPnl(state.positions, strategy.margin?.quoteToAccountFx ?? 1);
    const netPnl = endingEquity - strategy.startingCapital;
    const winners = state.trades.filter((trade) => trade.netPnl > 0).length;
    const grossWinners = state.trades.filter((trade) => trade.netPnl > 0).reduce((sum, trade) => sum + trade.netPnl, 0);
    const grossLosers = Math.abs(state.trades.filter((trade) => trade.netPnl < 0).reduce((sum, trade) => sum + trade.netPnl, 0));
    const maxDrawdown = this.calculateMaxDrawdown(strategy.startingCapital, state.equityCurve);

    if (state.positions.length) {
      state.warnings.push({
        code: "OPEN_POSITIONS_AT_DATA_END",
        message: `${state.positions.length} position lot(s) remain open at the end of the dataset. They are marked to market, not force-closed with a fabricated fill.`,
        timestamp: strategy.endAt,
      });
    }

    return {
      strategyId: strategy.id,
      strategyName: strategy.name,
      source: meta.source,
      startedAt: strategy.startAt,
      endedAt: Math.min(strategy.endAt, timeline[timeline.length - 1]! + MINUTE_MS),
      startingCapital: strategy.startingCapital,
      endingEquity,
      realizedGrossPnl: state.realizedGrossPnl,
      unrealizedPnl,
      totalFees: state.totalFees,
      totalSlippage: state.totalSlippage,
      netPnl,
      returnPct: strategy.startingCapital === 0 ? 0 : (netPnl / strategy.startingCapital) * 100,
      maxDrawdown,
      winRate: state.trades.length === 0 ? 0 : (winners / state.trades.length) * 100,
      profitFactor: grossLosers === 0 ? (grossWinners > 0 ? Infinity : 0) : grossWinners / grossLosers,
      totalTrades: state.trades.length,
      fills: state.fills,
      trades: state.trades,
      equityCurve: state.equityCurve,
      warnings: state.warnings,
      skippedEntries: [...state.skippedEntries.values()].sort((a, b) => b.count - a.count),
      openPositions: state.positions.map((position) => ({ ...position, instrument: { ...position.instrument }, risk: { ...position.risk } })),
      dataQuality: meta.dataQuality,
      assumptions: this.assumptions(meta, strategy),
    };
  }

  private fireTimeRules(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    const rules = strategy.rules
      .filter((rule) => rule.trigger.type === "time")
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

    for (const rule of rules) {
      const trigger = rule.trigger as Extract<RuleTrigger, { type: "time" }>;
      const local = localClockParts(timestamp, trigger.timezone);
      if (!matchesSchedule(trigger, local)) continue;
      const fireKey = trigger.frequency === "once" ? rule.id : `${rule.id}:${local.date}`;
      if (state.firedRules.has(fireKey)) continue;
      const context = this.context(timestamp, market, strategy, state, candles, undefined, "open");
      if (rule.condition && !evaluateCondition(rule.condition, context)) continue;
      state.firedRules.add(fireKey);
      this.executeActions(rule.actions, timestamp, market, strategy, state, candles, rule.id);
    }
  }

  // A rule whose minute is missing runs at the next candle. Past the tolerance, exits still run but entries are skipped.
  private handleMissedSchedules(
    missed: Array<{ rule: StrategyRule; scheduledAt: number }>,
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    for (const { rule, scheduledAt } of missed) {
      const trigger = rule.trigger as Extract<RuleTrigger, { type: "time" }>;
      const local = localClockParts(scheduledAt, trigger.timezone);
      const fireKey = trigger.frequency === "once" ? rule.id : `${rule.id}:${local.date}`;
      if (state.firedRules.has(fireKey)) continue;
      const when = `${local.date} ${padClock(local.hour)}:${padClock(local.minute)}`;
      const late = timestamp - scheduledAt > TOLERATED_GAP_MINUTES * MINUTE_MS;
      const exitOnly = rule.actions.every((action) => action.type === "close_position");
      if (late && !exitOnly) {
        this.warn(state, "MISSED_SCHEDULED_ENTRY", `No futures candle at ${when}; rule ${rule.id} did not run.`, scheduledAt);
        continue;
      }
      const context = this.context(timestamp, market, strategy, state, candles, undefined, "open");
      if (rule.condition && !evaluateCondition(rule.condition, context)) continue;
      state.firedRules.add(fireKey);
      if (exitOnly && !state.positions.length) continue;
      if (late) {
        this.warn(state, "LATE_SCHEDULED_EXIT", `No futures candle at ${when}; rule ${rule.id} ran at the next available minute.`, timestamp);
      }
      this.executeActions(rule.actions, timestamp, market, strategy, state, candles, rule.id);
    }
  }

  private fireBarCloseRules(
    closeTimestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    const rules = strategy.rules
      .filter((rule) => rule.trigger.type === "bar_close")
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    for (const rule of rules) {
      const context = this.context(closeTimestamp, market, strategy, state, candles, undefined, "close");
      if (rule.condition && !evaluateCondition(rule.condition, context)) continue;
      state.pending.push({ at: closeTimestamp, actions: rule.actions, ruleId: rule.id });
    }
  }

  private firePositionClosedRules(
    timestamp: number,
    event: NonNullable<EvaluationContext["event"]>,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    const rules = strategy.rules
      .filter((rule) => rule.trigger.type === "position_closed")
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    for (const rule of rules) {
      const context = this.context(timestamp, market, strategy, state, candles, event);
      if (rule.condition && !evaluateCondition(rule.condition, context)) continue;
      state.pending.push({ at: timestamp + MINUTE_MS, actions: rule.actions, ruleId: rule.id });
    }
  }

  private executePendingActions(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    const due = state.pending.filter((item) => item.at <= timestamp);
    state.pending = state.pending.filter((item) => item.at > timestamp);
    for (const pending of due) {
      this.executeActions(pending.actions, timestamp, market, strategy, state, candles, pending.ruleId);
    }
  }

  private executeActions(
    actions: StrategyAction[],
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    ruleId: string,
  ): void {
    for (const action of actions) {
      switch (action.type) {
        case "open_position":
          this.openPosition(action.groupId, action.legs, action.groupRisk, timestamp, market, strategy, state, candles, ruleId, action.sizing);
          break;
        case "close_position":
          this.closeMatchingPositions(action, timestamp, market, strategy, state, candles);
          break;
        case "set_variable": {
          const context = this.context(timestamp, market, strategy, state, candles);
          state.variables.set(action.name, resolveOperand(action.value, context));
          break;
        }
        case "increment_variable": {
          const current = state.variables.get(action.name);
          const numeric = typeof current === "number" ? current : 0;
          const increment = typeof action.by === "object" && action.by !== null
            ? resolveOperand(action.by, this.context(timestamp, market, strategy, state, candles))
            : action.by ?? 1;
          if (typeof increment !== "number" || !Number.isFinite(increment)) {
            throw new TypeError(`increment_variable ${action.name} requires a numeric increment`);
          }
          state.variables.set(action.name, numeric + increment);
          break;
        }
        case "schedule":
          if (!Number.isInteger(action.delayMinutes) || action.delayMinutes < 1) {
            throw new Error("Scheduled actions require delayMinutes >= 1");
          }
          state.pending.push({ at: timestamp + action.delayMinutes * MINUTE_MS, actions: action.actions, ruleId: `${ruleId}:delayed` });
          break;
        case "move_group_stop_to_cost": {
          const matching = state.positions.filter((position) =>
            position.groupId === action.groupId && position.legId !== action.exceptLegId,
          );
          for (const position of matching) {
            position.risk = {
              ...position.risk,
              stopLossPremium: position.entryPrice,
              triggerSource: action.triggerSource ?? position.risk.triggerSource ?? "traded",
            };
          }
          if (matching.length) {
            this.warn(state, "GROUP_LEGS_STOP_MOVED_TO_COST", `Moved ${matching.length} remaining leg(s) in ${action.groupId} to their individual entry premiums.`, timestamp);
          }
          break;
        }
      }
    }
  }

  private openPosition(
    groupId: string,
    legDefinitions: OptionLegDefinition[],
    groupRisk: GroupRiskControl | undefined,
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    ruleId: string,
    sizing?: PositionSizing,
  ): void {
    if (state.tradingHalted) return;
    validateGroupRisk(groupRisk, groupId);
    validateSizing(sizing, groupId);
    if (!legDefinitions.length) throw new Error(`Rule ${ruleId} tried to open an empty position group`);
    if (strategy.maxOpenGroups !== undefined) {
      const openGroups = new Set(state.positions.map((position) => position.groupId));
      if (!openGroups.has(groupId) && openGroups.size >= strategy.maxOpenGroups) return;
    }
    const firstUnderlying = legDefinitions[0]!.selector.underlying;
    const sessionDate = localClockParts(timestamp, strategy.timezone).date;
    const count = state.entryCountByDate.get(sessionDate) ?? 0;
    if (strategy.maxEntriesPerDay !== undefined && count >= strategy.maxEntriesPerDay) return;

    // Resolve the entire multi-leg package before creating any fills: no accidental one-leg partial package.
    const resolved: Array<{ definition: OptionLegDefinition; instrument: OptionInstrument; candle: Candle; spot: number }> = [];
    const seenLegIds = new Set<string>();
    const spots: number[] = [];
    for (const leg of legDefinitions) {
      if (seenLegIds.has(leg.id)) throw new Error(`Duplicate leg id in position group ${groupId}: ${leg.id}`);
      seenLegIds.add(leg.id);
      const underlyingCandle = candles.get(leg.selector.underlying)
        ?? market.candleAtOrBefore("underlying", leg.selector.underlying, timestamp);
      const spot = underlyingCandle?.open ?? state.latestUnderlyingCloses.get(leg.selector.underlying);
      if (!spot || !Number.isFinite(spot)) {
        this.warn(state, "MISSING_UNDERLYING_PRICE", `No futures price available for ${leg.selector.underlying}; package ${groupId} was not opened.`, timestamp);
        return;
      }
      spots.push(spot);
    }
    const commonExpiry = this.commonPackageExpiry(legDefinitions, spots, timestamp, market, strategy);
    if (commonExpiry === undefined) {
      const miss = legDefinitions.find((leg, index) =>
        this.matchingExpiries(leg, timestamp, spots[index]!, market, strategy).length === 0);
      if (miss) {
        this.warn(state, "NO_MATCHING_OPTION", this.describeSelectorMiss(miss, timestamp, spots[legDefinitions.indexOf(miss)]!, market, strategy, groupId), timestamp);
      } else {
        this.warn(state, "NO_COMMON_EXPIRY", `No single expiry had a matching contract for every leg; package ${groupId} was not opened. The engine does not combine a call and put from different expiries.`, timestamp);
      }
      return;
    }
    for (const [index, leg] of legDefinitions.entries()) {
      const spot = spots[index]!;
      const instrument = this.selectInstrument(leg, timestamp, spot, market, strategy, commonExpiry);
      if (!instrument) {
        this.warn(state, "NO_MATCHING_OPTION", this.describeSelectorMiss(leg, timestamp, spot, market, strategy, groupId, commonExpiry), timestamp);
        return;
      }
      let candle = market.candle("traded", instrument.symbol, timestamp);
      if (!candle && strategy.execution?.missingOptionCandle === "carry_last_mark_and_warn") {
        candle = market.candle("mark", instrument.symbol, timestamp)
          ?? market.candleAtOrBefore("mark", instrument.symbol, timestamp);
        if (candle) {
          this.warn(state, "MARK_FALLBACK_ENTRY", `No traded-price candle for ${instrument.symbol} at entry; used mark-price candle fallback.`, timestamp, instrument.symbol);
        }
      }
      if (!candle) {
        this.warn(state, "MISSING_OPTION_CANDLE", `No traded-price candle for ${instrument.symbol} at entry; package ${groupId} was not opened.`, timestamp, instrument.symbol);
        return;
      }
      if (!Number.isInteger(leg.contracts) || leg.contracts <= 0) throw new Error(`Leg ${leg.id} contracts must be a positive integer`);
      validateLegRisk(leg.risk, leg.id);
      resolved.push({ definition: leg, instrument, candle, spot });
    }

    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    const priced = resolved.map((item) => ({
      ...item,
      fillPrice: this.roundToTick(item.candle.open, item.instrument.tickSize, item.definition.side),
    }));
    const sizingLegs = priced.map((item) => ({
      id: item.definition.id,
      side: item.definition.side,
      contracts: item.definition.contracts,
      entryPrice: item.fillPrice,
      unitValue: item.instrument.contractMultiplier * fx,
      risk: item.definition.risk,
    }));
    const sized = sizePackage(sizingLegs, sizing, groupRisk, this.calculateEquity(strategy, state));
    if (typeof sized === "string") {
      this.warn(state, "SIZING_SKIPPED", `Package ${groupId} was not opened: ${sized}`, timestamp);
      return;
    }
    const effectiveGroupRisk = resolveGroupRisk(groupRisk, sizingLegs, sized);

    const proposedPositions: BacktestPosition[] = [];
    const proposedFills: Fill[] = [];
    let proposedFees = 0;
    let proposedSlippage = 0;
    for (const [index, item] of priced.entries()) {
      const contracts = sized[index]!;
      const liquidity = item.definition.liquidity ?? strategy.execution?.defaultLiquidity ?? "taker";
      const fillPrice = item.fillPrice;
      const fee = this.calculateFee(timestamp, item.instrument, item.spot, fillPrice, contracts, liquidity, strategy);
      const slippage = this.slippageCost(fillPrice, contracts, item.instrument, strategy);
      const position: BacktestPosition = {
        id: `pos-${state.nextId++}`,
        groupId,
        legId: item.definition.id,
        instrument: item.instrument,
        side: item.definition.side,
        contracts,
        entryAt: timestamp,
        entryPrice: fillPrice,
        entrySpotPrice: item.spot,
        entryFeeRemaining: fee.totalFee,
        entrySlippageRemaining: slippage,
        risk: item.definition.risk ?? {},
        groupRisk: effectiveGroupRisk,
        liquidity,
        bestFavourablePremium: fillPrice,
        latestPremium: fillPrice,
        latestMarkPremium: market.candle("mark", item.instrument.symbol, timestamp)?.open,
        latestSpotPrice: item.spot,
      };
      proposedPositions.push(position);
      proposedFees += fee.totalFee;
      proposedSlippage += slippage;
      proposedFills.push(this.makeFill(state, {
        timestamp,
        symbol: item.instrument.symbol,
        groupId,
        legId: item.definition.id,
        side: item.definition.side,
        action: "open",
        contracts,
        price: fillPrice,
        spotPrice: item.spot,
        liquidity,
        fee,
        slippage,
      }));
    }

    if (strategy.margin?.enabled !== false && strategy.margin?.maxMarginUtilization !== undefined) {
      const allPositions = [...state.positions, ...proposedPositions];
      const projectedMargin = this.calculateUsedMargin(strategy, allPositions);
      const projectedEquity = strategy.startingCapital + state.realizedGrossPnl - state.totalFees - state.totalSlippage
        + this.calculateUnrealizedPnl(allPositions, strategy.margin?.quoteToAccountFx ?? 1);
      const utilization = projectedEquity > 0 ? projectedMargin / projectedEquity : Number.POSITIVE_INFINITY;
      if (utilization > strategy.margin.maxMarginUtilization) {
        const size = proposedPositions.map((position) => `${position.side} ${position.contracts} lots ${position.instrument.symbol} at ${position.entryPrice}`).join(" + ");
        this.warn(state, "MARGIN_LIMIT_REJECTED", `Position group ${groupId} rejected: ${size} needs about ${projectedMargin.toFixed(2)} ${strategy.currency} margin, but equity is ${projectedEquity.toFixed(2)} ${strategy.currency}. Estimated margin utilization ${(utilization * 100).toFixed(2)}% exceeds configured ${(strategy.margin.maxMarginUtilization * 100).toFixed(2)}% limit.`, timestamp);
        return;
      }
    }

    if (!state.positions.some((position) => position.groupId === groupId)) {
      state.groupRealizedBaseline.set(groupId, state.groupRealized.get(groupId) ?? 0);
      state.highestGroupPnl.delete(groupId);
    }
    state.positions.push(...proposedPositions);
    state.totalFees += proposedFees;
    state.totalSlippage += proposedSlippage;
    state.fills.push(...proposedFills);
    state.entryCountByDate.set(sessionDate, count + 1);
    if (resolved.some((item) => item.definition.selector.underlying !== firstUnderlying)) {
      state.warnings.push({ code: "CROSS_UNDERLYING_POSITION", message: `Position group ${groupId} contains more than one underlying asset.`, timestamp });
    }
  }

  private selectInstrument(
    leg: OptionLegDefinition,
    timestamp: number,
    spot: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    lockedExpiryAt?: number,
  ): OptionInstrument | undefined {
    const { selector } = leg;
    const expirySelector = selector.expiry;
    const allowMarkFallback = strategy.execution?.missingOptionCandle === "carry_last_mark_and_warn";
    const expiryAt = lockedExpiryAt !== undefined
      ? lockedExpiryAt
      : this.pickExpiry(
        expirySelector,
        this.liveExpiries(leg, timestamp, market),
        timestamp,
        strategy,
      );
    if (expiryAt === undefined) return undefined;
    const listed = this.listedCandidates(leg, timestamp, market, expiryAt);
    if (!listed.length) return undefined;
    const strikeSelector = selector.strike;
    if (strikeSelector.kind === "premium") {
      const targetPremium = strikeSelector.target;
      const ranked = listed
        .map((instrument) => ({
          instrument,
          candle: market.candle("traded", instrument.symbol, timestamp)
            ?? (allowMarkFallback
              ? (market.candle("mark", instrument.symbol, timestamp)
                ?? market.candleAtOrBefore("mark", instrument.symbol, timestamp))
              : undefined),
        }))
        .filter((item): item is { instrument: OptionInstrument; candle: Candle } => item.candle !== undefined)
        .sort((a, b) => Math.abs(a.candle.open - targetPremium) - Math.abs(b.candle.open - targetPremium));
      const best = ranked[0];
      if (!best) return undefined;
      if (strikeSelector.maxDifference !== undefined
        && Math.abs(best.candle.open - targetPremium) > strikeSelector.maxDifference) return undefined;
      return best.instrument;
    }
    const listedStrikes = listed
      .map((instrument) => instrument.strike)
      .filter((strike, index, all) => all.indexOf(strike) === index)
      .sort((a, b) => a - b);
    if (!listedStrikes.length) return undefined;
    const step = strikeStep(selector.underlying, timestamp, expiryAt, listedStrikes);
    const strikes = listedStrikes.filter((value) => onStrikeGrid(value, step));
    const grid = strikes.length ? strikes : listedStrikes;

    let strike: number | undefined;
    const atmTarget = roundToStrikeGrid(spot, step);
    const atmStrike = this.nearestListedStrike(grid, atmTarget);
    const nearestIndex = atmStrike === undefined ? 0 : grid.indexOf(atmStrike);
    switch (strikeSelector.kind) {
      case "atm":
        strike = atmStrike;
        break;
      case "otm": {
        const steps = Math.max(1, strikeSelector.steps ?? 1);
        const ordered = selector.right === "call"
          ? grid.filter((value) => value > spot && value !== atmTarget).sort((a, b) => a - b)
          : grid.filter((value) => value < spot && value !== atmTarget).sort((a, b) => b - a);
        strike = ordered[steps - 1];
        break;
      }
      case "itm": {
        const steps = Math.max(1, strikeSelector.steps ?? 1);
        const ordered = selector.right === "call"
          ? grid.filter((value) => value < spot && value !== atmTarget).sort((a, b) => b - a)
          : grid.filter((value) => value > spot && value !== atmTarget).sort((a, b) => a - b);
        strike = ordered[steps - 1];
        break;
      }
      case "offset": {
        const targetIndex = Math.min(grid.length - 1, Math.max(0, nearestIndex + strikeSelector.steps));
        strike = grid[targetIndex];
        break;
      }
      case "fixed":
        strike = strikeSelector.value;
        break;
    }
    if (strike === undefined) return undefined;
    const chosen = listed.find((instrument) => instrument.strike === strike);
    if (!chosen || !this.isQuoted(chosen, timestamp, market, allowMarkFallback)) return undefined;
    return chosen;
  }

  private listedCandidates(
    leg: OptionLegDefinition,
    timestamp: number,
    market: MarketDataBook,
    expiryAt?: number,
  ): OptionInstrument[] {
    return market.instrumentsFor(leg.selector.underlying, leg.selector.right)
      .filter((instrument) =>
        instrument.expiryAt > timestamp
        && (instrument.launchTime ?? 0) <= timestamp
        && (expiryAt === undefined || instrument.expiryAt === expiryAt)
        && this.hasMarketData(market, instrument)
      );
  }

  private hasMarketData(market: MarketDataBook, instrument: OptionInstrument): boolean {
    return market.hasStoredSeries("traded", instrument.symbol)
      || market.hasStoredSeries("mark", instrument.symbol);
  }

  private nearestListedStrike(strikes: number[], spot: number): number | undefined {
    if (!strikes.length) return undefined;
    return strikes.reduce((best, value) => {
      const delta = Math.abs(value - spot) - Math.abs(best - spot);
      if (delta < 0) return value;
      if (delta > 0) return best;
      return Math.max(best, value);
    });
  }

  private liveExpiries(leg: OptionLegDefinition, timestamp: number, market: MarketDataBook): number[] {
    const expiries: number[] = [];
    for (const instrument of market.instrumentsFor(leg.selector.underlying, leg.selector.right)) {
      if (instrument.expiryAt <= timestamp || (instrument.launchTime ?? 0) > timestamp) continue;
      if (!this.hasMarketData(market, instrument)) continue;
      if (expiries[expiries.length - 1] !== instrument.expiryAt) expiries.push(instrument.expiryAt);
    }
    return expiries;
  }

  private isQuoted(
    instrument: OptionInstrument,
    timestamp: number,
    market: MarketDataBook,
    allowMarkFallback: boolean,
  ): boolean {
    if (market.hasCandle("traded", instrument.symbol, timestamp)) return true;
    if (!allowMarkFallback) return false;
    if (market.hasCandle("mark", instrument.symbol, timestamp)) return true;
    const lastMark = market.lastTimestamp("mark", instrument.symbol);
    return lastMark !== undefined && lastMark <= timestamp;
  }

  private pickExpiry(
    expirySelector: OptionLegDefinition["selector"]["expiry"],
    expiryGroups: number[],
    timestamp: number,
    strategy: BacktestStrategy,
  ): number | undefined {
    switch (expirySelector.kind) {
      case "nearest": return expiryGroups[0];
      case "second_nearest": return expiryGroups[1];
      case "exact":
        return expiryGroups.find((expiry) => localClockParts(expiry, strategy.timezone).date === expirySelector.date);
      case "at_least_days":
        return expiryGroups.find((expiry) => expiry >= timestamp + expirySelector.days * 86_400_000);
    }
  }

  private matchingExpiries(
    leg: OptionLegDefinition,
    timestamp: number,
    spot: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
  ): number[] {
    return this.liveExpiries(leg, timestamp, market)
      .filter((expiryAt) => this.selectInstrument(leg, timestamp, spot, market, strategy, expiryAt) !== undefined);
  }

  private commonPackageExpiry(
    legs: OptionLegDefinition[],
    spots: number[],
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
  ): number | undefined {
    const liveByLeg = legs.map((leg) => new Set(this.liveExpiries(leg, timestamp, market)));
    const live = [...(liveByLeg[0] ?? [])].filter((expiryAt) => liveByLeg.every((set) => set.has(expiryAt)));
    const selector = legs[0]!.selector.expiry;
    const canOpen = (expiryAt: number) =>
      legs.every((leg, index) => this.selectInstrument(leg, timestamp, spots[index]!, market, strategy, expiryAt) !== undefined);
    if (selector.kind === "nearest") {
      const expiryAt = live[0];
      return expiryAt !== undefined && canOpen(expiryAt) ? expiryAt : undefined;
    }
    if (selector.kind === "second_nearest") {
      const expiryAt = live[1];
      return expiryAt !== undefined && canOpen(expiryAt) ? expiryAt : undefined;
    }
    const matching: number[] = [];
    for (const expiryAt of live) {
      if (!canOpen(expiryAt)) continue;
      matching.push(expiryAt);
      if (selector.kind === "exact" && localClockParts(expiryAt, strategy.timezone).date === selector.date) return expiryAt;
      if (selector.kind === "at_least_days" && expiryAt >= timestamp + selector.days * 86_400_000) return expiryAt;
    }
    return this.pickExpiry(selector, matching, timestamp, strategy);
  }

  private describeSelectorMiss(
    leg: OptionLegDefinition,
    timestamp: number,
    spot: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    groupId: string,
    lockedExpiryAt?: number,
  ): string {
    const { selector } = leg;
    const clock = localClockParts(timestamp, strategy.timezone);
    const when = `${clock.date} ${padClock(clock.hour)}:${padClock(clock.minute)}`;
    const listed = this.listedCandidates(leg, timestamp, market);
    if (!listed.length) {
      return `No loaded ${selector.right} contract for ${selector.underlying} after ${when}; package ${groupId} was not opened.`;
    }
    const expiryGroups = this.liveExpiries(leg, timestamp, market);
    const expiryAt = lockedExpiryAt ?? this.pickExpiry(selector.expiry, expiryGroups, timestamp, strategy);
    if (expiryAt === undefined) {
      return `No ${selector.expiry.kind} expiry among ${expiryGroups.length} listed ${selector.right}(s) for ${selector.underlying} at ${when}; package ${groupId} was not opened.`;
    }
    const expiryDate = localClockParts(expiryAt, strategy.timezone).date;
    const strikes = [...new Set(listed.filter((item) => item.expiryAt === expiryAt).map((item) => item.strike))]
      .sort((a, b) => a - b);
    const shown = strikes.length > 8 ? `${strikes.slice(0, 8).join(", ")}…` : strikes.join(", ");
    if (selector.strike.kind === "otm") {
      const needed = selector.right === "call" ? `strike > spot ${formatSpot(spot)}` : `strike < spot ${formatSpot(spot)}`;
      return `Nearest expiry ${expiryDate} has ${selector.right} strikes [${shown || "none"}] but none satisfy 1-OTM (${needed}); package ${groupId} was not opened.`;
    }
    return `No loaded ${selector.right} contract matched selector for ${selector.underlying} on ${expiryDate} (spot ${formatSpot(spot)}, strikes [${shown || "none"}]); package ${groupId} was not opened.`;
  }

  private processIntrabarRisk(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
  ): void {
    const triggers: RiskTrigger[] = [];
    for (const position of state.positions) {
      const source = position.risk.triggerSource ?? "traded";
      const candle = source === "mark"
        ? market.candle("mark", position.instrument.symbol, timestamp)
        : market.candle("traded", position.instrument.symbol, timestamp);
      const tradedCandle = market.candle("traded", position.instrument.symbol, timestamp);
      if (source === "mark" && !candle) {
        this.warn(state, "MISSING_MARK_CANDLE", `Risk trigger for ${position.instrument.symbol} is configured on mark price, but no mark candle exists at this minute. The engine does not silently substitute traded price.`, timestamp, position.instrument.symbol);
        continue;
      }
      if (!candle || !tradedCandle) continue;
      const underlyingCandle = candles.get(position.instrument.underlying)
        ?? market.candleAtOrBefore("underlying", position.instrument.underlying, timestamp);
      if (underlyingCandle) position.latestSpotPrice = underlyingCandle.close;

      const risk = position.risk;
      // Trailing levels are derived from the best favourable price known before this bar.
      // The current bar's high/low only updates the trail after it has been tested, avoiding
      // an optimistic assumption about whether the high happened before the low.
      const previousBestFavourablePremium = position.bestFavourablePremium;
      let stop: number | undefined;
      let stopReason: ExitReason = "stop_loss";
      let target: number | undefined;
      if (position.side === "buy") {
        if (risk.stopLossPct !== undefined) stop = Math.max(0, position.entryPrice * (1 - risk.stopLossPct));
        if (risk.stopLossPremium !== undefined) stop = risk.stopLossPremium;
        if (risk.takeProfitPct !== undefined) target = position.entryPrice * (1 + risk.takeProfitPct);
        if (risk.takeProfitPremium !== undefined) target = risk.takeProfitPremium;
        if (risk.trailingStopPct !== undefined) {
          const activated = risk.trailingActivationPct === undefined
            || previousBestFavourablePremium >= position.entryPrice * (1 + risk.trailingActivationPct);
          if (activated) {
            const trailing = previousBestFavourablePremium * (1 - risk.trailingStopPct);
            if (stop === undefined || trailing > stop) {
              stop = trailing;
              stopReason = "trailing_stop";
            }
          }
        }
      } else {
        if (risk.stopLossPct !== undefined) stop = position.entryPrice * (1 + risk.stopLossPct);
        if (risk.stopLossPremium !== undefined) stop = risk.stopLossPremium;
        if (risk.takeProfitPct !== undefined) target = Math.max(0, position.entryPrice * (1 - risk.takeProfitPct));
        if (risk.takeProfitPremium !== undefined) target = risk.takeProfitPremium;
        if (risk.trailingStopPct !== undefined) {
          const activated = risk.trailingActivationPct === undefined
            || previousBestFavourablePremium <= position.entryPrice * (1 - risk.trailingActivationPct);
          if (activated) {
            const trailing = previousBestFavourablePremium * (1 + risk.trailingStopPct);
            if (stop === undefined || trailing < stop) {
              stop = trailing;
              stopReason = "trailing_stop";
            }
          }
        }
      }

      const stopHit = stop !== undefined && (position.side === "buy" ? candle.low <= stop : candle.high >= stop);
      const targetHit = target !== undefined && (position.side === "buy" ? candle.high >= target : candle.low <= target);
      if (!stopHit && !targetHit) {
        position.bestFavourablePremium = position.side === "buy"
          ? Math.max(previousBestFavourablePremium, candle.high)
          : Math.min(previousBestFavourablePremium, candle.low);
        continue;
      }
      const ambiguous = Boolean(stopHit && targetHit);
      const chooseStop = stopHit && (!targetHit || (strategy.execution?.stopAndTargetConflict ?? "stop_first") !== "target_first");
      let triggerPrice = chooseStop ? stop! : target!;
      const openGap = position.side === "buy"
        ? (chooseStop && candle.open < triggerPrice) || (!chooseStop && candle.open > triggerPrice)
        : (chooseStop && candle.open > triggerPrice) || (!chooseStop && candle.open < triggerPrice);
      if (openGap) triggerPrice = candle.open;
      triggers.push({
        positionId: position.id,
        reason: chooseStop ? stopReason : "take_profit",
        triggerPrice,
        ambiguous,
        triggerSource: source,
      });
    }

    for (const trigger of triggers) {
      const position = state.positions.find((item) => item.id === trigger.positionId);
      if (!position) continue;
      if (trigger.ambiguous) {
        state.warnings.push({
          code: "AMBIGUOUS_INTRABAR_STOP_TARGET",
          message: `Both stop and target were inside the same 1-minute candle for ${position.instrument.symbol}; ${strategy.execution?.stopAndTargetConflict ?? "stop_first"} policy was applied.`,
          timestamp,
          symbol: position.instrument.symbol,
        });
      }
      const tradedCandle = market.candle("traded", position.instrument.symbol, timestamp);
      const fillReference = tradedCandle?.open ?? trigger.triggerPrice;
      const closingSide = position.side === "buy" ? "sell" : "buy";
      // Mark price is a trigger reference, not an executable option quote. With only 1m OHLC,
      // use the adverse traded-price extreme as a deliberately conservative fill proxy.
      const markTriggeredFill = trigger.triggerSource === "mark" && tradedCandle
        ? (closingSide === "buy" ? tradedCandle.high : tradedCandle.low)
        : trigger.triggerPrice;
      if (trigger.triggerSource === "mark") {
        this.warn(state, "MARK_TRIGGER_TRADE_FILL_PROXY", `Risk was triggered by mark price for ${position.instrument.symbol}; fill uses the adverse traded-candle extreme because mark price is not an executable quote. Tick/order-book replay is required for exact fill reconstruction.`, timestamp, position.instrument.symbol);
      }
      const fillPrice = this.roundToTick(markTriggeredFill || fillReference, position.instrument.tickSize, closingSide);
      const spot = position.latestSpotPrice || position.entrySpotPrice;
      this.closeOnePosition(position, position.contracts, fillPrice, spot, timestamp, trigger.reason, "taker", market, strategy, state, candles, trigger.ambiguous);
    }
  }

  private closeMatchingPositions(
    action: Extract<StrategyAction, { type: "close_position" }>,
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    pick: CandlePick = AT_OPEN,
    ambiguous = false,
  ): void {
    const matching = state.positions.filter((position) =>
      (action.groupId === undefined || position.groupId === action.groupId)
      && (action.legId === undefined || position.legId === action.legId),
    );
    for (const position of [...matching]) {
      const candle = market.candle("traded", position.instrument.symbol, timestamp);
      const previous = state.lastOptionCloses.get(position.instrument.symbol);
      const price = (candle && pickPrice(candle, position.instrument.right, pick)) ?? previous ?? position.latestPremium;
      const lastTradedAt = candle ? timestamp : market.candleAtOrBefore("traded", position.instrument.symbol, timestamp)?.timestamp;
      if (lastTradedAt === undefined || timestamp - lastTradedAt > TOLERATED_GAP_MINUTES * MINUTE_MS) {
        this.warn(state, "CLOSE_WITH_STALE_PRICE", `Closing ${position.instrument.symbol} without a current candle; last available traded close was used.`, timestamp, position.instrument.symbol);
      }
      const underlying = market.candleAtOrBefore("underlying", position.instrument.underlying, timestamp);
      const spot = underlying ? pickPrice(underlying, "call", pick) : position.latestSpotPrice;
      const requested = action.contracts ?? position.contracts;
      const quantity = Math.min(position.contracts, requested);
      const closingSide = position.side === "buy" ? "sell" : "buy";
      const fillPrice = this.roundToTick(price, position.instrument.tickSize, closingSide);
      this.closeOnePosition(
        position,
        quantity,
        fillPrice,
        spot,
        timestamp,
        action.reason ?? "rule_exit",
        action.liquidity ?? strategy.execution?.defaultLiquidity ?? "taker",
        market,
        strategy,
        state,
        candles,
        ambiguous,
      );
    }
  }

  private closeOnePosition(
    position: BacktestPosition,
    contracts: number,
    price: number,
    spotPrice: number,
    timestamp: number,
    reason: ExitReason,
    liquidity: Liquidity,
    _market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    ambiguous: boolean,
  ): void {
    const existing = state.positions.find((item) => item.id === position.id);
    if (!existing) return;
    const closeContracts = Math.min(existing.contracts, contracts);
    if (closeContracts <= 0) return;
    const allocatedEntryFee = existing.entryFeeRemaining * (closeContracts / existing.contracts);
    const fee = this.calculateFee(timestamp, existing.instrument, spotPrice, price, closeContracts, liquidity, strategy);
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    const liquidationPenalty = reason === "liquidation"
      ? spotPrice * closeContracts * existing.instrument.contractMultiplier * (strategy.margin?.liquidationPenaltyRate ?? 0) * fx
      : 0;
    const exitCharges = fee.totalFee + liquidationPenalty;
    const entrySlippage = (existing.entrySlippageRemaining ?? 0) * (closeContracts / existing.contracts);
    // Cash settlement is not an order, so it has no slippage.
    const exitSlippage = reason === "expiry_settlement" ? 0 : this.slippageCost(price, closeContracts, existing.instrument, strategy);
    const direction = existing.side === "buy" ? 1 : -1;
    const grossPnl = (price - existing.entryPrice) * closeContracts * existing.instrument.contractMultiplier * direction * fx;
    const netPnl = grossPnl - allocatedEntryFee - exitCharges - entrySlippage - exitSlippage;
    state.realizedGrossPnl += grossPnl;
    state.groupRealized.set(existing.groupId, (state.groupRealized.get(existing.groupId) ?? 0) + grossPnl);
    state.totalFees += exitCharges;
    state.totalSlippage += exitSlippage;
    existing.entryFeeRemaining -= allocatedEntryFee;
    existing.entrySlippageRemaining = (existing.entrySlippageRemaining ?? 0) - entrySlippage;
    existing.contracts -= closeContracts;

    state.fills.push(this.makeFill(state, {
      timestamp,
      symbol: existing.instrument.symbol,
      groupId: existing.groupId,
      legId: existing.legId,
      side: existing.side === "buy" ? "sell" : "buy",
      action: "close",
      contracts: closeContracts,
      price,
      spotPrice,
      liquidity,
      fee,
      slippage: exitSlippage,
      liquidationPenalty,
      reason,
    }));
    state.trades.push({
      id: `trade-${state.nextId++}`,
      groupId: existing.groupId,
      legId: existing.legId,
      symbol: existing.instrument.symbol,
      side: existing.side,
      contracts: closeContracts,
      entryAt: existing.entryAt,
      exitAt: timestamp,
      entrySide: existing.side,
      exitSide: existing.side === "buy" ? "sell" : "buy",
      entryPrice: existing.entryPrice,
      exitPrice: price,
      grossPnl,
      entryFee: allocatedEntryFee,
      exitFee: exitCharges,
      slippage: entrySlippage + exitSlippage,
      netPnl,
      exitReason: reason,
      ambiguousIntrabar: ambiguous,
      liquidationPenalty,
    });

    if (existing.contracts <= 0) {
      state.positions = state.positions.filter((item) => item.id !== existing.id);
      if (!state.positions.some((item) => item.groupId === existing.groupId)) {
        state.highestGroupPnl.delete(existing.groupId);
        state.groupRealizedBaseline.delete(existing.groupId);
      }
      this.firePositionClosedRules(timestamp, {
        closeReason: reason,
        closedGroupId: existing.groupId,
        closedLegId: existing.legId,
      }, _market, strategy, state, candles);
    }
  }

  private settleExpiredPositions(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
  ): void {
    const expired = state.positions.filter((position) => position.instrument.expiryAt <= timestamp);
    for (const position of expired) {
      const settlement = this.getSettlementPrice(position.instrument, market, timestamp);
      if (!settlement) {
        this.warn(state, "MISSING_EXPIRY_SETTLEMENT", `Cannot settle ${position.instrument.symbol}: official settlement price is unavailable and too many of the 30 index minutes are missing. Position remains open.`, timestamp, position.instrument.symbol);
        continue;
      }
      const feeSpot = settlement.spotPrice ?? position.latestSpotPrice;
      this.closeOnePosition(
        position,
        position.contracts,
        settlement.optionSettlementPrice,
        feeSpot,
        timestamp,
        "expiry_settlement",
        "taker",
        market,
        strategy,
        state,
        new Map(),
        false,
      );
      if (settlement.isApproximate) {
        this.warn(state, "APPROXIMATE_EXPIRY_TWAP", `Expiry settlement for ${position.instrument.symbol} was reconstructed from 30 one-minute index closes rather than exchange-published settlement metadata.`, timestamp, position.instrument.symbol);
      }
    }
  }

  private getSettlementPrice(
    instrument: OptionInstrument,
    market: MarketDataBook,
    timestamp: number,
  ): { optionSettlementPrice: number; spotPrice?: number; isApproximate: boolean } | undefined {
    if (instrument.settlementPrice !== undefined) {
      const spot = this.calculateUnderlyingTwap(instrument.underlying, instrument.expiryAt, market);
      return { optionSettlementPrice: instrument.settlementPrice, spotPrice: spot, isApproximate: false };
    }
    const spotPrice = this.calculateUnderlyingTwap(instrument.underlying, instrument.expiryAt, market);
    if (spotPrice === undefined) return undefined;
    const intrinsic = instrument.right === "call"
      ? Math.max(spotPrice - instrument.strike, 0)
      : Math.max(instrument.strike - spotPrice, 0);
    return { optionSettlementPrice: intrinsic, spotPrice, isApproximate: true };
  }

  private calculateUnderlyingTwap(underlying: string, expiryAt: number, market: MarketDataBook): number | undefined {
    // Exchange settlement is on the index, not futures. Custom datasets with one series use that.
    const index = settlementSeries(underlying);
    const series = market.allUnderlyingSymbols().includes(index) ? index : underlying;
    const values: number[] = [];
    for (let minute = 30; minute >= 1; minute -= 1) {
      const candle = market.candle("underlying", series, expiryAt - minute * MINUTE_MS);
      if (candle) values.push(candle.close);
    }
    if (values.length < 30 - TOLERATED_GAP_MINUTES) return undefined;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  private refreshPositionMarks(timestamp: number, market: MarketDataBook, strategy: BacktestStrategy, state: SimulationState): void {
    for (const position of state.positions) {
      const candle = market.candle("traded", position.instrument.symbol, timestamp);
      if (candle) {
        position.latestPremium = candle.close;
        state.lastOptionCloses.set(position.instrument.symbol, candle.close);
      } else {
        const key = `${position.instrument.symbol}:${timestamp}`;
        if (!state.warnedMissingOption.has(position.instrument.symbol)) {
          state.warnedMissingOption.add(position.instrument.symbol);
          this.warn(state, "OPTION_CANDLE_GAP", `Missing one-minute option candle for ${position.instrument.symbol}; last traded close is carried forward for MTM only.`, timestamp, position.instrument.symbol);
        }
        const previous = state.lastOptionCloses.get(position.instrument.symbol);
        if (previous !== undefined) position.latestPremium = previous;
      }
      const markCandle = market.candle("mark", position.instrument.symbol, timestamp);
      if (markCandle) {
        position.latestMarkPremium = markCandle.close;
      } else {
        // Do not carry a stale mark forward as if it were current. Risk / MTM falls back to
        // the current traded close and emits a visible data-quality warning instead.
        position.latestMarkPremium = undefined;
        if (position.side === "sell" && strategy.margin !== undefined && strategy.margin.enabled !== false) {
          this.warn(state, "MISSING_MARK_PRICE_FOR_MTM", `No current mark candle for ${position.instrument.symbol}; traded close is used as the mark proxy for estimated short-option margin.`, timestamp, position.instrument.symbol);
        }
      }
      const underlying = market.candleAtOrBefore("underlying", position.instrument.underlying, timestamp);
      if (underlying) position.latestSpotPrice = underlying.close;
    }
  }

  private checkMaintenanceMargin(timestamp: number, strategy: BacktestStrategy, state: SimulationState): void {
    if (!state.positions.length || strategy.margin?.enabled === false || state.liquidationQueued) return;
    // Delta's full portfolio margin/risk engine is proprietary and is not reconstructed here.
    // A user-supplied maintenance rate enables a transparent conservative approximation.
    const hasMaintenanceModel = state.positions.some((position) => position.side === "sell"
      && (position.instrument.maintenanceMarginRate !== undefined || strategy.margin?.shortMaintenanceMarginRate !== undefined));
    if (!hasMaintenanceModel) return;
    const maintenanceMargin = this.calculateMaintenanceMargin(strategy, state.positions);
    const equity = strategy.startingCapital + this.currentNetPnl(strategy, state);
    if (maintenanceMargin > 0 && equity <= maintenanceMargin) {
      state.pending.push({ at: timestamp + MINUTE_MS, actions: [{ type: "close_position", reason: "liquidation" }], ruleId: "estimated-maintenance-margin-liquidation" });
      state.liquidationQueued = true;
      state.tradingHalted = true;
      this.warn(state, "ESTIMATED_LIQUIDATION", `Equity ${equity.toFixed(4)} is at or below estimated maintenance margin ${maintenanceMargin.toFixed(4)}. Positions are scheduled to close at the next available minute open; this is not Delta's proprietary liquidation calculation.`, timestamp);
    }
  }

  /** Group, then portfolio stop / target / trail, tested inside the candle as live tests them on ticks. */
  private applyCombinedRisk(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    tradesBeforeRisk: number,
  ): void {
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    const targetFirst = strategy.execution?.stopAndTargetConflict === "target_first";
    const evaluate = (
      risk: GroupRiskControl | PortfolioRiskControls,
      positions: BacktestPosition[],
      realized: number,
      peak: number,
      closeOnly: boolean,
    ): CombinedExitResult => {
      let base = realized;
      const legs = positions.map((position) => {
        const symbol = position.instrument.symbol;
        const unit = position.contracts * position.instrument.contractMultiplier * (position.side === "buy" ? 1 : -1) * fx;
        base -= position.entryPrice * unit;
        // Same price as unrealized P&L (and live): mark, else traded, else the last known premium.
        const last = position.latestPremium;
        const candle = market.candle("mark", symbol, timestamp) ?? market.candle("traded", symbol, timestamp)
          ?? { open: last, high: last, low: last, close: last };
        return { right: position.instrument.right, candle, unit };
      });
      return combinedExit({ risk, legs, base, peak, closeOnly, targetFirst });
    };
    const warnAmbiguous = (scope: string) => state.warnings.push({
      code: "AMBIGUOUS_INTRABAR_STOP_TARGET",
      message: `Both combined stop and target were inside the same 1-minute candle for ${scope}; ${targetFirst ? "target_first" : "stop_first"} policy was applied.`,
      timestamp,
    });

    const groups = new Map<string, BacktestPosition[]>();
    for (const position of state.positions) {
      if (!position.groupRisk) continue;
      const group = groups.get(position.groupId) ?? [];
      group.push(position);
      groups.set(position.groupId, group);
    }
    for (const [groupId, positions] of groups) {
      // Entry and exit prices only: fees and slippage are deducted from the finished trade, never from its stop or target.
      const realized = (state.groupRealized.get(groupId) ?? 0) - (state.groupRealizedBaseline.get(groupId) ?? 0);
      const legClosed = state.trades.slice(tradesBeforeRisk).some((trade) => trade.groupId === groupId);
      const { peak, exit } = evaluate(positions[0]!.groupRisk!, positions, realized, state.highestGroupPnl.get(groupId) ?? Number.NEGATIVE_INFINITY, legClosed);
      state.highestGroupPnl.set(groupId, peak);
      if (!exit) continue;
      if (exit.ambiguous) warnAmbiguous(`group ${groupId}`);
      this.warn(state, "GROUP_RISK_EXIT", `Group ${groupId} P&L before costs reached its configured risk threshold (${exit.pnl.toFixed(4)} ${strategy.currency}); closed inside this minute.`, timestamp);
      this.closeMatchingPositions({ type: "close_position", groupId, reason: exit.reason }, timestamp, market, strategy, state, candles, exit.pick, exit.ambiguous);
    }

    if (!strategy.risk || !state.positions.length) return;
    const { peak, exit } = evaluate(strategy.risk, state.positions, state.realizedGrossPnl - state.totalFees - state.totalSlippage, state.highestNetPnl, state.trades.length > tradesBeforeRisk);
    state.highestNetPnl = peak;
    if (!exit) return;
    if (exit.ambiguous) warnAmbiguous("the whole strategy");
    state.tradingHalted = true;
    this.closeMatchingPositions({ type: "close_position", reason: exit.reason }, timestamp, market, strategy, state, candles, exit.pick, exit.ambiguous);
  }

  private recordEquity(timestamp: number, strategy: BacktestStrategy, state: SimulationState): void {
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    const unrealizedPnl = this.calculateUnrealizedPnl(state.positions, fx);
    const usedMargin = this.calculateUsedMargin(strategy, state.positions);
    const balance = strategy.startingCapital + state.realizedGrossPnl - state.totalFees - state.totalSlippage;
    state.equityCurve.push({
      timestamp,
      balance,
      realizedPnl: state.realizedGrossPnl,
      unrealizedPnl,
      fees: state.totalFees,
      netPnl: state.realizedGrossPnl + unrealizedPnl - state.totalFees - state.totalSlippage,
      equity: balance + unrealizedPnl,
      usedMargin,
    });
  }

  private calculateEquity(strategy: BacktestStrategy, state: SimulationState): number {
    return strategy.startingCapital + state.realizedGrossPnl - state.totalFees - state.totalSlippage
      + this.calculateUnrealizedPnl(state.positions, strategy.margin?.quoteToAccountFx ?? 1);
  }

  private calculateUnrealizedPnl(positions: BacktestPosition[], quoteToAccountFx = 1): number {
    return positions.reduce((sum, position) => {
      const direction = position.side === "buy" ? 1 : -1;
      return sum + ((position.latestMarkPremium ?? position.latestPremium) - position.entryPrice)
        * position.contracts * position.instrument.contractMultiplier * direction * quoteToAccountFx;
    }, 0);
  }

  private calculateUsedMargin(strategy: BacktestStrategy, positions: BacktestPosition[]): number {
    if (strategy.margin?.enabled === false) return 0;
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    return positions.reduce((sum, position) => {
      if (position.side !== "sell") return sum;
      const units = position.contracts * position.instrument.contractMultiplier;
      const initialRate = position.instrument.initialMarginRate ?? strategy.margin?.shortInitialMarginRate ?? 0.005;
      const marginPerUnit = position.latestSpotPrice * initialRate + (position.latestMarkPremium ?? position.latestPremium);
      return sum + marginPerUnit * units * fx;
    }, 0);
  }

  private calculateMaintenanceMargin(strategy: BacktestStrategy, positions: BacktestPosition[]): number {
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    return positions.reduce((sum, position) => {
      if (position.side !== "sell") return sum;
      const units = position.contracts * position.instrument.contractMultiplier;
      const rate = position.instrument.maintenanceMarginRate ?? strategy.margin?.shortMaintenanceMarginRate ?? 0.0025;
      const markedPremium = position.latestMarkPremium ?? position.latestPremium;
      return sum + (position.latestSpotPrice * rate + markedPremium) * units * fx;
    }, 0);
  }

  private currentNetPnl(strategy: BacktestStrategy, state: SimulationState): number {
    return state.realizedGrossPnl
      + this.calculateUnrealizedPnl(state.positions, strategy.margin?.quoteToAccountFx ?? 1)
      - state.totalFees - state.totalSlippage;
  }

  private calculateMaxDrawdown(startingCapital: number, curve: EquityPoint[]): number {
    let peak = startingCapital;
    let max = 0;
    for (const point of curve) {
      peak = Math.max(peak, point.equity);
      if (peak > 0) max = Math.max(max, (peak - point.equity) / peak);
    }
    return max * 100;
  }

  private calculateFee(
    timestamp: number,
    instrument: OptionInstrument,
    spotPrice: number,
    premium: number,
    contracts: number,
    liquidity: Liquidity,
    strategy: BacktestStrategy,
  ) {
    const activeFeeSchedule = [...(strategy.feeSchedule ?? [])]
      .filter((entry) => entry.effectiveFrom <= timestamp)
      .sort((a, b) => b.effectiveFrom - a.effectiveFrom)[0];
    const raw = calculateDeltaIndiaOptionFee({
      spotPrice,
      optionPremium: premium,
      contracts,
      contractMultiplier: instrument.contractMultiplier,
      liquidity,
      notionalFeeRate: (liquidity === "maker" ? activeFeeSchedule?.makerNotionalFeeRate : activeFeeSchedule?.takerNotionalFeeRate)
        ?? strategy.feeModel?.notionalFeeRate
        ?? (liquidity === "maker" ? instrument.makerFeeRate : instrument.takerFeeRate)
        ?? 0.0001,
      premiumCapRate: activeFeeSchedule?.premiumCapRate ?? instrument.premiumFeeCapRate ?? strategy.feeModel?.premiumCapRate ?? 0.035,
      gstRate: activeFeeSchedule?.gstRate ?? strategy.feeModel?.gstRate ?? 0.18,
    });
    const fx = strategy.margin?.quoteToAccountFx ?? 1;
    return {
      ...raw,
      notional: raw.notional * fx,
      premiumValue: raw.premiumValue * fx,
      uncappedFee: raw.uncappedFee * fx,
      premiumCap: raw.premiumCap * fx,
      baseFee: raw.baseFee * fx,
      gst: raw.gst * fx,
      totalFee: raw.totalFee * fx,
    };
  }

  private roundToTick(price: number, tickSize: number, orderSide: "buy" | "sell"): number {
    if (!Number.isFinite(tickSize) || tickSize <= 0) throw new RangeError("tickSize must be a positive number");
    const ticks = price / tickSize;
    const roundedTicks = orderSide === "buy" ? Math.ceil(ticks - 1e-10) : Math.floor(ticks + 1e-10);
    const decimals = Math.max(0, Math.min(12, Math.ceil(-Math.log10(tickSize) - 1e-12)));
    return Math.max(tickSize, Number((roundedTicks * tickSize).toFixed(decimals)));
  }

  /** Slippage of one order in account currency. */
  private slippageCost(price: number, contracts: number, instrument: OptionInstrument, strategy: BacktestStrategy): number {
    return price * (strategy.execution?.slippageBps ?? 0) / 10_000
      * contracts * instrument.contractMultiplier * (strategy.margin?.quoteToAccountFx ?? 1);
  }

  private makeFill(
    state: SimulationState,
    input: {
      timestamp: number;
      symbol: string;
      groupId: string;
      legId: string;
      side: "buy" | "sell";
      action: "open" | "close";
      contracts: number;
      price: number;
      spotPrice: number;
      liquidity: Liquidity;
      fee: ReturnType<typeof calculateDeltaIndiaOptionFee>;
      slippage: number;
      liquidationPenalty?: number;
      reason?: ExitReason;
    },
  ): Fill {
    return {
      id: `fill-${state.nextId++}`,
      timestamp: input.timestamp,
      symbol: input.symbol,
      groupId: input.groupId,
      legId: input.legId,
      side: input.side,
      action: input.action,
      contracts: input.contracts,
      price: input.price,
      spotPrice: input.spotPrice,
      liquidity: input.liquidity,
      fee: input.fee.totalFee + (input.liquidationPenalty ?? 0),
      slippage: input.slippage,
      feeBreakdown: {
        notional: input.fee.notional,
        premiumValue: input.fee.premiumValue,
        baseFee: input.fee.baseFee,
        gst: input.fee.gst,
        liquidationPenalty: input.liquidationPenalty ?? 0,
      },
      reason: input.reason,
    };
  }

  private context(
    timestamp: number,
    market: MarketDataBook,
    strategy: BacktestStrategy,
    state: SimulationState,
    candles: Map<string, Candle>,
    event?: EvaluationContext["event"],
    phase: "open" | "close" = "open",
  ): EvaluationContext {
    return {
      timestamp,
      market,
      currentUnderlyingCandles: candles,
      positions: state.positions,
      variables: state.variables,
      event,
      realizedGrossPnl: state.realizedGrossPnl,
      totalFees: state.totalFees,
      totalSlippage: state.totalSlippage,
      startingCapital: strategy.startingCapital,
      quoteToAccountFx: strategy.margin?.quoteToAccountFx ?? 1,
      timezone: strategy.timezone,
      phase,
    };
  }

  private warn(state: SimulationState, code: string, message: string, timestamp?: number, symbol?: string): void {
    if (ENTRY_SKIP_CODES.has(code)) {
      // Counted before de-duplication: the same message on two days is two skipped entries.
      const skipped = state.skippedEntries.get(code);
      if (skipped) skipped.count += 1;
      else state.skippedEntries.set(code, { code, count: 1, example: message, exampleAt: timestamp });
    }
    const key = `${code}\0${symbol ?? ""}\0${message}`;
    if (state.warningKeys.has(key)) return;
    state.warningKeys.add(key);
    state.warnings.push({ code, message, timestamp, symbol });
  }

  private assumptions(dataset: MarketDataset, strategy: BacktestStrategy): string[] {
    const assumptions = [
      "Clock times are Indian Standard Time. Delta India options cash-settle at 17:30 IST (XAUT at 21:30); there is no early exercise.",
      "Scheduled market orders fill at the opening price of the matching 1-minute candle, rounded to the tick. Slippage is a separate cost deducted from each trade's P&L; it never moves entry, exit, stop or target prices.",
      "Intrabar stop/target ordering cannot be inferred from 1-minute OHLC; stop-first is the default conservative tie-breaker.",
      "Delta India options fee defaults: 0.010% of underlying notional, capped at 3.5% of premium, plus 18% GST.",
      "Expiry uses the exchange settlement_price when present. If it is absent, the engine estimates intrinsic value from the prior 30 one-minute index closes and labels that approximation.",
      "Short-option initial margin uses product metadata when supplied, otherwise futures price × 0.5% + mark premium; maintenance uses metadata or futures price × 0.25% + mark premium.",
      "Delta's portfolio margin offsets, liquidation sequence and ADL are not reproduced; maintenance-triggered closes are estimates.",
      "This is a historical simulator on 1-minute candles, not live order-book matching.",
    ];
    const opens = strategy.rules.flatMap((rule) => collectOpenActions(rule.actions));
    if (opens.some((action) => action.sizing && action.sizing.mode !== "lots")) {
      assumptions.push("Risk-% sizing uses account equity at entry and each stop's exact level; contracts are rounded down, and gaps past a stop or fees can lose more than the planned risk.");
    }
    if (opens.some((action) => action.groupRisk?.maxLossPctOfPremium !== undefined)) {
      assumptions.push("Combined-premium stop-loss is checked inside each 1-minute candle (entry and exit prices only, before fees and slippage) and closes all legs where the combined loss crosses the limit; the path inside the candle is estimated.");
    }
    if (dataset.source !== "delta") assumptions.push("Dataset source is not Delta historical data; results are only as realistic as the supplied custom/synthetic candles.");
    if (strategy.margin?.quoteToAccountFx !== undefined && strategy.margin.quoteToAccountFx !== 1) {
      assumptions.push(`P&L is scaled by quoteToAccountFx=${strategy.margin.quoteToAccountFx}.`);
    }
    return assumptions;
  }
}


function scheduledFireTimes(timeline: number[], rules: StrategyRule[]): Set<number> {
  const fireTimes = new Set<number>();
    for (const timestamp of timeline) {
    for (const rule of rules) {
      const trigger = rule.trigger as Extract<RuleTrigger, { type: "time" }>;
      if (!matchesSchedule(trigger, localClockParts(timestamp, trigger.timezone))) continue;
      fireTimes.add(timestamp);
      break;
    }
  }
  return fireTimes;
}

function matchesSchedule(trigger: Extract<RuleTrigger, { type: "time" }>, local: ReturnType<typeof localClockParts>): boolean {
  const [hour, minute] = trigger.at.split(":").map(Number);
  if (local.hour !== hour || local.minute !== minute) return false;
  return trigger.frequency !== "weekdays" || (trigger.weekdays ?? [1, 2, 3, 4, 5]).includes(local.weekday);
}

function missedSchedules(after: number, before: number, rules: StrategyRule[]): Array<{ rule: StrategyRule; scheduledAt: number }> {
  const missed: Array<{ rule: StrategyRule; scheduledAt: number }> = [];
  for (let scheduledAt = after + MINUTE_MS; scheduledAt < before; scheduledAt += MINUTE_MS) {
    for (const rule of rules) {
      const trigger = rule.trigger as Extract<RuleTrigger, { type: "time" }>;
      if (matchesSchedule(trigger, localClockParts(scheduledAt, trigger.timezone))) missed.push({ rule, scheduledAt });
    }
  }
  return missed;
}

function collectActionUnderlyings(actions: StrategyAction[]): string[] {
  const symbols: string[] = [];
  for (const action of actions) {
    if (action.type === "open_position") {
      symbols.push(...action.legs.map((leg) => leg.selector.underlying));
    } else if (action.type === "schedule") {
      symbols.push(...collectActionUnderlyings(action.actions));
    }
  }
  return symbols;
}

function collectOpenActions(actions: StrategyAction[]): Array<Extract<StrategyAction, { type: "open_position" }>> {
  return actions.flatMap((action) => action.type === "open_position" ? [action]
    : action.type === "schedule" ? collectOpenActions(action.actions) : []);
}

function padClock(value: number): string {
  return String(value).padStart(2, "0");
}

function formatSpot(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function validateGroupRisk(risk: GroupRiskControl | undefined, groupId: string): void {
  if (!risk) return;
  if (risk.maxLossPctOfPremium !== undefined && (!Number.isFinite(risk.maxLossPctOfPremium) || risk.maxLossPctOfPremium <= 0)) {
    throw new RangeError(`Group ${groupId} risk.maxLossPctOfPremium must be positive; 1 means 100% of the combined premium`);
  }
  for (const field of ["maxLoss", "maxProfit"] as const) {
    const value = risk[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`Group ${groupId} risk.${field} must be finite and non-negative`);
    }
  }
  if (risk.trailing) {
    if (!Number.isFinite(risk.trailing.activationProfit) || risk.trailing.activationProfit < 0
      || !Number.isFinite(risk.trailing.giveback) || risk.trailing.giveback <= 0) {
      throw new RangeError(`Group ${groupId} trailing activationProfit must be non-negative and giveback must be positive`);
    }
  }
}

function validateSizing(sizing: PositionSizing | undefined, groupId: string): void {
  if (!sizing || sizing.mode === "lots") return;
  if (sizing.mode !== "risk_per_leg" && sizing.mode !== "risk_per_trade") {
    throw new RangeError(`Group ${groupId} sizing.mode must be lots, risk_per_leg or risk_per_trade`);
  }
  if (!Number.isFinite(sizing.riskPct) || sizing.riskPct <= 0 || sizing.riskPct > 1) {
    throw new RangeError(`Group ${groupId} sizing.riskPct must be in (0, 1]; 0.01 means 1% of equity`);
  }
}

export interface SizingLeg {
  id: string;
  side: "buy" | "sell";
  /** Fixed lots, or the ratio between legs in risk_per_trade mode. */
  contracts: number;
  entryPrice: number;
  /** Account currency per 1.0 of premium per contract (multiplier × FX). */
  unitValue: number;
  risk?: PremiumRiskControl;
}

/** Account-currency loss for one contract if the leg's own stop-loss fills exactly at its level. */
export function legStopLossPerContract(leg: SizingLeg): number | undefined {
  const risk = leg.risk ?? {};
  let stop: number | undefined;
  // Same precedence as processIntrabarRisk: an absolute premium stop overrides a percent stop.
  if (leg.side === "buy") {
    if (risk.stopLossPct !== undefined) stop = Math.max(0, leg.entryPrice * (1 - risk.stopLossPct));
    if (risk.stopLossPremium !== undefined) stop = risk.stopLossPremium;
    // A long option can never lose more than its premium.
    const distance = leg.entryPrice - (stop ?? 0);
    return distance > 0 ? distance * leg.unitValue : undefined;
  }
  if (risk.stopLossPct !== undefined) stop = leg.entryPrice * (1 + risk.stopLossPct);
  if (risk.stopLossPremium !== undefined) stop = risk.stopLossPremium;
  if (stop === undefined) return undefined;
  const distance = stop - leg.entryPrice;
  return distance > 0 ? distance * leg.unitValue : undefined;
}

/** Net premium in account currency: credit received is positive, debit paid negative. */
export function netPremium(legs: SizingLeg[], contracts: number[]): number {
  return legs.reduce((sum, leg, index) =>
    sum + (leg.side === "sell" ? 1 : -1) * leg.entryPrice * contracts[index]! * leg.unitValue, 0);
}

/**
 * Contracts per leg, or a human-readable reason the package cannot be sized.
 * Floors to whole contracts so the planned stop-out never exceeds the risk budget (fees excluded).
 */
export function sizePackage(
  legs: SizingLeg[],
  sizing: PositionSizing | undefined,
  groupRisk: GroupRiskControl | undefined,
  equity: number,
): number[] | string {
  const lots = legs.map((leg) => leg.contracts);
  if (!sizing || sizing.mode === "lots") return lots;
  const budget = equity * sizing.riskPct;
  if (!(budget > 0)) return `equity ${equity.toFixed(2)} leaves no risk budget.`;
  const pct = `${(sizing.riskPct * 100).toFixed(2)}%`;

  if (sizing.mode === "risk_per_leg") {
    const sized: number[] = [];
    for (const leg of legs) {
      const loss = legStopLossPerContract(leg);
      if (loss === undefined) return `leg ${leg.id} needs a stop-loss above its entry premium for risk-per-leg sizing (a short option without one has unlimited risk).`;
      const contracts = Math.floor(budget / loss);
      if (contracts < 1) return `${pct} of equity (${budget.toFixed(2)}) is less than one contract's stop-loss on leg ${leg.id} (${loss.toFixed(2)}).`;
      sized.push(contracts);
    }
    return sized;
  }

  let lossPerSet: number;
  if (groupRisk?.maxLossPctOfPremium !== undefined) {
    lossPerSet = groupRisk.maxLossPctOfPremium * Math.abs(netPremium(legs, lots));
  } else {
    lossPerSet = 0;
    for (const leg of legs) {
      const loss = legStopLossPerContract(leg);
      if (loss === undefined) return `leg ${leg.id} needs a stop-loss (or set a combined-premium stop-loss) for risk-per-trade sizing.`;
      lossPerSet += loss * leg.contracts;
    }
  }
  if (!(lossPerSet > 0)) return "the package's stop-loss distance is zero, so risk-per-trade sizing cannot work.";
  const multiple = Math.floor(budget / lossPerSet);
  if (multiple < 1) return `${pct} of equity (${budget.toFixed(2)}) is less than one package's stop-loss (${lossPerSet.toFixed(2)}).`;
  return lots.map((contracts) => contracts * multiple);
}

/** Turns a combined-premium stop into a currency maxLoss for this specific entry. */
export function resolveGroupRisk(
  groupRisk: GroupRiskControl | undefined,
  legs: SizingLeg[],
  contracts: number[],
): GroupRiskControl | undefined {
  if (groupRisk?.maxLossPctOfPremium === undefined) return groupRisk;
  const premiumStop = groupRisk.maxLossPctOfPremium * Math.abs(netPremium(legs, contracts));
  // A zero-premium package would stop out instantly; leave it to the other controls.
  if (!(premiumStop > 0)) return groupRisk;
  return { ...groupRisk, maxLoss: Math.min(groupRisk.maxLoss ?? Number.POSITIVE_INFINITY, premiumStop) };
}

function validateLegRisk(risk: PremiumRiskControl | undefined, legId: string): void {
  if (!risk) return;
  for (const field of ["stopLossPct", "takeProfitPct", "trailingStopPct", "trailingActivationPct", "stopLossPremium", "takeProfitPremium"] as const) {
    const value = risk[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`Leg ${legId} risk.${field} must be finite and non-negative`);
    }
  }
  // UI percents are stored as ratios (150 → 1.5). Short option stops commonly exceed 100%.
  const MAX_RISK_RATIO = 100;
  for (const field of ["stopLossPct", "takeProfitPct", "trailingStopPct", "trailingActivationPct"] as const) {
    const value = risk[field];
    if (value !== undefined && value > MAX_RISK_RATIO) {
      throw new RangeError(`Leg ${legId} risk.${field} is outside supported bounds`);
    }
  }
}

function validateStrategy(strategy: BacktestStrategy): void {
  if (!strategy.id || !strategy.name) throw new Error("Strategy id and name are required");
  if (!Number.isFinite(strategy.startAt) || !Number.isFinite(strategy.endAt) || strategy.endAt <= strategy.startAt) {
    throw new Error("Strategy range must have finite startAt < endAt");
  }
  if (!Number.isFinite(strategy.startingCapital) || strategy.startingCapital <= 0) throw new Error("startingCapital must be positive");
  if (!strategy.timezone) throw new Error("Strategy timezone is required");
  if (strategy.margin?.maxMarginUtilization !== undefined
    && (!Number.isFinite(strategy.margin.maxMarginUtilization) || strategy.margin.maxMarginUtilization <= 0 || strategy.margin.maxMarginUtilization > 1)) {
    throw new RangeError("margin.maxMarginUtilization must be in (0, 1]");
  }
  if (strategy.margin?.quoteToAccountFx !== undefined
    && (!Number.isFinite(strategy.margin.quoteToAccountFx) || strategy.margin.quoteToAccountFx <= 0)) {
    throw new RangeError("margin.quoteToAccountFx must be positive");
  }
  let previousFeeEffectiveAt = Number.NEGATIVE_INFINITY;
  for (const fee of strategy.feeSchedule ?? []) {
    if (!Number.isFinite(fee.effectiveFrom) || fee.effectiveFrom <= previousFeeEffectiveAt) {
      throw new RangeError("feeSchedule entries must have finite, strictly increasing effectiveFrom timestamps");
    }
    previousFeeEffectiveAt = fee.effectiveFrom;
    for (const field of ["makerNotionalFeeRate", "takerNotionalFeeRate", "premiumCapRate", "gstRate"] as const) {
      const value = fee[field];
      if (value !== undefined && (!Number.isFinite(value) || value < 0 || value >= 1)) {
        throw new RangeError(`feeSchedule.${field} must be between 0 (inclusive) and 1 (exclusive)`);
      }
    }
  }
  for (const field of ["shortInitialMarginRate", "shortMaintenanceMarginRate", "liquidationPenaltyRate"] as const) {
    const value = strategy.margin?.[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value >= 1)) {
      throw new RangeError(`margin.${field} must be between 0 (inclusive) and 1 (exclusive)`);
    }
  }
  if (strategy.execution?.slippageBps !== undefined
    && (!Number.isFinite(strategy.execution.slippageBps) || strategy.execution.slippageBps < 0)) {
    throw new RangeError("execution.slippageBps must be non-negative");
  }
  if (strategy.maxOpenGroups !== undefined && (!Number.isInteger(strategy.maxOpenGroups) || strategy.maxOpenGroups < 1)) {
    throw new RangeError("maxOpenGroups must be a positive integer");
  }
  if (strategy.maxEntriesPerDay !== undefined && (!Number.isInteger(strategy.maxEntriesPerDay) || strategy.maxEntriesPerDay < 1)) {
    throw new RangeError("maxEntriesPerDay must be a positive integer");
  }
  for (const rule of strategy.rules) {
    if (!rule.id) throw new Error("Every rule requires an id");
    if (rule.trigger.type === "time" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.trigger.at)) {
      throw new Error(`Invalid scheduled time in rule ${rule.id}: ${rule.trigger.at}`);
    }
    if (rule.trigger.type === "time") new Intl.DateTimeFormat("en-US", { timeZone: rule.trigger.timezone });
  }
}

function evaluateCondition(condition: NonNullable<StrategyRule["condition"]>, context: EvaluationContext): boolean {
  switch (condition.type) {
    case "all": return condition.conditions.every((child) => evaluateCondition(child, context));
    case "any": return condition.conditions.some((child) => evaluateCondition(child, context));
    case "not": return !evaluateCondition(condition.condition, context);
    case "compare": {
      const left = resolveOperand(condition.left, context);
      const right = resolveOperand(condition.right, context);
      switch (condition.operator) {
        case "eq": return left === right;
        case "neq": return left !== right;
        case "gt": return typeof left === "number" && typeof right === "number" && left > right;
        case "gte": return typeof left === "number" && typeof right === "number" && left >= right;
        case "lt": return typeof left === "number" && typeof right === "number" && left < right;
        case "lte": return typeof left === "number" && typeof right === "number" && left <= right;
      }
    }
  }
}

function resolveOperand(operand: Operand, context: EvaluationContext): Scalar {
  if (typeof operand !== "object" || operand === null) return operand;
  switch (operand.type) {
    case "underlying": {
      const currentAt = context.phase === "open" && operand.field !== "open"
        ? context.timestamp - 1
        : context.timestamp;
      const current = context.phase === "open" && operand.field !== "open"
        ? context.market.candleAtOrBefore("underlying", operand.symbol, currentAt)
        : context.currentUnderlyingCandles.get(operand.symbol)
          ?? context.market.candleAtOrBefore("underlying", operand.symbol, currentAt);
      return current?.[operand.field];
    }
    case "portfolio": {
      const unrealized = context.positions.reduce((sum, position) => {
        const sign = position.side === "buy" ? 1 : -1;
        return sum + ((position.latestMarkPremium ?? position.latestPremium) - position.entryPrice)
          * position.contracts * position.instrument.contractMultiplier * sign * context.quoteToAccountFx;
      }, 0);
      const net = context.realizedGrossPnl + unrealized - context.totalFees - context.totalSlippage;
      switch (operand.field) {
        case "realizedPnl": return context.realizedGrossPnl;
        case "unrealizedPnl": return unrealized;
        case "netPnl": return net;
        case "equity": return context.startingCapital + net;
        case "openPositionCount": return context.positions.length;
      }
    }
    case "position": {
      const positions = context.positions.filter((position) =>
        (operand.groupId === undefined || position.groupId === operand.groupId)
        && (operand.legId === undefined || position.legId === operand.legId),
      );
      if (!positions.length) return 0;
      if (operand.field === "contracts") return positions.reduce((sum, position) => sum + position.contracts, 0);
      if (operand.field === "averagePremium" || operand.field === "markPremium" || operand.field === "tradedPremium") {
        const quantity = positions.reduce((sum, position) => sum + position.contracts, 0);
        if (quantity === 0) return 0;
        return positions.reduce((sum, position) => {
          const premium = operand.field === "markPremium"
            ? position.latestMarkPremium ?? position.latestPremium
            : operand.field === "tradedPremium" ? position.latestPremium : position.entryPrice;
          return sum + premium * position.contracts;
        }, 0) / quantity;
      }
      return positions.reduce((sum, position) => {
        const sign = position.side === "buy" ? 1 : -1;
        return sum + ((position.latestMarkPremium ?? position.latestPremium) - position.entryPrice) * position.contracts * position.instrument.contractMultiplier * sign * context.quoteToAccountFx;
      }, 0);
    }
    case "variable": return context.variables.get(operand.name);
    case "underlying_change_pct": {
      if (!Number.isInteger(operand.lookbackMinutes) || operand.lookbackMinutes < 1) return undefined;
      // Entry-time conditions may use only completed bars. The current minute's close
      // is unavailable when the scheduled order is evaluated at that minute's open.
      const latestCompletedAt = context.timestamp - 1;
      const latest = context.market.candleAtOrBefore("underlying", operand.symbol, latestCompletedAt);
      const earlier = context.market.candleAtOrBefore(
        "underlying",
        operand.symbol,
        latestCompletedAt - operand.lookbackMinutes * MINUTE_MS,
      );
      if (!latest || !earlier || earlier.close === 0) return undefined;
      return ((latest.close / earlier.close) - 1) * 100;
    }
    case "option_metric": {
      if (operand.field !== "atm_straddle_premium") return undefined;
      return resolveAtmStraddlePremium(operand.underlying, operand.priceSource ?? "traded", context);
    }
    case "clock": {
      const parts = localClockParts(context.timestamp, context.timezone);
      if (operand.field === "hour") return parts.hour;
      if (operand.field === "minute") return parts.minute;
      return parts.weekday;
    }
    case "event": {
      if (!context.event) return undefined;
      if (operand.field === "closeReason") return context.event.closeReason;
      if (operand.field === "closedGroupId") return context.event.closedGroupId;
      return context.event.closedLegId;
    }
  }
}


/**
 * Resolve the combined ATM call/put premium from the nearest expiry that has
 * both option rights listed at a common strike. In a time-rule (open) phase,
 * current-minute candle opens are used; for completed-bar rules, last completed
 * candle closes are used. No future candle values are read.
 */
function resolveAtmStraddlePremium(
  underlying: string,
  source: "traded" | "mark",
  context: EvaluationContext,
): number | undefined {
  const spotCandle = context.phase === "open"
    ? context.currentUnderlyingCandles.get(underlying)
    : context.market.candleAtOrBefore("underlying", underlying, context.timestamp - 1);
  const spot = context.phase === "open"
    ? spotCandle?.open ?? context.market.candleAtOrBefore("underlying", underlying, context.timestamp - 1)?.close
    : spotCandle?.close;
  if (!spot || !Number.isFinite(spot)) return undefined;

  const listed = context.market.instruments(underlying).filter((instrument) => instrument.expiryAt > context.timestamp);
  const expiries = [...new Set(listed.map((instrument) => instrument.expiryAt))].sort((a, b) => a - b);
  for (const expiryAt of expiries) {
    const expiryCandidates = listed.filter((instrument) => instrument.expiryAt === expiryAt);
    const calls = new Map(expiryCandidates.filter((item) => item.right === "call").map((item) => [item.strike, item]));
    const puts = new Map(expiryCandidates.filter((item) => item.right === "put").map((item) => [item.strike, item]));
    const commonStrikes = [...calls.keys()].filter((strike) => puts.has(strike));
    const step = strikeStep(underlying, context.timestamp, expiryAt, commonStrikes);
    const atm = roundToStrikeGrid(spot, step);
    commonStrikes.sort((a, b) => {
      const onA = onStrikeGrid(a, step) ? 0 : 1;
      const onB = onStrikeGrid(b, step) ? 0 : 1;
      if (onA !== onB) return onA - onB;
      return Math.abs(a - atm) - Math.abs(b - atm);
    });
    for (const strike of commonStrikes) {
      const call = calls.get(strike)!;
      const put = puts.get(strike)!;
      const readPremium = (symbol: string): number | undefined => {
        if (context.phase === "open") {
          const candle = context.market.candle(source, symbol, context.timestamp);
          return candle?.open;
        }
        const candle = context.market.candleAtOrBefore(source, symbol, context.timestamp - 1);
        return candle?.close;
      };
      const callPremium = readPremium(call.symbol);
      const putPremium = readPremium(put.symbol);
      if (callPremium !== undefined && putPremium !== undefined) return callPremium + putPremium;
    }
  }
  return undefined;
}
