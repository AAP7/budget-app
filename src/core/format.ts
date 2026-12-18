// Money and date formatting with Intl. Dates are formatted in UTC from 'YYYY-MM-DD' strings
// so the device's time zone can never move a date by a day.
import type { Cents, ISODate, YearMonth } from './types';

export interface MoneyOptions {
  currency?: string; // default 'CAD'
  locale?: string; // default 'en-CA'
  /** 'auto' (default): decimals only when not whole dollars. 'always': $6.00. 'never': rounds to dollars. */
  cents?: 'auto' | 'always' | 'never';
  /** 'auto' (default): minus for negatives. 'always': + for positives too. 'never': absolute value. */
  sign?: 'auto' | 'always' | 'never';
}

const nfCache = new Map<string, Intl.NumberFormat>();
function nf(locale: string, currency: string, digits: number): Intl.NumberFormat {
  const k = `${locale}|${currency}|${digits}`;
  let f = nfCache.get(k);
  if (!f) {
    f = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    nfCache.set(k, f);
  }
  return f;
}

/**
 * Format integer cents. Negatives use a true minus sign (−$612).
 * formatMoney(50800) → "$508"; formatMoney(-685) → "−$6.85"; formatMoney(6000, {cents:'always'}) → "$60.00".
 */
export function formatMoney(cents: Cents, opts: MoneyOptions = {}): string {
  const { currency = 'CAD', locale = 'en-CA', cents: c = 'auto', sign = 'auto' } = opts;
  // A broken number must never reach the screen as "$NaN" or look like a real $0.
  if (!Number.isFinite(cents)) return '—';
  const abs = Math.abs(Math.round(cents));
  const digits = c === 'always' ? 2 : c === 'never' ? 0 : abs % 100 === 0 ? 0 : 2;
  const value = digits === 0 ? Math.round(abs / 100) : abs / 100;
  const body = nf(locale, currency, digits).format(value);
  if (sign === 'never' || value === 0) return body;
  if (cents < 0) return `−${body}`;
  return sign === 'always' ? `+${body}` : body;
}

/** Whole dollars, rounded (for big display numbers): 50849 → "$508". */
export const formatDollars = (cents: Cents, opts: MoneyOptions = {}) =>
  formatMoney(cents, { ...opts, cents: 'never' });

export type DateStyle =
  | 'short' // Dec 18
  | 'medium' // Dec 18, 2026
  | 'long' // Friday, Dec 18
  | 'weekdayShort' // Fri, Dec 18
  | 'weekday' // Friday
  | 'month' // December
  | 'monthShort' // Dec
  | 'monthYear'; // Dec 2027

const DATE_OPTS: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  short: { month: 'short', day: 'numeric' },
  medium: { month: 'short', day: 'numeric', year: 'numeric' },
  long: { weekday: 'long', month: 'short', day: 'numeric' },
  weekdayShort: { weekday: 'short', month: 'short', day: 'numeric' },
  weekday: { weekday: 'long' },
  month: { month: 'long' },
  monthShort: { month: 'short' },
  monthYear: { month: 'short', year: 'numeric' },
};

const dfCache = new Map<string, Intl.DateTimeFormat>();

/** Format 'YYYY-MM-DD' (or 'YYYY-MM' for month styles). */
export function formatDate(d: ISODate | YearMonth, style: DateStyle = 'short', locale = 'en-CA'): string {
  const full = d.length === 7 ? `${d}-01` : d;
  const [y, m, day] = full.split('-').map(Number);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(full) || m < 1 || m > 12 || day < 1 || day > 31) return d;
  // setUTCFullYear: Date.UTC would turn years 0-99 into 1900-1999.
  const dt = new Date(Date.UTC(2000, m - 1, day));
  dt.setUTCFullYear(y, m - 1, day);
  const k = `${locale}|${style}`;
  let f = dfCache.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { ...DATE_OPTS[style], timeZone: 'UTC' });
    dfCache.set(k, f);
  }
  return f.format(dt);
}

/** "2 min ago", "3 h ago", "just now" — for sync times. `now` and `then` in ms. */
export function formatAgo(then: number, now: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 45) return 'just now';
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/** "1 day" / "14 days". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
