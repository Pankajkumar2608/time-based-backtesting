import type { Candle, ExitReason, GroupRiskControl, OptionRight, PortfolioRiskControls } from "../domain/types";

/**
 * Points of a 1-minute candle at which every leg is priced together.
 * "up" is the underlying's high (calls at their high, puts at their low); "down" is the reverse.
 * Taking every leg's own worst extreme instead would add losses that did not happen together.
 */
export type CandlePoint = "open" | "up" | "down" | "close";

/** A price `t` (0..1) of the way between two points of the same candle. */
export interface CandlePick {
  from: CandlePoint;
  to: CandlePoint;
  t: number;
}

export const AT_OPEN: CandlePick = { from: "open", to: "open", t: 0 };
export const AT_CLOSE: CandlePick = { from: "close", to: "close", t: 0 };

type Ohlc = Pick<Candle, "open" | "high" | "low" | "close">;

function priceAtPoint(candle: Ohlc, right: OptionRight, point: CandlePoint): number {
  if (point === "open") return candle.open;
  if (point === "close") return candle.close;
  return (point === "up") === (right === "call") ? candle.high : candle.low;
}

/** Pass right = "call" for the underlying itself, which rises in the "up" scenario. */
export function pickPrice(candle: Ohlc, right: OptionRight, pick: CandlePick): number {
  const from = priceAtPoint(candle, right, pick.from);
  return pick.t === 0 ? from : from + (priceAtPoint(candle, right, pick.to) - from) * pick.t;
}

export interface CombinedLeg {
  right: OptionRight;
  candle: Ohlc;
  /** P&L per 1.0 of premium: signed contracts × multiplier × FX. */
  unit: number;
}

export interface CombinedExitInput {
  risk: Pick<GroupRiskControl & PortfolioRiskControls, "maxLoss" | "maxProfit" | "trailing">;
  legs: CombinedLeg[];
  /** Net P&L if every open leg were worth zero premium. */
  base: number;
  /** Best net P&L before this candle. */
  peak: number;
  /** A leg already closed inside this candle, so its open/high/low may predate the current legs. */
  closeOnly: boolean;
  targetFirst: boolean;
}

export interface CombinedExitResult {
  peak: number;
  exit?: { reason: ExitReason; pick: CandlePick; pnl: number; ambiguous: boolean };
}

/** Finds where combined P&L first crosses its stop or target inside one candle. */
export function combinedExit(input: CombinedExitInput): CombinedExitResult {
  const { risk, legs, base } = input;
  const pnlAt = (point: CandlePoint) =>
    legs.reduce((sum, leg) => sum + priceAtPoint(leg.candle, leg.right, point) * leg.unit, base);
  const target = risk.maxProfit === undefined ? Number.POSITIVE_INFINITY : Math.abs(risk.maxProfit);
  const stopFor = (peak: number) => {
    const fixed = risk.maxLoss === undefined ? Number.NEGATIVE_INFINITY : -Math.abs(risk.maxLoss);
    return risk.trailing && peak >= risk.trailing.activationProfit ? Math.max(fixed, peak - risk.trailing.giveback) : fixed;
  };
  const exit = (reason: ExitReason, pick: CandlePick, pnl: number, ambiguous = false) =>
    ({ reason, pick, pnl, ambiguous });

  // Prices known in order: the open first (a gap fills there), the close last.
  let peak = input.peak;
  const first: CandlePoint = input.closeOnly ? "close" : "open";
  const firstPick = input.closeOnly ? AT_CLOSE : AT_OPEN;
  const start = pnlAt(first);
  peak = Math.max(peak, start);
  if (start <= stopFor(peak)) return { peak, exit: exit("strategy_stop_loss", firstPick, start) };
  if (start >= target) return { peak, exit: exit("strategy_take_profit", firstPick, start) };
  if (input.closeOnly) return { peak };

  // The high/low order is unknown, so the trail uses the peak from before them.
  const stop = stopFor(peak);
  const points = (["up", "down", "close"] as const).map((point) => ({ point, pnl: pnlAt(point) }));
  const stopPoint = points.find((item) => item.pnl <= stop);
  const targetPoint = points.find((item) => item.pnl >= target);
  const hit = (input.targetFirst ? targetPoint : undefined) ?? stopPoint ?? targetPoint;
  if (hit) {
    const isStop = hit === stopPoint;
    const level = isStop ? stop : target;
    const pick: CandlePick = { from: "open", to: hit.point, t: (level - start) / (hit.pnl - start) };
    return { peak, exit: exit(isStop ? "strategy_stop_loss" : "strategy_take_profit", pick, level, Boolean(stopPoint && targetPoint)) };
  }

  // The close does come after the best point, so a give-back between them is a real trail hit.
  const best = points.reduce((a, b) => (b.pnl > a.pnl ? b : a));
  peak = Math.max(peak, best.pnl);
  const trail = stopFor(peak);
  const close = points[2]!;
  if (close.pnl <= trail) {
    const pick: CandlePick = { from: best.point, to: "close", t: (trail - best.pnl) / (close.pnl - best.pnl) };
    return { peak, exit: exit("strategy_stop_loss", pick, trail) };
  }
  return { peak };
}
