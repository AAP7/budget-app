// Local calendar-date helpers. Everything works on 'YYYY-MM-DD' / 'YYYY-MM' strings and
// uses UTC arithmetic internally, so the device's time zone can never shift a date.
import type { ISODate, YearMonth } from './types';

const DAY_MS = 86_400_000;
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

function toDays(d: ISODate): number {
  const p = parts(d);
  return Date.UTC(p.y, p.m - 1, p.d) / DAY_MS;
}

function fromDays(n: number): ISODate {
  const dt = new Date(n * DAY_MS);
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function daysInMonthOf(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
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
  const back = (weekday(d) - weekStart + 7) % 7;
  return addDays(d, -back);
}

export const maxDate = (a: ISODate, b: ISODate) => (a > b ? a : b);
export const minDate = (a: ISODate, b: ISODate) => (a < b ? a : b);

/**
 * Pay dates in a month from plan.payDays (31 = last day; days are clamped to month length),
 * sorted and de-duplicated.
 */
export function payDatesInMonth(ym: YearMonth, payDays: number[]): ISODate[] {
  return [...new Set(payDays.map((p) => dayInMonth(ym, p)))].sort();
}

/** First pay date strictly after `d` (null if there are no pay days). */
export function nextPayDate(d: ISODate, payDays: number[]): ISODate | null {
  if (!payDays.length) return null;
  for (let i = 0; i < 3; i++) {
    const hit = payDatesInMonth(addMonths(monthOf(d), i), payDays).find((p) => p > d);
    if (hit) return hit;
  }
  return null;
}
