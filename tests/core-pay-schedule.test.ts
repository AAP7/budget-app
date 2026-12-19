import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import * as D from '../src/core/dates';
import { projectLowest, affordCheck } from '../src/core/afford';
import { monthSummary, usualPaycheck, monthlyFromPaycheck } from '../src/core/money';
import { paycheckReceipt, extraPaycheckInfo } from '../src/core/receipt';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { emptyState, materialize, openStore, validField } from '../src/core/store';
import { formatHlc } from '../src/core/hlc';
import { formFromPlan, planPatchFromForm, scheduleFromForm, nextFriday, dayLabel } from '../src/ui/lib/payForm';
import type { PaySchedule, Plan, State } from '../src/core/types';
import { rng, world } from './core-helpers';

const weekly = (anchor: string): PaySchedule => ({ kind: 'weekly', anchor });
const biweekly = (anchor: string): PaySchedule => ({ kind: 'biweekly', anchor });
const every = (n: number, anchor: string): PaySchedule => ({ kind: 'everyNDays', every: n, anchor });
const days = (...d: number[]): PaySchedule => ({ kind: 'monthlyDays', days: d });

/** Brute force: walk day by day from the anchor, in both directions. */
function bruteDates(anchor: string, period: number, ym: string): string[] {
  const out: string[] = [];
  for (let d = D.monthStart(ym); d <= D.monthEnd(ym); d = D.addDays(d, 1)) {
    if ((((D.diffDays(anchor, d) % period) + period) % period) === 0) out.push(d);
  }
  return out;
}

