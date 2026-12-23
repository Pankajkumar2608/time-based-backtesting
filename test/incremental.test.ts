import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadDeltaIndiaOptionsToDirectory } from "../src/exchange/delta-data";
import { readManifest } from "../src/data/dataset-store";
import { readParquetSeries } from "../src/data/parquet-candles";
import { parseDeltaOptionSymbol } from "../src/utils/time";

const MINUTE = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);

/** A fake Delta: one daily XAUT call per listed day, five candles per requested window edge. */
function fakeDelta(days: number[], requests: string[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const reply = (result: unknown) => new Response(JSON.stringify({ success: true, result, meta: { after: null } }), { status: 200 });
    if (url.pathname === "/v2/products/XAUTUSD") return reply({ spot_index: { symbol: ".TESTGOLD" } });
    if (url.pathname === "/v2/products") {
      return reply(days.map((day) => ({
        id: day,
        symbol: `C-XAUT-4000-${String(day).padStart(2, "0")}1126`,
        contract_value: "0.001",
        tick_size: "0.1",
        strike_price: "4000",
        launch_time: new Date(T0 + (day - 2) * DAY).toISOString(),
        settlement_time: new Date(T0 + (day - 1) * DAY + 16 * 60 * MINUTE).toISOString(),
      })));
    }
    const symbol = url.searchParams.get("symbol")!;
    requests.push(symbol);
    const start = Number(url.searchParams.get("start")) * 1000;
    const end = Number(url.searchParams.get("end")) * 1000;
    // Futures history begins on T0, like a contract that was listed late.
    const from = Math.max(start, T0);
    const times = [from, end].filter((value) => value >= from && value <= end);
    return reply([...new Set(times)].map((value) => ({ time: value / 1000, open: 4000, high: 4001, low: 3999, close: 4000, volume: 1 })));
  }) as typeof fetch;
}

test("a second run fetches only new contracts and keeps the old ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tradzy-incr-"));
  const base = { startAt: T0 - 5 * DAY, underlyings: ["XAUT"], indexSymbols: {}, outDir: dir };
  try {
    const first: string[] = [];
    await downloadDeltaIndiaOptionsToDirectory({ ...base, endAt: T0 + 3 * DAY, fetcher: fakeDelta([2], first) });
    assert.ok(first.includes(".TESTGOLD"), "index symbol comes from the futures product");
    const before = await readManifest(dir);
    assert.equal(before.range.startAt, T0, "range starts at the first real candle");
    assert.equal(before.requestedStartAt, base.startAt);

    const second: string[] = [];
    const result = await downloadDeltaIndiaOptionsToDirectory({ ...base, endAt: T0 + 6 * DAY, fetcher: fakeDelta([2, 5], second) });
    assert.ok(!second.includes("C-XAUT-4000-021126"), "expired contract is not fetched again");
    assert.ok(second.includes("C-XAUT-4000-051126"));
    assert.ok(!result.changedFiles.includes("candles/option/C-XAUT-4000-021126.parquet"));
    const after = await readManifest(dir);
    assert.deepEqual(after.optionSymbols, ["C-XAUT-4000-021126", "C-XAUT-4000-051126"]);
    assert.equal(after.instruments.length, 2);
    // The fake returns candles per 2,000-minute request window, so compare with what is on disk.
    let onDisk = 0;
    for (const symbol of after.optionSymbols) {
      onDisk += (await readParquetSeries(join(dir, "candles", "option", `${symbol}.parquet`))).t.length;
    }
    assert.equal(after.optionCandleCount, onDisk);
    const futures = await readParquetSeries(join(dir, "candles", "underlying", "XAUT.parquet"));
    assert.equal(futures.t[0], T0);
    assert.equal(futures.t[futures.t.length - 1], T0 + 6 * DAY);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("XAUT options expire at 21:30 IST", () => {
  assert.equal(parseDeltaOptionSymbol("C-XAUT-4000-021126")!.expiryAt, Date.UTC(2026, 10, 2, 16, 0));
  assert.equal(parseDeltaOptionSymbol("C-BTC-4000-021126")!.expiryAt, Date.UTC(2026, 10, 2, 12, 0));
});
