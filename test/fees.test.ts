import test from "node:test";
import assert from "node:assert/strict";
import { calculateDeltaIndiaOptionFee } from "../src/exchange/delta-fees";

test("Delta India option fee applies notional rate, premium cap, then GST", () => {
  const fee = calculateDeltaIndiaOptionFee({
    spotPrice: 90_000,
    optionPremium: 150,
    contracts: 300,
    contractMultiplier: 0.001,
    liquidity: "taker",
  });

  // Delta's published example: min($27,000 * 0.010%, $45 * 3.5%) = $1.575.
  // The current India fee page separately states that 18% GST applies to trading fees.
  assert.ok(Math.abs(fee.baseFee - 1.575) < 1e-12);
  assert.ok(Math.abs(fee.gst - 0.2835) < 1e-12);
  assert.ok(Math.abs(fee.totalFee - 1.8585) < 1e-12);
});

test("a worthless option expiry has zero premium-capped trading fee", () => {
  const fee = calculateDeltaIndiaOptionFee({
    spotPrice: 90_000,
    optionPremium: 0,
    contracts: 1,
    contractMultiplier: 0.001,
    liquidity: "taker",
  });
  assert.equal(fee.baseFee, 0);
  assert.equal(fee.gst, 0);
  assert.equal(fee.totalFee, 0);
});
