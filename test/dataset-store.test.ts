import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMarketDataBook, writeDatasetManifest, writePackedSeries } from "../src/data/dataset-store";
import { packCandleObjects } from "../src/data/packed-candles";
import { promoteUnfinishedDownload } from "../src/cli/sync-options-r2";

test("loading an incomplete cache directory does not throw EISDIR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tradzy-dataset-"));
  const cache = join(dir, "BTC");
  await mkdir(cache, { recursive: true });
  try {
    await assert.rejects(() => loadMarketDataBook(cache), /not ready/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unfinished incoming parquet is promoted instead of deleted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tradzy-promote-"));
  const cache = join(dir, "BTC");
  const incoming = `${cache}.incoming`;
  try {
    await mkdir(cache, { recursive: true });
    await mkdir(join(incoming, "candles", "option"), { recursive: true });
    await writeFile(join(incoming, "candles", "option", "C-BTC-100-181226.parquet"), "partial");
    assert.equal(await promoteUnfinishedDownload(cache), true);
    assert.equal(existsSync(join(cache, "candles", "option", "C-BTC-100-181226.parquet")), true);
    assert.equal(existsSync(incoming), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("engine reads parquet without writing a JSON copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tradzy-parquet-"));
  const from = Date.UTC(2026, 11, 10, 0, 0, 0);
  const series = packCandleObjects([{ timestamp: from, open: 100, high: 101, low: 99, close: 100, volume: 2 }]);
  try {
    await writePackedSeries(dir, "underlying", "BTC", series);
    await writePackedSeries(dir, "option", "C-BTC-100-181226", series);
    await writePackedSeries(dir, "mark", "C-BTC-100-181226", series);
    await writeDatasetManifest(dir, {
      source: "delta",
      underlyingPrice: "futures",
      exchange: "delta-india",
      resolution: "1m",
      timezone: "Asia/Kolkata",
      range: { startAt: from, endAt: from },
      instruments: [{
        symbol: "C-BTC-100-181226",
        underlying: "BTC",
        right: "call",
        strike: 100,
        expiryAt: from + 86_400_000,
        contractMultiplier: 0.001,
        tickSize: 0.1,
        quoteCurrency: "USD",
      }],
      optionSymbols: ["C-BTC-100-181226"],
      markSymbols: ["C-BTC-100-181226"],
      underlyingSymbols: ["BTC"],
      optionCandleCount: 1,
      markCandleCount: 1,
      underlyingCandleCount: 1,
    });
    const book = await loadMarketDataBook(dir);
    await book.preloadRange(from, from);
    assert.equal(book.candle("traded", "C-BTC-100-181226", from)?.close, 100);
    assert.equal(book.candle("mark", "C-BTC-100-181226", from)?.close, 100);
    assert.equal(book.candle("underlying", "BTC", from)?.close, 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
