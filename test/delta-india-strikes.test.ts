import test from "node:test";
import assert from "node:assert/strict";
import {
  documentedStrikeStep,
  listedStrikeStep,
  onStrikeGrid,
  roundToStrikeGrid,
  strikeStep,
} from "../src/exchange/delta-india-strikes";
import { zonedDateTimeToEpoch } from "../src/utils/time";

const TZ = "Asia/Kolkata";

test("BTC D0 and D1 use 200; Friday W1–W3 use 1000", () => {
  const tue = zonedDateTimeToEpoch("2026-12-15", "09:30", TZ);
  const d0 = zonedDateTimeToEpoch("2026-12-15", "17:30", TZ);
  const d1 = zonedDateTimeToEpoch("2026-12-16", "17:30", TZ);
  const friday = zonedDateTimeToEpoch("2026-12-18", "17:30", TZ);
  assert.equal(documentedStrikeStep("BTC", tue, d0), 200);
  assert.equal(documentedStrikeStep("BTC", tue, d1), 200);
  assert.equal(documentedStrikeStep("BTC", tue, friday), 1000);
  assert.equal(roundToStrikeGrid(46_345, 200), 46_400);
  assert.equal(onStrikeGrid(46_300, 200), false);
  assert.equal(strikeStep("BTC", tue, d0, [46_200, 46_300, 46_400]), 200);
});

test("BTC listed 200-spaced chain keeps 200 even on a Friday weekly date", () => {
  const now = zonedDateTimeToEpoch("2026-12-15", "09:30", TZ);
  const friday = zonedDateTimeToEpoch("2026-12-18", "17:30", TZ);
  assert.equal(listedStrikeStep([46_200, 46_400, 46_600]), 200);
  assert.equal(strikeStep("BTC", now, friday, [46_200, 46_400, 46_600]), 200);
});

test("ETH D1 uses a 10-point grid", () => {
  const now = zonedDateTimeToEpoch("2026-12-15", "09:30", TZ);
  const expiry = zonedDateTimeToEpoch("2026-12-15", "17:30", TZ);
  assert.equal(documentedStrikeStep("ETH", now, expiry), 10);
  assert.equal(roundToStrikeGrid(3_214, 10), 3_210);
});
