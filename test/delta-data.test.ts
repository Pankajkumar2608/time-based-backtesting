import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeltaIndiaDataClient, selectBacktestChain, selectSpreadInstruments } from "../src/exchange/delta-data";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("Delta candle adapter waits for limit_reset_in after HTTP 429", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ context: { limit_reset_in: 25 }, success: false }), {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "content-type": "application/json" },
      });
    }
    return jsonResponse({
      success: true,
      result: [{ time: 1_767_225_600, open: 100, high: 101, low: 99, close: 100, volume: 1 }],
    });
  }) as typeof fetch;

  const started = Date.now();
  const client = new DeltaIndiaDataClient("https://unit.test", fetcher);
  const candles = await client.getCandles("C-BTC-100-020126", Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 1));
  assert.equal(calls, 2);
  assert.equal(candles.length, 1);
  assert.ok(Date.now() - started >= 25);
});

test("directory download resumes contracts already saved as parquet", async () => {
  const from = Date.UTC(2026, 11, 10, 0, 0, 0);
  const to = from + 60_000;
  let candleCalls = 0;
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/products") {
      return jsonResponse({
        success: true,
        result: [{
          id: 1,
          symbol: "C-BTC-100-181226",
          contract_type: "call_options",
          contract_value: "0.001",
          tick_size: "0.1",
          strike_price: "100",
          launch_time: "2026-12-01T00:00:00Z",
          settlement_time: Date.UTC(2026, 11, 18, 12, 0, 0),
          initial_margin: "0.5",
          maintenance_margin: "0.25",
          maker_commission_rate: "0.0001",
          taker_commission_rate: "0.0001",
          product_specs: { premium_commission_rate: 0.035 },
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "USD" },
        }],
        meta: { after: null },
      });
    }
    if (url.pathname === "/v2/history/candles") {
      candleCalls += 1;
      const start = Number(url.searchParams.get("start"));
      return jsonResponse({
        success: true,
        result: [{ time: start, open: 100, high: 101, low: 99, close: 100, volume: 2 }],
      });
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  }) as typeof fetch;

  const dir = await mkdtemp(join(tmpdir(), "tradzy-resume-"));
  const { downloadDeltaIndiaOptionsToDirectory } = await import("../src/exchange/delta-data");
  const options = {
    startAt: from,
    endAt: to,
    underlyings: ["BTC"],
    indexSymbols: { BTC: ".DEXBTUSD" },
    strikeBandPct: 0,
    includeMarkPrice: true,
    fetcher,
    outDir: dir,
  };
  try {
    await downloadDeltaIndiaOptionsToDirectory(options);
    const firstCalls = candleCalls;
    assert.ok(firstCalls >= 3);
    await downloadDeltaIndiaOptionsToDirectory(options);
    assert.equal(candleCalls, firstCalls + 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Delta candle adapter chunks a 2,001-minute request into 2,000 + 1 candles", async () => {
  const startAt = Date.UTC(2026, 0, 1, 0, 0, 0);
  const endAt = startAt + 2_000 * 60_000;
  const calls: Array<{ start: number; end: number; symbol: string }> = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const start = Number(url.searchParams.get("start"));
    const end = Number(url.searchParams.get("end"));
    const symbol = url.searchParams.get("symbol") ?? "";
    calls.push({ start, end, symbol });
    const result = [];
    for (let time = start; time <= end; time += 60) {
      result.push({ time, open: 100, high: 101, low: 99, close: 100, volume: 10 });
    }
    return jsonResponse({ success: true, result });
  }) as typeof fetch;

  const client = new DeltaIndiaDataClient("https://unit.test", fetcher);
  const candles = await client.getCandles("C-BTC-100-020126", startAt, endAt);

  const ordered = [...calls].sort((a, b) => a.start - b.start);
  assert.equal(ordered.length, 2);
  assert.equal(candles.length, 2_001);
  assert.equal(ordered[0]!.end - ordered[0]!.start, 1_999 * 60);
  assert.equal(ordered[1]!.start, ordered[0]!.end + 60);
  assert.equal(candles[0]?.timestamp, startAt);
  assert.equal(candles[candles.length - 1]?.timestamp, endAt);
  assert.ok(candles.every((item, index) => index === 0 || item.timestamp > candles[index - 1]!.timestamp));
});

