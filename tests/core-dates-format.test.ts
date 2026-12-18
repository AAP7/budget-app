import { describe, expect, it } from 'vitest';
import * as D from '../src/core/dates';
import { formatAgo, formatDate, formatMoney } from '../src/core/format';

describe('dates', () => {
  it('basics', () => {
    expect(D.daysInMonth('2028-02-10')).toBe(29);
    expect(D.daysInMonth('2027-02')).toBe(28);
    expect(D.addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(D.addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(D.diffDays('2026-12-18', '2027-01-14')).toBe(27);
    expect(D.weekday('2026-12-18')).toBe(5); // Friday
    expect(D.weekStartOf('2026-12-18', 1)).toBe('2026-12-14');
    expect(D.weekStartOf('2026-12-14', 1)).toBe('2026-12-14');
    expect(D.weekStartOf('2026-12-18', 0)).toBe('2026-12-13');
    expect(D.addMonths('2026-12', 1)).toBe('2027-01');
    expect(D.addMonths('2027-01', -13)).toBe('2025-12');
    expect(D.diffMonths('2026-12', '2027-06')).toBe(6);
    expect(D.dayInMonth('2027-02', 31)).toBe('2027-02-28');
    expect(D.isISODate('2027-02-29')).toBe(false);
    expect(D.isISODate('2028-02-29')).toBe(true);
  });

  it('pay dates: 31 means last day; next pay date', () => {
    expect(D.payDatesInMonth('2027-02', [15, 31])).toEqual(['2027-02-15', '2027-02-28']);
    expect(D.payDatesInMonth('2027-02', [30, 31])).toEqual(['2027-02-28']);
    expect(D.nextPayDate('2026-12-18', [15, 31])).toBe('2026-12-31');
    expect(D.nextPayDate('2026-12-31', [15, 31])).toBe('2027-01-15');
    expect(D.nextPayDate('2026-12-15', [15])).toBe('2027-01-15');
    expect(D.nextPayDate('2026-12-15', [])).toBeNull();
  });
});

describe('format', () => {
  it('money', () => {
    expect(formatMoney(50800)).toBe('$508');
    expect(formatMoney(299600)).toBe('$2,996');
    expect(formatMoney(-685)).toBe('−$6.85');
    expect(formatMoney(-61200)).toBe('−$612');
    expect(formatMoney(-6000, { cents: 'always' })).toBe('−$60.00');
    expect(formatMoney(238000, { sign: 'always' })).toBe('+$2,380');
    expect(formatMoney(-685, { sign: 'never' })).toBe('$6.85');
    expect(formatMoney(3628, { cents: 'never' })).toBe('$36');
    expect(formatMoney(0)).toBe('$0');
    expect(formatMoney(-40, { cents: 'never' })).toBe('$0');
    expect(formatMoney(123456, { locale: 'fr-CA' })).toMatch(/1\s234,56\s\$/);
  });

  it('dates (time-zone safe)', () => {
    expect(formatDate('2026-12-18', 'long')).toBe('Friday, Dec 18');
    expect(formatDate('2026-12-15', 'weekdayShort')).toBe('Tue, Dec 15');
    expect(formatDate('2026-12-31', 'short')).toBe('Dec 31');
    expect(formatDate('2026-12-19', 'weekday')).toBe('Saturday');
    expect(formatDate('2027-12', 'monthYear')).toBe('Dec 2027');
    expect(formatDate('2027-03', 'month')).toBe('March');
    expect(formatDate('2026-12-17', 'medium')).toBe('Dec 17, 2026');
  });

  it('ago', () => {
    const now = 1_000_000_000;
    expect(formatAgo(now - 10_000, now)).toBe('just now');
    expect(formatAgo(now - 120_000, now)).toBe('2 min ago');
    expect(formatAgo(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(formatAgo(now - 34 * 86_400_000, now)).toBe('34 days ago');
  });
});

describe('dates: edge cases (review)', () => {
  it('years below 100 are not shifted into the 1900s', () => {
    expect(D.addDays('0026-12-31', 1)).toBe('0027-01-01');
    expect(D.diffDays('0026-12-18', '2026-12-18')).toBe(730485);
    expect(D.daysInMonth('0004-02')).toBe(29); // year 4 was a leap year, 1904 too, but 0100 was not
    expect(D.daysInMonth('0100-02')).toBe(28);
    expect(D.isISODate('0100-02-29')).toBe(false);
    expect(D.weekday('0001-01-01')).toBe(1); // proleptic Gregorian: Monday
  });

  it('leap years and month ends', () => {
    expect(D.daysInMonth('2100-02')).toBe(28);
    expect(D.daysInMonth('2000-02')).toBe(29);
    expect(D.addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(D.addDays('2028-02-29', 1)).toBe('2028-03-01');
    expect(D.diffDays('2028-02-01', '2028-03-01')).toBe(29);
    expect(D.monthEnd('2028-02-10')).toBe('2028-02-29');
    expect(D.daysInclusive('2026-12-18', '2026-12-31')).toBe(14);
    expect(D.daysInclusive('2026-12-31', '2026-12-18')).toBe(0);
    expect(D.addMonths('2026-01', -1)).toBe('2025-12');
    expect(D.dayInMonth('2028-02', 30)).toBe('2028-02-29');
    expect(D.dayInMonth('2026-12', 0)).toBe('2026-12-01');
    expect(D.dayInMonth('2026-12', Number.NaN)).toBe('2026-12-01');
  });

  it('weekStartOf tolerates a week start outside 0..6 (7 = Sunday, ISO style)', () => {
    expect(D.weekStartOf('2026-12-13', 7)).toBe('2026-12-13'); // Sunday
    expect(D.weekStartOf('2026-12-18', 7)).toBe('2026-12-13');
    expect(D.weekStartOf('2026-12-18', 8)).toBe('2026-12-14');
    expect(D.weekStartOf('2026-12-18', -6)).toBe('2026-12-14');
    expect(D.weekStartOf('2026-12-13', 8)).toBe('2026-12-07'); // a Sunday, Monday start
    expect(D.weekStartOf('2026-12-13', 1)).toBe('2026-12-07');
  });

  it('pay dates at year end and in February of a leap year', () => {
    expect(D.nextPayDate('2026-12-31', [31])).toBe('2027-01-31');
    expect(D.nextPayDate('2027-01-31', [31])).toBe('2027-02-28');
    expect(D.nextPayDate('2028-02-28', [31])).toBe('2028-02-29');
    expect(D.payDatesInMonth('2026-12', [31, 15, 15])).toEqual(['2026-12-15', '2026-12-31']);
  });
});

describe('format: edge cases (review)', () => {
  it('money never prints NaN or Infinity', () => {
    expect(formatMoney(Number.NaN)).toBe('—');
    expect(formatMoney(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatMoney(-0)).toBe('$0');
    expect(formatMoney(5)).toBe('$0.05');
    expect(formatMoney(-50, { cents: 'never' })).toBe('−$1'); // rounds half away from zero, like +50
    expect(formatMoney(50, { cents: 'never' })).toBe('$1');
    expect(formatMoney(100000000)).toBe('$1,000,000');
  });

  it('dates in years below 100 and bad input do not throw or shift', () => {
    expect(formatDate('0026-12-18', 'medium')).toBe('Dec 18, 26');
    expect(formatDate('not-a-date', 'short')).toBe('not-a-date');
    expect(formatDate('2028-02-29', 'long')).toBe('Tuesday, Feb 29');
  });
});
