import type { EpochMs, LocalDate, LocalDateTime, MonthlyAnchor, TimeOfDay, TimeZone, UtcMonth } from "../domain";

export const DEFAULT_TIME_ZONE = "Asia/Bangkok" as TimeZone;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function parseTimeZone(raw: string): TimeZone | null {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
    return raw as TimeZone;
  } catch {
    return null;
  }
}

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const TIME_OF_DAY = /^(\d{2}):(\d{2})$/;

export function parseTimeOfDay(raw: string): TimeOfDay | null {
  const m = TIME_OF_DAY.exec(raw);
  if (!m) return null;
  const [h, mi] = [m[1], m[2]].map(Number);
  return h <= 23 && mi <= 59 ? (raw as TimeOfDay) : null;
}

export function parseLocalDateTime(raw: string): LocalDateTime | null {
  const m = LOCAL_DATE_TIME.exec(raw);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  if (h > 23 || mi > 59) return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return raw as LocalDateTime;
}

export function isMonthlyAnchor(raw: string): raw is MonthlyAnchor {
  const match = LOCAL_DATE_TIME.exec(raw);
  return match !== null && Number(match[3]) >= 1 && Number(match[3]) <= 31 &&
    parseLocalDateTime(`${raw.slice(0, 8)}01${raw.slice(10)}`) !== null;
}

export function monthLastDay(day: string): number {
  return new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7), 0)).getUTCDate();
}

export function calendarDaysBetween(start: string, end: LocalDate): number {
  return (Date.parse(end) - Date.parse(start.slice(0, 10))) / DAY;
}

type Fields = { y: number; mo: number; d: number; h: number; mi: number; s: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: TimeZone): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

function fieldsAt(t: number, tz: TimeZone): Fields {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(t)) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour, mi: parts.minute, s: parts.second };
}

function wallMs(t: number, tz: TimeZone): number {
  const f = fieldsAt(t, tz);
  return Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s);
}

function offsetAt(t: number, tz: TimeZone): number {
  return wallMs(t, tz) - Math.floor(t / 1000) * 1000;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function toLocal(t: EpochMs, tz: TimeZone): LocalDateTime {
  const f = fieldsAt(t, tz);
  return `${pad(f.y, 4)}-${pad(f.mo)}-${pad(f.d)}T${pad(f.h)}:${pad(f.mi)}` as LocalDateTime;
}

function localWall(l: LocalDateTime): number {
  return Date.UTC(+l.slice(0, 4), +l.slice(5, 7) - 1, +l.slice(8, 10), +l.slice(11, 13), +l.slice(14, 16));
}

export function fromLocal(l: LocalDateTime, tz: TimeZone): EpochMs {
  const wall = localWall(l);
  const before = wall - offsetAt(wall - DAY, tz);
  const after = wall - offsetAt(wall + DAY, tz);
  const exact = [before, after].filter((c) => wallMs(c, tz) === wall);
  if (exact.length > 0) return Math.min(...exact) as EpochMs;
  let lo = Math.min(before, after);
  let hi = Math.max(before, after);
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
    if (wallMs(mid, tz) >= wall) hi = mid;
    else lo = mid;
  }
  return hi as EpochMs;
}

export function localDate(t: EpochMs, tz: TimeZone): LocalDate {
  return toLocal(t, tz).slice(0, 10) as LocalDate;
}

export function startOfLocalDay(t: EpochMs, tz: TimeZone): EpochMs {
  return fromLocal(`${localDate(t, tz)}T00:00` as LocalDateTime, tz);
}

export function utcMonth(t: EpochMs): UtcMonth {
  return new Date(t).toISOString().slice(0, 7) as UtcMonth;
}

/** 0 is Sunday. */
export function dayOfWeek(day: LocalDate): number {
  return new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10))).getUTCDay();
}

function addDays(day: LocalDate, n: number): LocalDate {
  const d = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + n));
  return d.toISOString().slice(0, 10) as LocalDate;
}

function atLocal(day: LocalDate, hhmm: TimeOfDay, tz: TimeZone): EpochMs {
  return fromLocal(`${day}T${hhmm}` as LocalDateTime, tz);
}

export function nextLocalTime(after: EpochMs, tz: TimeZone, hhmm: TimeOfDay, matches?: (day: LocalDate) => boolean): EpochMs {
  let day = localDate(after, tz);
  for (;;) {
    if (matches === undefined || matches(day)) {
      const t = atLocal(day, hhmm, tz);
      if (t > after) return t;
    }
    day = addDays(day, 1);
  }
}

export function localHour(t: EpochMs, tz: TimeZone): number {
  return fieldsAt(t, tz).h;
}

const weekdays = new Map<string, Intl.DateTimeFormat>();
export function weekday(t: EpochMs, tz: TimeZone): string {
  let f = weekdays.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" });
    weekdays.set(tz, f);
  }
  return f.format(t);
}
