import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packCandleObjects } from "../src/data/packed-candles";
import { readParquetSeries, writeParquetSeries } from "../src/data/parquet-candles";
import { mergePackedSeries, trimPackedSeries } from "../src/data/series-merge";

test("parquet round-trips a packed candle series", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tradzy-parquet-"));
  const path = join(dir, "BTC.parquet");
  const series = packCandleObjects([
    { timestamp: 1_700_000_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    { timestamp: 1_700_000_060_000, open: 1.5, high: 2.5, low: 1.4, close: 2, volume: 11 },
  ]);
  try {
    await writeParquetSeries(path, series);
    const loaded = await readParquetSeries(path);
    assert.deepEqual(Array.from(loaded.t), Array.from(series.t));
    assert.deepEqual(Array.from(loaded.c), Array.from(series.c));
    assert.deepEqual(Array.from(loaded.v ?? []), Array.from(series.v ?? []));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("incremental merge keeps one row per timestamp", () => {
  const left = packCandleObjects([
    { timestamp: 1, open: 1, high: 1, low: 1, close: 1 },
    { timestamp: 2, open: 2, high: 2, low: 2, close: 2 },
  ]);
  const right = packCandleObjects([
    { timestamp: 2, open: 3, high: 3, low: 3, close: 3 },
    { timestamp: 3, open: 4, high: 4, low: 4, close: 4 },
  ]);
  const merged = mergePackedSeries(left, right);
  assert.deepEqual(Array.from(merged.t), [1, 2, 3]);
  assert.equal(merged.c[1], 3);
  const trimmed = trimPackedSeries(merged, 2, 3);
  assert.deepEqual(Array.from(trimmed.t), [2, 3]);
});