describe('repeating schedules: anchor arithmetic', () => {
  it('weekly from a future anchor, Dec → Jan crossing, 4 and 5 paycheck months', () => {
    const sc = weekly('2027-01-01'); // a Friday, after "today"
    expect(D.payDatesInMonth('2026-12', sc)).toEqual(['2026-12-04', '2026-12-11', '2026-12-18', '2026-12-25']);
    expect(D.payDatesInMonth('2027-01', sc)).toEqual(['2027-01-01', '2027-01-08', '2027-01-15', '2027-01-22', '2027-01-29']);
    expect(D.nextPayDate('2026-12-19', sc)).toBe('2026-12-25');
    expect(D.nextPayDate('2026-12-25', sc)).toBe('2027-01-01'); // strictly after
    expect(D.nextPayDate('2026-12-31', sc)).toBe('2027-01-01');
    expect(D.paychecksIn('2026-12', sc)).toBe(4);
    expect(D.paychecksIn('2027-01', sc)).toBe(5);
  });

  it('every two weeks from a past anchor years ago, and 3-paycheck months', () => {
    const sc = biweekly('2019-01-04'); // a Friday 8 years back
    expect(D.payDatesInMonth('2027-01', sc)).toEqual(bruteDates('2019-01-04', 14, '2027-01'));
    const sc2 = biweekly('2027-01-01');
    expect(D.payDatesInMonth('2027-01', sc2)).toEqual(['2027-01-01', '2027-01-15', '2027-01-29']);
    expect(D.payDatesInMonth('2027-02', sc2)).toEqual(['2027-02-12', '2027-02-26']);
    expect(D.payDatesInMonth('2026-12', sc2)).toEqual(['2026-12-04', '2026-12-18']);
    expect(D.nextPayDate('2026-12-19', sc2)).toBe('2027-01-01');
    // Every month has 2 or 3. 2027 starts and ends on a payday (Jan 1, Dec 31): 27 paychecks,
    // three 3-paycheck months; 2028 has the usual 26 with two.
    const year = (y: number) => Array.from({ length: 12 }, (_, i) => D.paychecksIn(D.addMonths(`${y}-01`, i), sc2));
    expect([...year(2027), ...year(2028)].every((c) => c === 2 || c === 3)).toBe(true);
    expect(year(2027).reduce((a, b) => a + b, 0)).toBe(27);
    expect(year(2027).filter((c) => c === 3).length).toBe(3);
    expect(year(2028).reduce((a, b) => a + b, 0)).toBe(26);
    expect(year(2028).filter((c) => c === 3).length).toBe(2);
  });

  it('leap years: Feb 29 is a payday when it falls on the schedule', () => {
    expect(D.payDatesInMonth('2028-02', weekly('2028-02-01'))).toEqual(['2028-02-01', '2028-02-08', '2028-02-15', '2028-02-22', '2028-02-29']);
    expect(D.payDatesInMonth('2027-02', weekly('2027-02-01'))).toEqual(['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22']);
    expect(D.nextPayDate('2028-02-27', every(2, '2028-02-27'))).toBe('2028-02-29');
    expect(D.nextPayDate('2028-02-29', every(2, '2028-02-27'))).toBe('2028-03-02');
    // Anchor on a leap day, looked at from other years.
    expect(D.payDatesInMonth('2031-03', biweekly('2028-02-29'))).toEqual(bruteDates('2028-02-29', 14, '2031-03'));
  });

  it('every N days matches brute force for random anchors in the past and future', () => {
    const r = rng(42);
    for (let i = 0; i < 400; i++) {
      const n = r.int(D.MIN_EVERY_DAYS, D.MAX_EVERY_DAYS);
      const anchor = D.addDays('2026-12-19', r.int(-2000, 2000));
      const ym = D.addMonths('2026-12', r.int(-30, 30));
      const sc = every(n, anchor);
      expect(D.payDatesInMonth(ym, sc)).toEqual(bruteDates(anchor, n, ym));
      const from = D.addDays('2026-12-19', r.int(-900, 900));
      const next = D.nextPayDate(from, sc)!;
      expect(next > from).toBe(true);
      expect(D.diffDays(from, next)).toBeLessThanOrEqual(n);
      expect((((D.diffDays(anchor, next) % n) + n) % n)).toBe(0);
    }
  });

  it('nextPayDates lists the next ones in order', () => {
    expect(D.nextPayDates('2026-12-19', biweekly('2027-01-01'), 3)).toEqual(['2027-01-01', '2027-01-15', '2027-01-29']);
    expect(D.nextPayDates('2026-12-19', days(15, 31), 3)).toEqual(['2026-12-31', '2027-01-15', '2027-01-31']);
    expect(D.nextPayDates('2026-12-19', days(), 3)).toEqual([]);
  });

  it('paychecks per month: the average a plan divides by', () => {
    expect(D.paychecksPerMonth(weekly('2027-01-01'))).toBeCloseTo(52 / 12, 12);
    expect(D.paychecksPerMonth(biweekly('2027-01-01'))).toBeCloseTo(26 / 12, 12);
    expect(D.paychecksPerMonth(every(10, '2027-01-01'))).toBeCloseTo(365.25 / 12 / 10, 12);
    expect(D.paychecksPerMonth(days(15, 31))).toBe(2);
    expect(D.paychecksPerMonth(days(31))).toBe(1);
    expect(D.paychecksPerMonth(days(15, 15, 31))).toBe(2); // duplicates count once
    expect(D.paychecksPerMonth({ payDays: [] })).toBe(0);
  });
});

