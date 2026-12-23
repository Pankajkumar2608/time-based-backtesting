export interface LocalClockParts {
  date: string;
  hour: number;
  minute: number;
  weekday: number;
}

const weekdayNumber: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function clockFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = clockFormatters.get(timezone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  clockFormatters.set(timezone, created);
  return created;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
// null marks a day on which the offset changes (DST); those days are converted minute by minute.
const dayOffsets = new Map<string, Map<number, number | null>>();

export function localClockParts(timestamp: number, timezone: string): LocalClockParts {
  let days = dayOffsets.get(timezone);
  if (!days) dayOffsets.set(timezone, days = new Map());
  const day = Math.floor(timestamp / DAY_MS);
  let offset = days.get(day);
  if (offset === undefined) {
    const first = utcOffset(day * DAY_MS, timezone);
    offset = first === utcOffset((day + 1) * DAY_MS - MINUTE_MS, timezone) ? first : null;
    days.set(day, offset);
  }
  if (offset === null) return formatClockParts(timestamp, timezone);
  const local = new Date(timestamp + offset);
  return {
    date: local.toISOString().slice(0, 10),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
    weekday: local.getUTCDay() || 7,
  };
}

function utcOffset(timestamp: number, timezone: string): number {
  const { date, hour, minute } = formatClockParts(timestamp, timezone);
  const wall = Date.parse(`${date}T00:00:00Z`) + (hour * 60 + minute) * MINUTE_MS;
  return wall - Math.floor(timestamp / MINUTE_MS) * MINUTE_MS;
}

function formatClockParts(timestamp: number, timezone: string): LocalClockParts {
  const parts = clockFormatter(timezone).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    hour: Number(values.hour),
    minute: Number(values.minute),
    weekday: weekdayNumber[values.weekday ?? ""] ?? 0,
  };
}

/** Convert a wall-clock date/time in an IANA timezone to a UTC epoch. */
export function zonedDateTimeToEpoch(date: string, time: string, timezone: string): number {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dateMatch || !timeMatch) throw new Error(`Invalid local date/time: ${date} ${time}`);
  const target = Date.UTC(
    Number(dateMatch[1]),
    Number(dateMatch[2]) - 1,
    Number(dateMatch[3]),
    Number(timeMatch[1]),
    Number(timeMatch[2]),
  );

  // Iteratively solve UTC = wall clock - timezone offset; handles DST transitions.
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const represented = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second),
    );
    guess += target - represented;
  }
  return guess;
}

export function parseDeltaOptionSymbol(symbol: string): {
  underlying: string;
  right: "call" | "put";
  strike: number;
  expiryAt: number;
} | null {
  const match = /^([CP])-([A-Z0-9]+)-(\d+(?:\.\d+)?)-(\d{6})$/.exec(symbol);
  if (!match) return null;
  const expiryCode = match[4]!;
  const day = Number(expiryCode.slice(0, 2));
  const month = Number(expiryCode.slice(2, 4));
  const year = 2000 + Number(expiryCode.slice(4, 6));
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    underlying: match[2]!,
    right: match[1] === "C" ? "call" : "put",
    strike: Number(match[3]!),
    // Gold options settle at 21:30 IST; BTC and ETH at 17:30.
    expiryAt: zonedDateTimeToEpoch(date, match[2] === "XAUT" ? "21:30" : "17:30", "Asia/Kolkata"),
  };
}