test("Delta candle adapter fetches history chunks concurrently", async () => {
  const startAt = Date.UTC(2026, 0, 1, 0, 0, 0);
  const endAt = startAt + 3_999 * 60_000;
  let inFlight = 0;
  let maxInFlight = 0;
  const fetcher = (async (input: RequestInfo | URL) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 25));
    inFlight -= 1;
    const url = new URL(String(input));
    const start = Number(url.searchParams.get("start"));
    const end = Number(url.searchParams.get("end"));
    const result = [];
    for (let time = start; time <= end; time += 60) {
      result.push({ time, open: 100, high: 101, low: 99, close: 100, volume: 1 });
    }
    return jsonResponse({ success: true, result });
  }) as typeof fetch;

  const client = new DeltaIndiaDataClient("https://unit.test", fetcher, 8);
  const candles = await client.getCandles("C-BTC-100-020126", startAt, endAt);
  assert.equal(candles.length, 4_000);
  assert.ok(maxInFlight >= 2);
});

test("Delta product adapter follows cursor pagination and filters to requested option underlyings", async () => {
  const urls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    if (url.searchParams.get("after") === "next-page") {
      return jsonResponse({
        success: true,
        result: [{ id: 3, symbol: "P-BTC-100-181226", contract_type: "put_options" }],
        meta: { after: null },
      });
    }
    return jsonResponse({
      success: true,
      result: [
        { id: 1, symbol: "C-BTC-100-181226", contract_type: "call_options" },
        { id: 2, symbol: "C-ETH-90-181226", contract_type: "call_options" },
      ],
      meta: { after: "next-page" },
    });
  }) as typeof fetch;

  const client = new DeltaIndiaDataClient("https://unit.test", fetcher);
  const products = await client.getOptionProducts(["BTC"]);

  assert.equal(urls.length, 2);
  assert.equal(products.length, 2);
  assert.deepEqual(products.map((product) => product.symbol), ["C-BTC-100-181226", "P-BTC-100-181226"]);
  assert.equal(new URL(urls[0]!).searchParams.get("contract_types"), "call_options,put_options");
  assert.equal(new URL(urls[0]!).searchParams.get("page_size"), "1000");
  assert.equal(new URL(urls[0]!).searchParams.get("underlying_asset_symbols"), "BTC");
  assert.equal(new URL(urls[1]!).searchParams.get("after"), "next-page");
});

test("Delta product adapter stops early after 3 consecutive stale pages before startAt", async () => {
  const startAt = Date.UTC(2026, 8, 18, 0, 0, 0);
  const progressMessages: string[] = [];
  let requestedPages = 0;

  const fetcher = (async (input: RequestInfo | URL) => {
    requestedPages += 1;
    const url = new URL(String(input));
    const after = url.searchParams.get("after") ?? "0";
    const pageIndex = Number(after);
    if (pageIndex === 0) {
      return jsonResponse({
        success: true,
        result: [{
          id: 1,
          symbol: "C-BTC-100000-250926",
          contract_type: "call_options",
          launch_time: "2026-09-10T00:00:00Z",
          settlement_time: "2026-09-25T12:00:00Z",
        }],
        meta: { after: "1" },
      });
    }
    return jsonResponse({
      success: true,
      result: [{
        id: pageIndex + 1,
        symbol: `C-BTC-100000-0${pageIndex}0526`,
        contract_type: "call_options",
        launch_time: "2026-05-01T00:00:00Z",
        settlement_time: "2026-05-15T12:00:00Z",
      }],
      meta: { after: String(pageIndex + 1) },
    });
  }) as typeof fetch;

  const client = new DeltaIndiaDataClient("https://unit.test", fetcher);
  const products = await client.getOptionProducts(["BTC"], {
    startAt,
    onProgress: (message) => progressMessages.push(message),
  });

  assert.equal(requestedPages, 4);
  assert.equal(products.length, 4);
  assert.equal(progressMessages.length, 4);
  assert.ok(/page 1/.test(progressMessages[0]!));
});

