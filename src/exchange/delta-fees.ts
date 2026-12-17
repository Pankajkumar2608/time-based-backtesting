/**
 * Delta Exchange India option trading-fee model.
 * Defaults reflect the India help-centre fee article observed on 2026-12-16:
 * 0.010% of notional, capped at 3.5% of premium, plus 18% GST on the fee.
 * The caller must supply the historical fee schedule if it changed during the backtest.
 */
export interface DeltaOptionFeeInput {
  spotPrice: number;
  optionPremium: number;
  contracts: number;
  contractMultiplier: number;
  liquidity: "maker" | "taker";
  notionalFeeRate?: number;
  premiumCapRate?: number;
  gstRate?: number;
}

export interface FeeBreakdown {
  notional: number;
  premiumValue: number;
  uncappedFee: number;
  premiumCap: number;
  baseFee: number;
  gst: number;
  totalFee: number;
  liquidity: "maker" | "taker";
}

function assertFiniteNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
}

export function calculateDeltaIndiaOptionFee(input: DeltaOptionFeeInput): FeeBreakdown {
  const {
    spotPrice,
    optionPremium,
    contracts,
    contractMultiplier,
    liquidity,
    notionalFeeRate = 0.0001,
    premiumCapRate = 0.035,
    gstRate = 0.18,
  } = input;

  assertFiniteNonNegative("spotPrice", spotPrice);
  assertFiniteNonNegative("optionPremium", optionPremium);
  assertFiniteNonNegative("contracts", contracts);
  assertFiniteNonNegative("contractMultiplier", contractMultiplier);
  assertFiniteNonNegative("notionalFeeRate", notionalFeeRate);
  assertFiniteNonNegative("premiumCapRate", premiumCapRate);
  assertFiniteNonNegative("gstRate", gstRate);

  if (liquidity !== "maker" && liquidity !== "taker") {
    throw new TypeError("liquidity must be 'maker' or 'taker'");
  }

  const underlyingUnits = contracts * contractMultiplier;
  const notional = spotPrice * underlyingUnits;
  const premiumValue = optionPremium * underlyingUnits;
  const uncappedFee = notional * notionalFeeRate;
  const premiumCap = premiumValue * premiumCapRate;
  const baseFee = Math.min(uncappedFee, premiumCap);
  const gst = baseFee * gstRate;

  return {
    notional,
    premiumValue,
    uncappedFee,
    premiumCap,
    baseFee,
    gst,
    totalFee: baseFee + gst,
    liquidity,
  };
}
