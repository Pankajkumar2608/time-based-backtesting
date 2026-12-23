import { localClockParts } from "../utils/time";

const IST = "Asia/Kolkata";
const HOUR_MS = 3_600_000;

/** BTC India: D0/D1 200, Friday W1–W3 1000; M1 1000, M2 2000, M3 5000. */
const BTC_STRIKE_DIFF = { D0: 200, D1: 200, W: 1000, M1: 1000, M2: 2000, M3: 5000 } as const;
const ETH_STRIKE_DIFF = { D1: 10, D2: 50, W: 100, M1: 100, M2: 200, M3: 500 } as const;

export function listedStrikeStep(strikes: number[]): number | undefined {
  const unique = [...new Set(strikes)].sort((a, b) => a - b);
  if (unique.length < 2) return undefined;
  let step = 0;
  for (let index = 1; index < unique.length; index += 1) {
    const gap = unique[index]! - unique[index - 1]!;
    if (gap <= 0) continue;
    step = step === 0 ? gap : gcd(step, gap);
  }
  return step > 0 ? step : undefined;
}

export function documentedStrikeStep(underlying: string, now: number, expiryAt: number): number {
  if (underlying.toUpperCase() === "ETH") {
    const hours = (expiryAt - now) / HOUR_MS;
    if (hours <= 24) return ETH_STRIKE_DIFF.D1;
    if (hours <= 48) return ETH_STRIKE_DIFF.D2;
    return fridayOrMonthlyStep(now, expiryAt, ETH_STRIKE_DIFF, ETH_STRIKE_DIFF.W);
  }
  const days = calendarDays(localClockParts(now, IST).date, localClockParts(expiryAt, IST).date);
  if (days <= 0) return BTC_STRIKE_DIFF.D0;
  if (days === 1) return BTC_STRIKE_DIFF.D1;
  return fridayOrMonthlyStep(now, expiryAt, BTC_STRIKE_DIFF, BTC_STRIKE_DIFF.D0);
}

/** India BTC D0/D1 is 200; a 100 gcd is the global catalog, not this market. */
export function strikeStep(underlying: string, now: number, expiryAt: number, listed: number[]): number {
  const inferred = listedStrikeStep(listed);
  if (inferred && !(underlying.toUpperCase() === "BTC" && inferred === 100)) return inferred;
  return documentedStrikeStep(underlying, now, expiryAt);
}

export function roundToStrikeGrid(spot: number, step: number): number {
  if (!(step > 0) || !Number.isFinite(spot)) return spot;
  return Math.round(spot / step) * step;
}

export function onStrikeGrid(strike: number, step: number): boolean {
  if (!(step > 0)) return true;
  return Math.abs(strike / step - Math.round(strike / step)) < 1e-9;
}

function fridayOrMonthlyStep(
  now: number,
  expiryAt: number,
  table: { W: number; M1: number; M2: number; M3: number },
  nonFriday: number,
): number {
  const expiry = localClockParts(expiryAt, IST);
  if (expiry.weekday !== 5) return nonFriday;
  if (!isLastFridayOfMonth(expiry.date)) return table.W;
  const monthsOut = monthIndex(expiry.date) - monthIndex(localClockParts(now, IST).date);
  if (monthsOut >= 2) return table.M3;
  if (monthsOut >= 1) return table.M2;
  return table.M1;
}

function calendarDays(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

function gcd(left: number, right: number): number {
  let a = Math.abs(Math.round(left));
  let b = Math.abs(Math.round(right));
  while (b) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a;
}

function isLastFridayOfMonth(date: string): boolean {
  const [year, month] = date.split("-").map(Number);
  return lastFridayOfCalendarMonth(year!, month!) === date;
}

function lastFridayOfCalendarMonth(year: number, month: number): string {
  const end = new Date(Date.UTC(year, month, 0));
  const offset = (end.getUTCDay() + 2) % 7;
  end.setUTCDate(end.getUTCDate() - offset);
  return end.toISOString().slice(0, 10);
}

function monthIndex(date: string): number {
  const [year, month] = date.split("-").map(Number);
  return year! * 12 + month!;
}