describe('days of the month', () => {
  it('31 means the last day in short months; duplicates collapse to one date', () => {
    const sc = days(31);
    expect(D.payDatesInMonth('2027-02', sc)).toEqual(['2027-02-28']);
    expect(D.payDatesInMonth('2028-02', sc)).toEqual(['2028-02-29']);
    expect(D.payDatesInMonth('2027-04', sc)).toEqual(['2027-04-30']);
    expect(D.payDatesInMonth('2027-02', days(15, 31, 15))).toEqual(['2027-02-15', '2027-02-28']);
    // 30 and 31 in February are one date but two paychecks.
    expect(D.payDatesInMonth('2027-02', days(30, 31))).toEqual(['2027-02-28']);
    expect(D.paychecksOn('2027-02-28', days(30, 31))).toBe(2);
    expect(D.paychecksIn('2027-02', days(30, 31))).toBe(2);
    expect(D.paychecksOn('2027-02-28', weekly('2027-02-07'))).toBe(1);
    expect(D.paychecksOn('2027-02-27', weekly('2027-02-07'))).toBe(0);
  });

  it('a plan without a schedule behaves exactly as payDays always did', () => {
    const old: Pick<Plan, 'payDays' | 'schedule'> = { payDays: [15, 31] };
    for (const d of ['2026-12-18', '2026-12-31', '2027-01-31', '2028-02-28']) expect(D.nextPayDate(d, old)).toBe(D.nextPayDate(d, [15, 31]));
    expect(D.payDatesInMonth('2027-02', old)).toEqual(['2027-02-15', '2027-02-28']);
    expect(D.payScheduleOf(old)).toEqual(days(15, 31));
    // A schedule wins over payDays; a broken one falls back to payDays.
    expect(D.nextPayDate('2026-12-19', { payDays: [15, 31], schedule: weekly('2027-01-01') })).toBe('2026-12-25');
    expect(D.nextPayDate('2026-12-19', { payDays: [15, 31], schedule: { kind: 'weekly', anchor: 'soon' } as unknown as PaySchedule })).toBe('2026-12-31');
  });
});

describe('isPaySchedule / store validation', () => {
  const bad: unknown[] = [
    null,
    'weekly',
    [],
    {},
    { kind: 'monthly', days: [1] },
    { kind: 'weekly' },
    { kind: 'weekly', anchor: '2027-02-30' },
    { kind: 'weekly', anchor: '2027-1-01' },
    { kind: 'biweekly', anchor: 20270101 },
    { kind: 'everyNDays', every: 1, anchor: '2027-01-01' },
    { kind: 'everyNDays', every: 61, anchor: '2027-01-01' },
    { kind: 'everyNDays', every: 7.5, anchor: '2027-01-01' },
    { kind: 'everyNDays', every: '7', anchor: '2027-01-01' },
    { kind: 'everyNDays', every: 7 },
    { kind: 'monthlyDays', days: [] },
    { kind: 'monthlyDays', days: [0] },
    { kind: 'monthlyDays', days: [32] },
    { kind: 'monthlyDays', days: ['15'] },
    { kind: 'monthlyDays', days: new Array(40).fill(1) },
    { kind: 'monthlyDays' },
  ];
  it('rejects malformed schedules and accepts good ones', () => {
    for (const b of bad) expect(D.isPaySchedule(b), JSON.stringify(b)).toBe(false);
    for (const g of [weekly('2027-01-01'), biweekly('2020-02-29'), every(2, '2027-01-01'), every(60, '2027-01-01'), days(15, 31), days(31)])
      expect(D.isPaySchedule(g)).toBe(true);
    for (const b of bad.filter((x) => x !== null)) expect(validField('plan', 'schedule', b)).toBe(false);
    expect(validField('plan', 'schedule', null)).toBe(true); // clear
    expect(validField('plan', 'paycheck', -1)).toBe(false);
    expect(validField('plan', 'paycheck', NaN)).toBe(false);
    expect(validField('plan', 'paycheck', 250000)).toBe(true);
  });

  it('synced junk is ignored, the last good schedule stays, and nothing downstream crashes', () => {
    const H = (n: number) => formatHlc(n, 0);
    const ops = [
      { hlc: H(1), device: 'a', entity: 'plan' as const, id: 'singleton', value: { monthlyPay: 433333, schedule: biweekly('2027-01-01'), paycheck: 200000 } },
      ...bad.map((b, i) => ({ hlc: H(2 + i), device: 'b', entity: 'plan' as const, id: 'singleton', value: { schedule: b, paycheck: 'x' } })),
    ];
    const s = materialize(ops);
    // null is "clear" and is the only junk that applies... it came first in `bad`, then everything else was refused.
    expect(s.plan.schedule).toBeUndefined();
    expect(s.plan.paycheck).toBe(200000);
    const s2 = materialize(ops.filter((o) => o.value.schedule !== null));
    expect(s2.plan.schedule).toEqual(biweekly('2027-01-01'));
    // A state built by hand with a broken schedule (bypassing the store) still works.
    const hand = emptyState();
    hand.plan = { monthlyPay: 100000, payDays: [15], schedule: { kind: 'everyNDays', every: 0, anchor: 'x' } as unknown as PaySchedule };
    expect(() => monthSummary(hand, '2026-12-19')).not.toThrow();
    expect(monthSummary(hand, '2026-12-19').nextPayday).toBe('2027-01-15');
    expect(() => projectLowest(hand, '2026-12-19', 0)).not.toThrow();
  });

  it('local writes refuse a bad schedule and store a good one', async () => {
    const st = await openStore({ dbName: 'pay-' + Math.random() });
    await expect(st.setPlan({ schedule: { kind: 'weekly', anchor: 'friday' } as unknown as PaySchedule })).rejects.toThrow(TypeError);
    await expect(st.patch('plan', 'singleton', { schedule: { kind: 'everyNDays', every: 100, anchor: '2027-01-01' } })).rejects.toThrow(TypeError);
    await st.patch('plan', 'singleton', { monthlyPay: 433333, schedule: biweekly('2027-01-01'), paycheck: 200000 });
    expect(st.state().plan).toEqual({ monthlyPay: 433333, payDays: [15, 31], schedule: biweekly('2027-01-01'), paycheck: 200000 });
    await st.patch('plan', 'singleton', { schedule: days(1), payDays: [1], paycheck: null });
    expect(st.state().plan).toEqual({ monthlyPay: 433333, payDays: [1], schedule: days(1) });
    st.close();
  });
});