test("full Delta download maps option metadata and fetches traded, mark and underlying candles", async () => {
  const expirySeconds = Math.floor(Date.UTC(2026, 11, 18, 12, 0, 0) / 1_000);
  const candleRequests: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/products") {
      return jsonResponse({
        success: true,
        result: [{
          id: 123,
          symbol: "C-BTC-100-181226",
          contract_type: "call_options",
          contract_value: "0.001",
          tick_size: "0.1",
          state: "live",
          launch_time: "2026-12-01T00:00:00Z",
          settlement_time: expirySeconds,
          initial_margin: "0.5",
          maintenance_margin: "0.25",
          maker_commission_rate: "0.0001",
          taker_commission_rate: "0.0001",
          product_specs: { premium_commission_rate: 0.035 },
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "USD" }
        }],
        meta: { after: null }
      });
    }
    if (url.pathname === "/v2/history/candles") {
      const symbol = url.searchParams.get("symbol") ?? "";
      candleRequests.push(symbol);
      const time = Number(url.searchParams.get("start"));
      return jsonResponse({
        success: true,
        result: [{ time, open: 100, high: 101, low: 99, close: 100, volume: 2 }]
      });
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  }) as typeof fetch;

  const from = Date.UTC(2026, 11, 10, 0, 0, 0);
  const to = Date.UTC(2026, 11, 10, 0, 0, 0) + 60_000;
  const { downloadDeltaIndiaOptions } = await import("../src/exchange/delta-data");
  const dataset = await downloadDeltaIndiaOptions({
    startAt: from,
    endAt: to,
    underlyings: ["BTC"],
    indexSymbols: { BTC: ".DEXBTUSD" },
    strikeBandPct: 0,
    includeMarkPrice: true,
    fetcher,
  });

  assert.equal(dataset.instruments.length, 1);
  assert.equal(dataset.instruments[0]?.contractMultiplier, 0.001);
  assert.equal(dataset.instruments[0]?.premiumFeeCapRate, 0.035);
  assert.equal(dataset.instruments[0]?.tickSize, 0.1);
  assert.equal(dataset.instruments[0]?.initialMarginRate, 0.005);
  assert.equal(dataset.instruments[0]?.maintenanceMarginRate, 0.0025);
  assert.ok(dataset.optionCandles["C-BTC-100-181226"]?.length);
  assert.ok(dataset.markCandles?.["C-BTC-100-181226"]?.length);
  assert.ok(dataset.underlyingCandles.BTC?.length);
  assert.ok(candleRequests.includes(".DEXBTUSD"));
  assert.ok(candleRequests.includes("BTCUSD"));
  assert.ok(candleRequests.includes("C-BTC-100-181226"));
  assert.ok(candleRequests.includes("MARK:C-BTC-100-181226"));
});

test("directory download writes packed series and lazy-loads option candles", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/products") {
      return jsonResponse({
        success: true,
        result: [{
          id: 1,
          symbol: "C-BTC-100-181226",
          contract_type: "call_options",
          contract_value: "0.001",
          tick_size: "0.1",
          strike_price: "100",
          launch_time: "2026-12-01T00:00:00Z",
          settlement_time: Date.UTC(2026, 11, 18, 12, 0, 0),
          initial_margin: "0.5",
          maintenance_margin: "0.25",
          maker_commission_rate: "0.0001",
          taker_commission_rate: "0.0001",
          product_specs: { premium_commission_rate: 0.035 },
          quoting_asset: { symbol: "USD" },
          settling_asset: { symbol: "USD" },
        }],
        meta: { after: null },
      });
    }
    if (url.pathname === "/v2/history/candles") {
      const start = Number(url.searchParams.get("start"));
      return jsonResponse({
        success: true,
        result: [{ time: start, open: 100, high: 101, low: 99, close: 100, volume: 2 }],
      });
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  }) as typeof fetch;

  const from = Date.UTC(2026, 11, 10, 0, 0, 0);
  const to = from + 60_000;
  const dir = await mkdtemp(join(tmpdir(), "tradzy-delta-"));
  try {
    const { downloadDeltaIndiaOptionsToDirectory } = await import("../src/exchange/delta-data");
    const { loadMarketDataBook } = await import("../src/data/dataset-store");
    const result = await downloadDeltaIndiaOptionsToDirectory({
      startAt: from,
      endAt: to,
      underlyings: ["BTC"],
      indexSymbols: { BTC: ".DEXBTUSD" },
      strikeBandPct: 0,
      includeMarkPrice: true,
      fetcher,
      outDir: dir,
    });
    assert.equal(result.instruments.length, 1);
    assert.ok(result.optionCandleCount >= 1);
    const book = await loadMarketDataBook(dir);
    assert.equal(book.candle("traded", "C-BTC-100-181226", from)?.close, 100);
    assert.equal(book.candle("mark", "C-BTC-100-181226", from)?.close, 100);
    assert.equal(book.candle("underlying", "BTC", from)?.close, 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backtest chain keeps every expiry and drops far OTM strikes", () => {
  const expiryA = Date.UTC(2026, 5, 24, 12, 0, 0);
  const expiryB = Date.UTC(2026, 5, 25, 12, 0, 0);
  const make = (right: "call" | "put", strike: number, expiryAt: number) => ({
    symbol: `${right === "call" ? "C" : "P"}-BTC-${strike}-${expiryAt}`,
    underlying: "BTC",
    right,
    strike,
    expiryAt,
    contractMultiplier: 0.001,
    tickSize: 0.1,
    quoteCurrency: "USD",
  });
  const strikes = [80_000, 95_000, 100_000, 105_000, 120_000];
  const instruments = [expiryA, expiryB].flatMap((expiryAt) =>
    strikes.flatMap((strike) => [make("call", strike, expiryAt), make("put", strike, expiryAt)]),
  );
  const underlyingCandles = {
    BTC: [
      { timestamp: expiryA - 60_000, open: 100_000, high: 100_200, low: 99_800, close: 100_000 },
      { timestamp: expiryA, open: 100_000, high: 100_000, low: 100_000, close: 100_000 },
      { timestamp: expiryB, open: 100_000, high: 100_000, low: 100_000, close: 100_000 },
    ],
  };
  const selected = selectBacktestChain(instruments, underlyingCandles, 1);
  const byExpiry = new Map<number, typeof selected>();
  for (const item of selected) {
    const list = byExpiry.get(item.expiryAt) ?? [];
    list.push(item);
    byExpiry.set(item.expiryAt, list);
  }
  assert.equal(byExpiry.size, 2);
  for (const members of byExpiry.values()) {
    const memberStrikes = [...new Set(members.map((item) => item.strike))].sort((a, b) => a - b);
    assert.deepEqual(memberStrikes, [95_000, 100_000, 105_000]);
    assert.ok(members.some((item) => item.right === "call" && item.strike > 100_000));
    assert.ok(members.some((item) => item.right === "put" && item.strike < 100_000));
  }
});

