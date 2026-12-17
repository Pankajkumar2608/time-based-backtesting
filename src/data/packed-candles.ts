import type { Candle } from "../domain/types";

export interface PackedCandleSeries {
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  v?: Float64Array;
}

const MINUTE_MS = 60_000;

export function packedLength(series: PackedCandleSeries): number {
  return series.t.length;
}

export function packCandleObjects(candles: Candle[]): PackedCandleSeries {
  const sorted = isSorted(candles) ? candles : [...candles].sort((a, b) => a.timestamp - b.timestamp);
  const n = sorted.length;
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  let hasVolume = false;
  for (const candle of sorted) {
    if (candle.volume !== undefined) {
      hasVolume = true;
      break;
    }
  }
  const v = hasVolume ? new Float64Array(n) : undefined;
  for (let index = 0; index < n; index += 1) {
    const candle = sorted[index]!;
    t[index] = candle.timestamp;
    o[index] = candle.open;
    h[index] = candle.high;
    l[index] = candle.low;
    c[index] = candle.close;
    if (v) v[index] = candle.volume ?? 0;
  }
  return v ? { t, o, h, l, c, v } : { t, o, h, l, c };
}

export function unpackCandle(series: PackedCandleSeries, index: number): Candle {
  return {
    timestamp: series.t[index]!,
    open: series.o[index]!,
    high: series.h[index]!,
    low: series.l[index]!,
    close: series.c[index]!,
    ...(series.v ? { volume: series.v[index] } : {}),
  };
}

export function unpackAll(series: PackedCandleSeries): Candle[] {
  return Array.from({ length: series.t.length }, (_, index) => unpackCandle(series, index));
}

export function searchExact(times: Float64Array, timestamp: number): number {
  let low = 0;
  let high = times.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const value = times[mid]!;
    if (value === timestamp) return mid;
    if (value < timestamp) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

export function searchAtOrBefore(times: Float64Array, timestamp: number): number {
  let low = 0;
  let high = times.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (times[mid]! <= timestamp) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

export function packedRange(series: PackedCandleSeries, startAt: number, endAt: number): { low: number; high: number } | undefined {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < series.t.length; index += 1) {
    const timestamp = series.t[index]!;
    if (timestamp < startAt || timestamp > endAt) continue;
    low = Math.min(low, series.l[index]!);
    high = Math.max(high, series.h[index]!);
  }
  return Number.isFinite(low) && Number.isFinite(high) ? { low, high } : undefined;
}

export function packedCloseAtOrBefore(series: PackedCandleSeries, timestamp: number): number | undefined {
  const index = searchAtOrBefore(series.t, timestamp);
  return index < 0 ? undefined : series.c[index];
}

export function packedMissingMinutes(series: PackedCandleSeries): number {
  let missing = 0;
  for (let index = 1; index < series.t.length; index += 1) {
    const gap = Math.round((series.t[index]! - series.t[index - 1]!) / MINUTE_MS) - 1;
    if (gap > 0) missing += gap;
  }
  return missing;
}

export function serializePacked(series: PackedCandleSeries): string {
  return JSON.stringify({
    t: Array.from(series.t),
    o: Array.from(series.o),
    h: Array.from(series.h),
    l: Array.from(series.l),
    c: Array.from(series.c),
    ...(series.v ? { v: Array.from(series.v) } : {}),
  });
}

export function parsePacked(raw: unknown): PackedCandleSeries {
  if (Array.isArray(raw)) {
    return packCandleObjects(raw.map(rowToCandle));
  }
  if (!raw || typeof raw !== "object") throw new Error("Packed candle series is not an object");
  const record = raw as Record<string, unknown>;
  const t = floatArray(record.t, "t");
  const o = floatArray(record.o, "o");
  const h = floatArray(record.h, "h");
  const l = floatArray(record.l, "l");
  const c = floatArray(record.c, "c");
  if ([o, h, l, c].some((field) => field.length !== t.length)) {
    throw new Error("Packed candle series columns have mismatched lengths");
  }
  const v = record.v === undefined ? undefined : floatArray(record.v, "v");
  if (v && v.length !== t.length) throw new Error("Packed candle volume column has a mismatched length");
  return v ? { t, o, h, l, c, v } : { t, o, h, l, c };
}

export function packedFileName(symbol: string): string {
  return `${symbol.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`;
}

function floatArray(value: unknown, label: string): Float64Array {
  if (!Array.isArray(value)) throw new Error(`Packed candle field ${label} is not an array`);
  const out = new Float64Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new Error(`Packed candle field ${label}[${index}] is not a finite number`);
    }
    out[index] = item;
  }
  return out;
}

function rowToCandle(row: unknown): Candle {
  if (Array.isArray(row) && row.length >= 5) {
    const timestamp = Number(row[0]);
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = row.length > 5 ? Number(row[5]) : undefined;
    return { timestamp, open, high, low, close, ...(volume === undefined || !Number.isFinite(volume) ? {} : { volume }) };
  }
  if (row && typeof row === "object") {
    const item = row as Candle;
    return item;
  }
  throw new Error("Packed candle row is invalid");
}

function isSorted(candles: Candle[]): boolean {
  for (let index = 1; index < candles.length; index += 1) {
    if (candles[index]!.timestamp <= candles[index - 1]!.timestamp) return false;
  }
  return true;
}
