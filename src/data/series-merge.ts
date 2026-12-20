import type { PackedCandleSeries } from "./packed-candles";

export function mergePackedSeries(left: PackedCandleSeries | undefined, right: PackedCandleSeries): PackedCandleSeries {
  if (!left || left.t.length === 0) return right;
  if (right.t.length === 0) return left;
  const byTs = new Map<number, number>();
  const rows: Array<{ t: number; o: number; h: number; l: number; c: number; v?: number }> = [];
  const push = (series: PackedCandleSeries, index: number) => {
    const timestamp = series.t[index]!;
    const row = {
      t: timestamp,
      o: series.o[index]!,
      h: series.h[index]!,
      l: series.l[index]!,
      c: series.c[index]!,
      ...(series.v ? { v: series.v[index] } : {}),
    };
    const existing = byTs.get(timestamp);
    if (existing === undefined) {
      byTs.set(timestamp, rows.length);
      rows.push(row);
    } else {
      rows[existing] = row;
    }
  };
  for (let i = 0; i < left.t.length; i += 1) push(left, i);
  for (let i = 0; i < right.t.length; i += 1) push(right, i);
  rows.sort((a, b) => a.t - b.t);
  const n = rows.length;
  const t = new Float64Array(n);
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  const hasVolume = rows.some((row) => row.v !== undefined);
  const v = hasVolume ? new Float64Array(n) : undefined;
  for (let i = 0; i < n; i += 1) {
    const row = rows[i]!;
    t[i] = row.t;
    o[i] = row.o;
    h[i] = row.h;
    l[i] = row.l;
    c[i] = row.c;
    if (v) v[i] = row.v ?? 0;
  }
  return v ? { t, o, h, l, c, v } : { t, o, h, l, c };
}

export function trimPackedSeries(series: PackedCandleSeries, startAt: number, endAt: number): PackedCandleSeries {
  let from = 0;
  while (from < series.t.length && series.t[from]! < startAt) from += 1;
  let to = series.t.length;
  while (to > from && series.t[to - 1]! > endAt) to -= 1;
  const slice = (values: Float64Array) => values.slice(from, to);
  return series.v
    ? { t: slice(series.t), o: slice(series.o), h: slice(series.h), l: slice(series.l), c: slice(series.c), v: slice(series.v) }
    : { t: slice(series.t), o: slice(series.o), h: slice(series.h), l: slice(series.l), c: slice(series.c) };
}

export function lastTimestamp(series: PackedCandleSeries | undefined): number | undefined {
  if (!series || series.t.length === 0) return undefined;
  return series.t[series.t.length - 1];
}