// ------------------------------------------------------------------ money

function payWorld(schedule: PaySchedule | undefined, monthlyPay: number, extra: Partial<Parameters<typeof world>[0]> = {}): State {
  const s = world({
    monthlyPay,
    categories: [
      { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 120000, dueDay: 1 },
      { id: 'food', name: 'Groceries', group: 'everyday', monthlyBudget: 60000 },
      { id: 'pay', name: 'Pay', group: 'income' },
    ],
    ...extra,
  });
  if (schedule) s.plan.schedule = schedule;
  return s;
}

describe('monthly pay from a paycheck', () => {
  it('round(paycheck × paychecks per month)', () => {
    expect(monthlyFromPaycheck(200000, biweekly('2027-01-01'))).toBe(433333);
    expect(monthlyFromPaycheck(100000, weekly('2027-01-01'))).toBe(433333);
    expect(monthlyFromPaycheck(238000, days(15, 31))).toBe(476000);
    expect(monthlyFromPaycheck(100000, every(10, '2027-01-01'))).toBe(304375);
    expect(usualPaycheck({ monthlyPay: 433333, payDays: [], schedule: biweekly('2027-01-01') })).toBe(200000);
    expect(usualPaycheck({ monthlyPay: 476000, payDays: [15, 31] })).toBe(238000);
    expect(usualPaycheck({ monthlyPay: 476000, payDays: [] })).toBe(0);
  });
});

