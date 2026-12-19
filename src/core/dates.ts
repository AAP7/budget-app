// Local calendar-date helpers. Everything works on 'YYYY-MM-DD' / 'YYYY-MM' strings and
// uses UTC arithmetic internally, so the device's time zone can never shift a date.
import type { ISODate, PaySchedule, Plan, YearMonth } from './types';

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True if `s` is a real calendar date in 'YYYY-MM-DD' form. */
export function isISODate(s: unknown): s is ISODate {
  if (typeof s !== 'string') return false;
  const m = ISO_RE.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonthOf(y, mo);
}

/** Split a date into numbers. Month is 1-12. */
export function parts(d: ISODate): { y: number; m: number; d: number } {
  const m = ISO_RE.exec(d);
  if (!m) throw new Error(`Not a date: ${d}`);
  return { y: +m[1], m: +m[2], d: +m[3] };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Build 'YYYY-MM-DD' from numbers (month 1-12). No overflow handling: use addDays for that. */
export function iso(y: number, m: number, d: number): ISODate {
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

// Pure integer calendar arithmetic (proleptic Gregorian, H. Hinnant's days_from_civil).
// No Date objects: Date.UTC maps years 0-99 to 1900-1999, which would shift such dates.
/** Days since 1970-01-01. */
function civilToDays(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function toDays(d: ISODate): number {
  const p = parts(d);
  return civilToDays(p.y, p.m, p.d);
}

function fromDays(n: number): ISODate {
  const z = n + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return iso(yoe + era * 400 + (m <= 2 ? 1 : 0), m, d);
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

function daysInMonthOf(y: number, m: number): number {
  return m === 2 ? (isLeap(y) ? 29 : 28) : [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

/** Days in the calendar month of `d`. */
export function daysInMonth(d: ISODate | YearMonth): number {
  const [y, m] = d.split('-').map(Number);
  return daysInMonthOf(y, m);
}

export function addDays(d: ISODate, n: number): ISODate {
  return fromDays(toDays(d) + n);
}

/** b − a in days (positive when b is later). */
export function diffDays(a: ISODate, b: ISODate): number {
  return toDays(b) - toDays(a);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(d: ISODate): number {
  // 1970-01-01 was a Thursday (4).
  return (((toDays(d) + 4) % 7) + 7) % 7;
}

export function monthOf(d: ISODate): YearMonth {
  return d.slice(0, 7);
}

export function monthStart(d: ISODate | YearMonth): ISODate {
  return `${d.slice(0, 7)}-01`;
}

export function monthEnd(d: ISODate | YearMonth): ISODate {
  return `${d.slice(0, 7)}-${pad(daysInMonth(d))}`;
}

/** Shift a month: addMonths('2026-12', 1) → '2027-01'. */
export function addMonths(ym: YearMonth, n: number): YearMonth {
  const [y, m] = ym.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  return `${pad(Math.floor(idx / 12), 4)}-${pad((idx % 12) + 1)}`;
}

/** b − a in whole months ('2026-12' → '2027-06' = 6). */
export function diffMonths(a: YearMonth, b: YearMonth): number {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return by * 12 + bm - (ay * 12 + am);
}

/** The date of `day` in month `ym`, clamped to the month length (31 in Feb → 28/29). */
export function dayInMonth(ym: YearMonth, day: number): ISODate {
  const d = Math.max(1, Math.min(Math.trunc(day) || 1, daysInMonth(ym)));
  return `${ym.slice(0, 7)}-${pad(d)}`;
}

/** Inclusive day count from a to b (a ≤ b), 0 if b < a. */
export function daysInclusive(a: ISODate, b: ISODate): number {
  return Math.max(0, diffDays(a, b) + 1);
}

/** Start of the week containing d. weekStart: 0 = Sunday, 1 = Monday, … */
export function weekStartOf(d: ISODate, weekStart = 1): ISODate {
  const ws = ((Math.trunc(weekStart) % 7) + 7) % 7 || 0; // 7 → Sunday, NaN → Sunday
  const back = (weekday(d) - ws + 7) % 7;
  return addDays(d, -back);
}

export const maxDate = (a: ISODate, b: ISODate) => (a > b ? a : b);
export const minDate = (a: ISODate, b: ISODate) => (a < b ? a : b);

// ------------------------------------------------------------------ pay schedules

/** Anything pay dates can be worked out from: a plan, a schedule, or plain days of the month. */
export type PaySource = number[] | PaySchedule | Pick<Plan, 'payDays' | 'schedule'>;

export const MIN_EVERY_DAYS = 2;
export const MAX_EVERY_DAYS = 60;

const isDay = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 31;

/** True for a well-formed schedule (synced data is checked with this before it is used). */
export function isPaySchedule(v: unknown): v is PaySchedule {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  switch (o.kind) {
    case 'weekly':
    case 'biweekly':
      return isISODate(o.anchor);
    case 'everyNDays':
      return (
        Number.isSafeInteger(o.every) && (o.every as number) >= MIN_EVERY_DAYS && (o.every as number) <= MAX_EVERY_DAYS && isISODate(o.anchor)
      );
    case 'monthlyDays':
      return Array.isArray(o.days) && o.days.length >= 1 && o.days.length <= 31 && o.days.every(isDay);
    default:
      return false;
  }
}

/**
 * The schedule a plan follows: plan.schedule when it is valid, otherwise monthly days from
 * plan.payDays (how every plan worked before schedules existed).
 */
export function payScheduleOf(src: PaySource): PaySchedule {
  if (Array.isArray(src)) return { kind: 'monthlyDays', days: src.filter(isDay) };
  if ('kind' in src) return isPaySchedule(src) ? src : { kind: 'monthlyDays', days: [] };
  if (src.schedule !== undefined && isPaySchedule(src.schedule)) return src.schedule;
  return { kind: 'monthlyDays', days: Array.isArray(src.payDays) ? src.payDays.filter(isDay) : [] };
}

/** Days between paydays for a repeating schedule; null for days of the month. */
export function payPeriodDays(sc: PaySchedule): number | null {
  return sc.kind === 'weekly' ? 7 : sc.kind === 'biweekly' ? 14 : sc.kind === 'everyNDays' ? sc.every : null;
}

/** First payday on or after `d` for a repeating schedule (anchor may be before or after d). */
function repeatOnOrAfter(anchor: ISODate, period: number, d: ISODate): ISODate {
  const k = Math.ceil(diffDays(anchor, d) / period);
  return addDays(anchor, k * period);
}

/**
 * Pay dates in a month, sorted and de-duplicated. Days of the month: 31 = last day, days are
 * clamped to the month length. Repeating schedules: every payday that falls in the month.
 */
export function payDatesInMonth(ym: YearMonth, src: PaySource): ISODate[] {
  const sc = payScheduleOf(src);
  const period = payPeriodDays(sc);
  if (period === null) {
    const days = (sc as Extract<PaySchedule, { kind: 'monthlyDays' }>).days;
    return [...new Set(days.map((p) => dayInMonth(ym, p)))].sort();
  }
  const anchor = (sc as { anchor: ISODate }).anchor;
  const end = monthEnd(ym);
  const out: ISODate[] = [];
  for (let d = repeatOnOrAfter(anchor, period, monthStart(ym)); d <= end; d = addDays(d, period)) out.push(d);
  return out;
}

/** First pay date strictly after `d` (null if there are no pay days). */
export function nextPayDate(d: ISODate, src: PaySource): ISODate | null {
  const sc = payScheduleOf(src);
  const period = payPeriodDays(sc);
  if (period !== null) return repeatOnOrAfter((sc as { anchor: ISODate }).anchor, period, addDays(d, 1));
  if (!(sc as Extract<PaySchedule, { kind: 'monthlyDays' }>).days.length) return null;
  for (let i = 0; i < 3; i++) {
    const hit = payDatesInMonth(addMonths(monthOf(d), i), sc).find((p) => p > d);
    if (hit) return hit;
  }
  return null;
}

/** The next `n` pay dates strictly after `d` (fewer only when there are no pay days). */
export function nextPayDates(d: ISODate, src: PaySource, n: number): ISODate[] {
  const out: ISODate[] = [];
  let at: ISODate | null = d;
  while (out.length < n && (at = nextPayDate(at, src))) out.push(at);
  return out;
}

/**
 * Paychecks on date `d`. Days of the month count one paycheck per listed day, so two days that
 * clamp to the same date (30 and 31 in February) are two paychecks on that date.
 */
export function paychecksOn(d: ISODate, src: PaySource): number {
  const sc = payScheduleOf(src);
  if (sc.kind === 'monthlyDays') return [...new Set(sc.days)].filter((p) => dayInMonth(monthOf(d), p) === d).length;
  return payDatesInMonth(monthOf(d), sc).includes(d) ? 1 : 0;
}

/** Paychecks in month `ym` (a weekly schedule has 4 or 5, every two weeks 2 or 3). */
export function paychecksIn(ym: YearMonth, src: PaySource): number {
  const sc = payScheduleOf(src);
  if (sc.kind === 'monthlyDays') return new Set(sc.days).size;
  return payDatesInMonth(ym, sc).length;
}

/**
 * Average paychecks per month, the number a monthly plan is divided by: weekly 52/12,
 * every two weeks 26/12, every N days 365.25/12/N, days of the month: how many days.
 */
export function paychecksPerMonth(src: PaySource): number {
  const sc = payScheduleOf(src);
  switch (sc.kind) {
    case 'weekly':
      return 52 / 12;
    case 'biweekly':
      return 26 / 12;
    case 'everyNDays':
      return 365.25 / 12 / sc.every;
    case 'monthlyDays':
      return new Set(sc.days).size;
  }
}
