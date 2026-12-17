import type { ClosedTrade, EquityPoint } from "../domain/types";

export interface PerformanceMetrics {
  returnPct: number;
  maxDrawdown: number;
  winRate: number;
  profitFactor: number;
  totalTrades: number;
  grossProfit: number;
  grossLoss: number;
  averageTrade: number;
  expectancy: number;
}

export function calculatePerformanceMetrics(
  startingCapital: number,
  trades: ClosedTrade[],
  equityCurve: EquityPoint[],
  endingEquity: number,
): PerformanceMetrics {
  const winners = trades.filter((trade) => trade.netPnl > 0);
  const losers = trades.filter((trade) => trade.netPnl < 0);
  const grossProfit = winners.reduce((sum, trade) => sum + trade.netPnl, 0);
  const grossLoss = Math.abs(losers.reduce((sum, trade) => sum + trade.netPnl, 0));
  let peak = startingCapital;
  let maxDrawdown = 0;
  for (const point of equityCurve) {
    peak = Math.max(peak, point.equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - point.equity) / peak);
  }
  const totalTrades = trades.length;
  const netTradePnl = trades.reduce((sum, trade) => sum + trade.netPnl, 0);
  return {
    returnPct: startingCapital === 0 ? 0 : ((endingEquity - startingCapital) / startingCapital) * 100,
    maxDrawdown: maxDrawdown * 100,
    winRate: totalTrades === 0 ? 0 : (winners.length / totalTrades) * 100,
    profitFactor: grossLoss === 0 ? (grossProfit > 0 ? Infinity : 0) : grossProfit / grossLoss,
    totalTrades,
    grossProfit,
    grossLoss,
    averageTrade: totalTrades === 0 ? 0 : netTradePnl / totalTrades,
    expectancy: totalTrades === 0 ? 0 : netTradePnl / totalTrades,
  };
}