describe('paycheck receipt with repeating schedules', () => {
  const sc = biweekly('2027-01-01');
  const withPay = (date: string, amount = 200000) => {
    const s = payWorld(sc, 433333);
    s.txns.p = { id: 'p', date, amount, payee: 'Payroll', accountId: 'chq', categoryId: 'pay', reviewed: true };
    return s;
  };

  it('a usual paycheck gets monthly plan ÷ 26/12', () => {
    const r = paycheckReceipt(withPay('2027-01-15'), 'p')!;
    expect(r.expected).toBe(200000);
    expect(r.extra).toBe(false);
    expect(r.short).toBe(false);
    // 1,200 / 2.1667 = 553.85 → $554; 600 / 2.1667 = 276.92 → $277
    expect(r.lines.map((l) => l.amount)).toEqual([55400, 27700, 0, 116900]);
    expect(r.lines.reduce((a, l) => a + l.amount, 0)).toBe(200000);
  });

  it('2-paycheck month: both are usual; 3-paycheck month: the 3rd is extra with nothing planned', () => {
    for (const d of ['2027-02-12', '2027-02-26', '2027-01-01', '2027-01-15']) expect(paycheckReceipt(withPay(d), 'p')!.extra, d).toBe(false);
    const r = paycheckReceipt(withPay('2027-01-29'), 'p')!;
    expect(r.extra).toBe(true);
    expect(r.short).toBe(false);
    expect(r.suggestion).toBeNull();
    expect(r.lines.map((l) => l.amount)).toEqual([0, 0, 0, 200000]);
    expect(r.note).toMatch(/^3rd paycheck this month: nothing is planned for it yet\./);
    expect(r.lines[3].sub).toBe('Extra paycheck this month');
  });

  it('a deposit a day or two off its payday still counts as that payday', () => {
    expect(paycheckReceipt(withPay('2027-01-28'), 'p')!.extra).toBe(true); // early for Jan 29
    expect(paycheckReceipt(withPay('2026-12-31'), 'p')!.extra).toBe(false); // early for Jan 1: 1st of January
    expect(extraPaycheckInfo(withPay('2027-01-29'), '2027-01-29')).toEqual({ index: 3, usual: 2, inMonth: 3 });
  });

  it('weekly: the 5th paycheck is extra', () => {
    const s = payWorld(weekly('2027-01-01'), 433333);
    s.txns.p = { id: 'p', date: '2027-01-29', amount: 100000, payee: 'Payroll', accountId: 'chq', categoryId: 'pay', reviewed: true };
    const r = paycheckReceipt(s, 'p')!;
    expect(r.extra).toBe(true);
    expect(r.note).toMatch(/^5th paycheck this month/);
    s.txns.p.date = '2027-01-22';
    expect(paycheckReceipt(s, 'p')!).toMatchObject({ extra: false, expected: 100000 });
  });

  it('twice a month and old payDays plans are unchanged (never extra)', () => {
    const s = payWorld(undefined, 476000, { payDays: [15, 31] });
    s.txns.p = { id: 'p', date: '2027-01-15', amount: 238000, payee: 'Payroll', accountId: 'chq', categoryId: 'pay', reviewed: true };
    const old = paycheckReceipt(s, 'p')!;
    expect(old).toMatchObject({ extra: false, expected: 238000 });
    expect(old.lines.map((l) => l.amount)).toEqual([60000, 30000, 0, 148000]);
    s.plan.schedule = days(15, 31);
    expect(paycheckReceipt(s, 'p')!.lines).toEqual(old.lines);
  });

  it('short paychecks still trim as before, against the usual paycheck', () => {
    const r = paycheckReceipt(withPay('2027-01-15', 150000), 'p')!;
    expect(r).toMatchObject({ short: true, shortBy: 50000 });
    expect(r.lines.map((l) => l.amount)).toEqual([55400, 27700, 0, 66900]);
  });

  it('the suggestion per month uses the average number of paychecks', () => {
    const s = withPay('2027-01-15');
    s.goals.g = { id: 'g', name: 'Trip', target: 300000, saved: 0, targetMonth: '2027-06', monthly: 0 };
    const r = paycheckReceipt(s, 'p')!;
    expect(r.suggestion).not.toBeNull();
    // $500/month short over Feb–Jun → $116 per paycheck × 26/12 = $251.33
    expect(r.suggestion!.amount).toBe(Math.min(116900 - (116900 % 100), Math.ceil(60000 / (26 / 12) / 100) * 100));
    expect(r.suggestion!.monthlyIncrease).toBe(Math.round(r.suggestion!.amount * (26 / 12)));
    expect(Number.isInteger(r.suggestion!.monthlyIncrease)).toBe(true);
  });
});