test("an optional symbol budget still keeps a 1-OTM call and put on each retained expiry", () => {
  const expiryA = Date.UTC(2026, 5, 24, 12, 0, 0);
  const expiryB = Date.UTC(2026, 5, 25, 12, 0, 0);
  const expiryC = Date.UTC(2026, 5, 26, 12, 0, 0);
  const make = (right: "call" | "put", strike: number, expiryAt: number) => ({
    symbol: `${right === "call" ? "C" : "P"}-BTC-${strike}-${expiryAt}`,
    underlying: "BTC",
    right,
    strike,
    expiryAt,
    contractMultiplier: 0.001,
    tickSize: 0.1,
    quoteCurrency: "USD",
  });
  const instruments = [expiryA, expiryB, expiryC].flatMap((expiryAt) =>
    [90_000, 100_000, 110_000].flatMap((strike) => [make("call", strike, expiryAt), make("put", strike, expiryAt)]),
  );
  const underlyingCandles = {
    BTC: [
      { timestamp: expiryA, open: 100_000, high: 100_000, low: 100_000, close: 100_000 },
      { timestamp: expiryB, open: 100_000, high: 100_000, low: 100_000, close: 100_000 },
      { timestamp: expiryC, open: 100_000, high: 100_000, low: 100_000, close: 100_000 },
    ],
  };
  const selected = selectSpreadInstruments(instruments, 6, underlyingCandles, 1);
  assert.equal(selected.length, 6);
  const byExpiry = new Map<number, typeof selected>();
  for (const item of selected) {
    const list = byExpiry.get(item.expiryAt) ?? [];
    list.push(item);
    byExpiry.set(item.expiryAt, list);
  }
  assert.equal(byExpiry.size, 3);
  for (const members of byExpiry.values()) {
    const call = members.find((item) => item.right === "call");
    const put = members.find((item) => item.right === "put");
    assert.ok(call && call.strike > 100_000);
    assert.ok(put && put.strike < 100_000);
  }
});

test("a later download refetches a contract that was saved while still live", async () => {
  const from = Date.UTC(2026, 11, 10, 0, 0, 0);
  const symbol = "C-BTC-100-181226";
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/products") {
      return jsonResponse({ success: true, result: [{
        symbol, contract_value: "0.001", tick_size: "0.1",
        launch_time: new Date(from).toISOString(),
      }] });
    }
    const result = [];
    for (let time = Number(url.searchParams.get("start")); time <= Number(url.searchParams.get("end")); time += 60) {
      result.push({ time, open: 100, high: 101, low: 99, close: 100, volume: 1 });
    }
    return jsonResponse({ success: true, result });
  }) as typeof fetch;

  const dir = await mkdtemp(join(tmpdir(), "tradzy-stale-"));
  const { downloadDeltaIndiaOptionsToDirectory } = await import("../src/exchange/delta-data");
  const options = { startAt: from, underlyings: ["BTC"], indexSymbols: { BTC: ".DEXBTUSD" }, strikeBandPct: 0, fetcher, outDir: dir };
  try {
    await downloadDeltaIndiaOptionsToDirectory({ ...options, endAt: from + 60 * 60_000 });
    const later = await downloadDeltaIndiaOptionsToDirectory({ ...options, endAt: from + 300 * 60_000 });
    assert.equal(later.optionCandleCount, 301);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