describe('afford projection uses the real pay dates', () => {
  const acct = [{ id: 'chq', openingBalance: 0, balanceDate: '2026-12-01' }];

  it('every two weeks: pays on Jan 1 and projects to the day before Jan 15', () => {
    const s = payWorld(biweekly('2027-01-01'), 433333, { accounts: acct, categories: [{ id: 'r', name: 'Rent', group: 'bills', monthlyBudget: 250000, dueDay: 31 }] });
    const low = projectLowest(s, '2026-12-20', 0);
    expect(low.until).toBe('2027-01-14');
    // Rent Dec 31 −2,500 (lowest), +2,000 on Jan 1.
    expect(low).toMatchObject({ balance: -250000, date: '2026-12-31' });
    // Twice a month on the same money pays half (2,166.67) on Dec 31 itself, so that day nets −333.33.
    const old = payWorld(undefined, 433333, { accounts: acct, payDays: [15, 31], categories: [{ id: 'r', name: 'Rent', group: 'bills', monthlyBudget: 250000, dueDay: 31 }] });
    expect(projectLowest(old, '2026-12-20', 0)).toMatchObject({ balance: -33333, date: '2026-12-31', until: '2027-01-14' });
  });

  it('weekly: each paycheck is monthly ÷ 52/12 on its own Friday', () => {
    const s = payWorld(weekly('2027-01-01'), 433333, { accounts: acct, categories: [{ id: 'r', name: 'Rent', group: 'bills', monthlyBudget: 150000, dueDay: 1 }] });
    s.txns.rentpaid = { id: 'rentpaid', date: '2026-12-01', amount: -150000, payee: 'Rent', accountId: 'other', categoryId: 'r', reviewed: true };
    // Dec 20 → next Dec 25 → after Jan 1 → until Dec 31. Only Dec 25 pays: +1,000.
    const low = projectLowest(s, '2026-12-20', 30000);
    expect(low).toMatchObject({ balance: -30000, date: '2026-12-20', until: '2026-12-31' });
    const at = projectLowest(s, '2026-12-26', 0); // next Jan 1, after Jan 8: Jan 1 +1,000, rent −1,500
    expect(at).toMatchObject({ until: '2027-01-07', balance: -50000, date: '2027-01-01' });
    expect(affordCheck(s, '2026-12-26', 0).lowest.until).toBe('2027-01-07');
  });

  it('home "next paycheck" follows the schedule', () => {
    expect(monthSummary(payWorld(biweekly('2027-01-01'), 433333), '2026-12-19').nextPayday).toBe('2027-01-01');
    expect(monthSummary(payWorld(every(10, '2026-12-10'), 300000), '2026-12-19').nextPayday).toBe('2026-12-20');
  });

  it('example data is still twice a month (15th and last day)', () => {
    const ex = materialize(exampleOps('dev'));
    expect(ex.plan.schedule).toBeUndefined();
    expect(D.payScheduleOf(ex.plan)).toEqual(days(15, 31));
    expect(monthSummary(ex, EXAMPLE_TODAY).nextPayday).toBe('2026-12-31');
  });
});

// ------------------------------------------------------------------ the form

describe('pay form', () => {
  const T = '2026-12-19'; // a Saturday
  it('old plans read as Twice a month / Monthly / Custom dates', () => {
    expect(formFromPlan({ monthlyPay: 476000, payDays: [15, 31] }, T)).toMatchObject({ choice: 'twice', twice: [15, 31], paycheck: 238000 });
    expect(formFromPlan({ monthlyPay: 300000, payDays: [31] }, T)).toMatchObject({ choice: 'monthly', monthlyDay: 31, paycheck: 300000 });
    expect(formFromPlan({ monthlyPay: 300000, payDays: [1, 10, 20] }, T)).toMatchObject({ choice: 'custom', customMode: 'dates', customDays: [1, 10, 20] });
  });

  it('repeating plans show the next payday (today counts)', () => {
    const f = formFromPlan({ monthlyPay: 433333, payDays: [15, 31], schedule: biweekly('2020-01-03'), paycheck: 200000 }, T);
    expect(f.choice).toBe('biweekly');
    expect(f.paycheck).toBe(200000);
    expect(D.nextPayDate(D.addDays(T, -1), biweekly('2020-01-03'))).toBe(f.nextPayday);
    expect(formFromPlan({ monthlyPay: 1, payDays: [], schedule: every(9, T) }, T)).toMatchObject({ choice: 'custom', customMode: 'every', everyDays: 9, nextPayday: T });
    // A typed paycheck that no longer matches monthlyPay (changed elsewhere) is re-derived.
    expect(formFromPlan({ monthlyPay: 500000, payDays: [], schedule: biweekly('2027-01-01'), paycheck: 200000 }, T).paycheck).toBe(230769);
  });

  it('an untouched form saves the same monthly pay to the cent', () => {
    const f = formFromPlan({ monthlyPay: 476001, payDays: [15, 31] }, T);
    const r = planPatchFromForm(f, T);
    expect(r).toEqual({ patch: { monthlyPay: 476001, schedule: days(15, 31), paycheck: 238001, payDays: [15, 31] }, monthlyPay: 476001 });
  });

  it('weekly / every 2 weeks / custom turn a paycheck into monthly pay', () => {
    const f = formFromPlan({ monthlyPay: 0, payDays: [15, 31] }, T);
    expect(f.nextPayday).toBe('2026-12-25');
    expect(nextFriday('2026-12-25')).toBe('2027-01-01');
    f.choice = 'weekly';
    f.paycheck = 100000;
    expect(planPatchFromForm(f, T)).toEqual({ patch: { monthlyPay: 433333, schedule: weekly('2026-12-25'), paycheck: 100000 }, monthlyPay: 433333 });
    f.choice = 'biweekly';
    f.paycheck = 200000;
    expect(planPatchFromForm(f, T)).toMatchObject({ monthlyPay: 433333 });
    f.choice = 'custom';
    f.customMode = 'every';
    f.everyDays = 10;
    expect(planPatchFromForm(f, T)).toMatchObject({ patch: { schedule: every(10, '2026-12-25') }, monthlyPay: 608750 });
    f.customMode = 'dates';
    f.customDays = [20, 5, 5];
    f.monthlyPay = 300000;
    expect(planPatchFromForm(f, T)).toEqual({ patch: { monthlyPay: 300000, schedule: days(5, 20), paycheck: null, payDays: [5, 20] }, monthlyPay: 300000 });
  });

  it('explains what is missing', () => {
    const f = formFromPlan({ monthlyPay: 0, payDays: [15, 31] }, T);
    expect(planPatchFromForm(f, T)).toEqual({ error: 'Enter how much each paycheck is.' });
    f.paycheck = 100000;
    f.twice = [15, 15];
    expect(planPatchFromForm(f, T)).toEqual({ error: 'Pick two different paydays.' });
    f.choice = 'weekly';
    f.nextPayday = '';
    expect(scheduleFromForm(f, T)).toEqual({ error: 'Pick the date of your next payday.' });
    f.nextPayday = '2029-01-01';
    expect(scheduleFromForm(f, T)).toEqual({ error: 'Pick a payday within a year of today.' });
    f.choice = 'custom';
    f.customMode = 'every';
    f.nextPayday = T;
    for (const n of [1, 61, 2.5, NaN]) {
      f.everyDays = n;
      expect('error' in scheduleFromForm(f, T)).toBe(true);
    }
    f.customMode = 'dates';
    f.customDays = [];
    expect(scheduleFromForm(f, T)).toEqual({ error: 'Pick at least one day of the month.' });
  });

  it('day labels', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 30, 31].map(dayLabel)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '30th', 'Last day']);
  });
});
