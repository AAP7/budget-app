// Auto-fill from bank history. All data here is small and made up (fake payees, fake amounts).
import { describe, expect, it } from 'vitest';
import { addDays, payDatesInMonth } from '../src/core/dates';
import { autofill, detectPay, payMatchesPlan, payWords, planFromDetection, suggestBudgets, tidyUp } from '../src/core/autofill';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import type { Category, Txn } from '../src/core/types';
import { rng, world } from './core-helpers';

const TODAY = '2026-12-18';
const accounts = [
  { id: 'chq', kind: 'chequing' as const },
  { id: 'card', kind: 'credit' as const },
];
const baseCats: Partial<Category>[] = [
  { id: 'pay', group: 'income' },
  { id: 'food', name: 'Groceries', group: 'everyday' },
  { id: 'fun', name: 'Fun', group: 'everyday', monthlyBudget: 12000 },
  { id: 'rent', name: 'Rent', group: 'bills' },
  { id: 'move', group: 'transfer' },
];

/** Deposits every `period` days back from `last`, `n` of them. */
function every(last: string, period: number, n: number, amount: number, extra: Partial<Txn> = {}): Partial<Txn>[] {
  return Array.from({ length: n }, (_, i) => ({ date: addDays(last, -i * period), amount, payee: 'PAYROLL DEP. FAKECO', categoryId: null, ...extra }));
}

describe('detectPay', () => {
  it('reads every 2 weeks from uncategorised payroll deposits', () => {
    const s = world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 8, 77991) });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule).toEqual({ kind: 'biweekly', anchor: '2026-12-11' });
    expect(d.paycheck).toBe(77991);
    expect(d.monthlyPay).toBe(Math.round((77991 * 26) / 12));
    expect(d.confidence).toBe('high');
    expect(d.evidence.deposits).toBe(8);
    expect(payWords(d)).toBe('$779.91 every 2 weeks');
  });

  it('reads weekly from an income category with any payee', () => {
    const s = world({ accounts, categories: baseCats, txns: every('2026-12-17', 7, 10, 41250, { payee: 'Fake Diner Ltd', categoryId: 'pay' }) });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule).toEqual({ kind: 'weekly', anchor: '2026-12-17' });
    expect(d.paycheck).toBe(41250);
  });

  it('reads twice a month (15th and last day), with weekend shifts', () => {
    const dates = ['2026-08-14', '2026-08-31', '2026-09-15', '2026-09-30', '2026-10-15', '2026-10-30', '2026-11-13', '2026-11-30', '2026-12-15'];
    const s = world({ accounts, categories: baseCats, txns: dates.map((date) => ({ date, amount: 190000, payee: 'Payroll deposit', categoryId: 'pay' })) });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule).toEqual({ kind: 'monthlyDays', days: [15, 31] });
    expect(d.monthlyPay).toBe(380000);
    expect(payWords(d)).toBe('$1,900 twice a month');
  });

  it('reads monthly on one day', () => {
    const dates = ['2026-07-25', '2026-08-25', '2026-09-25', '2026-10-23', '2026-11-25', '2026-12-15'].slice(0, 5);
    const s = world({ accounts, categories: baseCats, txns: dates.map((date) => ({ date, amount: 420000, payee: 'Salary fake corp', categoryId: null })) });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule).toEqual({ kind: 'monthlyDays', days: [25] });
    expect(d.monthlyPay).toBe(420000);
    expect(payWords(d)).toBe('$4,200 on the 25th of each month');
  });

  it('survives 1-3 day shifts, a missed paycheck, a bonus and small side deposits', () => {
    const txns = every('2026-12-11', 14, 10, 77991);
    txns[2].date = addDays(txns[2].date as string, -3); // holiday: paid early
    txns[4].date = addDays(txns[4].date as string, 1);
    txns.splice(6, 1); // a missed paycheck
    txns[0].amount = 78500; // small raise
    txns.push({ date: '2026-11-20', amount: 250000, payee: 'PAYROLL DEP. FAKECO', categoryId: null }); // bonus
    txns.push({ date: '2026-12-11', amount: 5000, payee: 'PAYROLL DEP. FAKECO', categoryId: null }); // expense top-up same day
    txns.push(...[3, 9, 22].map((d) => ({ date: `2026-11-${String(d).padStart(2, '0')}`, amount: 2000, payee: 'E-transfer fake friend', categoryId: 'pay' })));
    const s = world({ accounts, categories: baseCats, txns });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule).toEqual({ kind: 'biweekly', anchor: '2026-12-11' });
    expect(d.paycheck).toBe(77991);
    expect(d.evidence.missed).toBe(1);
    expect(d.evidence.skipped).toBeGreaterThanOrEqual(1);
  });

  it('random shifts and a missed paycheck never change the schedule (50 seeds)', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const r = rng(seed);
      const period = r.pick([7, 14] as const);
      const last = addDays('2026-12-18', -r.int(0, period - 1));
      const txns = every(last, period, period === 7 ? 16 : 9, r.int(30000, 300000));
      for (const t of txns.slice(1)) if (r.next() < 0.3) t.date = addDays(t.date as string, r.int(-3, 2));
      txns.splice(r.int(2, txns.length - 2), 1);
      const d = detectPay(world({ accounts, categories: baseCats, txns }), TODAY)!;
      expect(d?.schedule, `seed ${seed}`).toEqual({ kind: period === 7 ? 'weekly' : 'biweekly', anchor: last });
    }
  });

  it('anchors on the most recent payday even when it came a day early', () => {
    const txns = every('2026-12-11', 14, 6, 50000);
    txns[0].date = '2026-12-10';
    const d = detectPay(world({ accounts, categories: baseCats, txns }), TODAY)!;
    expect(d.schedule).toEqual({ kind: 'biweekly', anchor: '2026-12-11' });
  });

  it('says nothing without enough evidence or a clear pattern', () => {
    expect(detectPay(world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 2, 77991) }), TODAY)).toBeNull();
    const r = rng(7);
    const random = Array.from({ length: 8 }, () => ({ date: addDays(TODAY, -r.int(1, 150)), amount: r.int(1000, 300000), payee: 'Payroll misc', categoryId: null }));
    expect(detectPay(world({ accounts, categories: baseCats, txns: random }), TODAY)).toBeNull();
    // Not pay: deposits to a card, transfers, future dates, deleted rows.
    expect(detectPay(world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 6, 77991, { accountId: 'card' }) }), TODAY)).toBeNull();
    expect(detectPay(world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 6, 77991, { categoryId: 'move' }) }), TODAY)).toBeNull();
    expect(detectPay(world({ accounts, categories: baseCats, txns: every('2027-03-05', 14, 6, 77991) }), TODAY)).toBeNull();
    expect(detectPay(world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 6, 77991, { deleted: true }) }), TODAY)).toBeNull();
  });

  it('picks the new schedule after a job change', () => {
    const old = ['2026-06-15', '2026-06-30', '2026-07-15', '2026-07-31', '2026-08-14'].map((date) => ({ date, amount: 150000, payee: 'Payroll old fake', categoryId: 'pay' }));
    const s = world({ accounts, categories: baseCats, txns: [...old, ...every('2026-12-11', 14, 7, 90000, { payee: 'Payroll dep new fake' })] });
    const d = detectPay(s, TODAY)!;
    expect(d.schedule.kind).toBe('biweekly');
    expect(d.paycheck).toBe(90000);
    // Pay that stopped months ago is not today's pay.
    expect(detectPay(world({ accounts, categories: baseCats, txns: [...old, { date: '2026-12-10', amount: -500 }] }), TODAY)).toBeNull();
  });

  it('finds the example budget pay (15th and last day, $2,380)', () => {
    const d = detectPay(materialize(exampleOps('dev-test')), EXAMPLE_TODAY)!;
    expect(d.schedule).toEqual({ kind: 'monthlyDays', days: [15, 31] });
    expect(d.paycheck).toBe(238000);
    expect(payMatchesPlan(d, materialize(exampleOps('dev-test')).plan)).toBe(true);
  });

  it('payMatchesPlan compares paydays and the paycheck', () => {
    const d = detectPay(world({ accounts, categories: baseCats, txns: every('2026-12-11', 14, 8, 77991) }), TODAY)!;
    expect(payMatchesPlan(d, planFromDetection(d))).toBe(true);
    expect(payMatchesPlan(d, { ...planFromDetection(d), schedule: { kind: 'biweekly', anchor: '2026-11-27' } })).toBe(true);
    expect(payMatchesPlan(d, { ...planFromDetection(d), schedule: { kind: 'biweekly', anchor: '2026-12-04' } })).toBe(false);
    expect(payMatchesPlan(d, { monthlyPay: 400000, payDays: [15, 31] })).toBe(false);
    // A detected schedule produces real paydays.
    expect(payDatesInMonth('2026-12', planFromDetection(d))).toEqual(['2026-12-11', '2026-12-25']);
  });
});

describe('suggestBudgets', () => {
  const spendTxns = (): Partial<Txn>[] => [
    // Groceries: Sep 400.10, Oct 455.00, Nov 380.00 (+ a one-off that never counts) → median 400.10 → $410.
    { date: '2026-09-04', amount: -25010, categoryId: 'food', accountId: 'card' },
    { date: '2026-09-20', amount: -15000, categoryId: 'food', accountId: 'card' },
    { date: '2026-10-10', amount: -45500, categoryId: 'food', accountId: 'card' },
    { date: '2026-11-08', amount: -38000, categoryId: 'food', accountId: 'card' },
    { date: '2026-11-09', amount: -90000, categoryId: 'food', accountId: 'card', oneOff: true },
    // Fun has a budget the person set: suggested, never filled.
    { date: '2026-10-11', amount: -9000, categoryId: 'fun' },
    { date: '2026-11-11', amount: -9500, categoryId: 'fun' },
    // Rent: same each month.
    { date: '2026-09-01', amount: -145000, categoryId: 'rent', payee: 'Fake Property Mgmt' },
    { date: '2026-10-01', amount: -145000, categoryId: 'rent', payee: 'Fake Property Mgmt' },
    { date: '2026-11-02', amount: -145000, categoryId: 'rent', payee: 'Fake Property Mgmt' },
    // An uncategorised monthly charge.
    { date: '2026-09-12', amount: -1649, payee: 'FAKEFLIX.COM', categoryId: null, accountId: 'card' },
    { date: '2026-10-12', amount: -1649, payee: 'FAKEFLIX.COM', categoryId: null, accountId: 'card' },
    { date: '2026-11-13', amount: -1649, payee: 'FAKEFLIX.COM', categoryId: null, accountId: 'card' },
    { date: '2026-12-12', amount: -1649, payee: 'FAKEFLIX.COM', categoryId: null, accountId: 'card' },
    // Weekly coffee: not a bill.
    ...[9, 16, 23, 30].flatMap((d) => ['09', '10', '11'].map((m) => ({ date: `2026-${m}-${String(Math.min(d, 28)).padStart(2, '0')}`, amount: -500, payee: 'Fake Beans', categoryId: null }))),
    // History starts Sep 1 and goes to today.
    { date: '2026-12-17', amount: -300, categoryId: 'food' },
  ];

  it('everyday: median of the last 3 full months, rounded up tidily, one-offs left out', () => {
    const s = world({ accounts, categories: baseCats, txns: spendTxns() });
    const r = suggestBudgets(s, TODAY);
    const food = r.categories.find((c) => c.categoryId === 'food')!;
    expect(food).toMatchObject({ amount: 41000, current: 0, months: 3, group: 'everyday' });
    expect(r.categories.find((c) => c.categoryId === 'fun')).toMatchObject({ amount: 9000, current: 12000 });
  });

  it('bills: monthly amount and due day; new monthly charges are listed as suggestions', () => {
    const r = suggestBudgets(world({ accounts, categories: baseCats, txns: spendTxns() }), TODAY);
    expect(r.categories.find((c) => c.categoryId === 'rent')).toMatchObject({ amount: 145000, dueDay: 1, group: 'bills' });
    expect(r.newBills).toEqual([{ name: 'FAKEFLIX.COM', amount: 1649, dueDay: 12, months: 4 }]);
  });

  it('needs enough history', () => {
    // Only November is in the history: no everyday suggestion from one month.
    const txns = spendTxns().filter((t) => (t.date as string) >= '2026-11-01');
    const r = suggestBudgets(world({ accounts, categories: baseCats, txns }), TODAY);
    expect(r.categories.find((c) => c.categoryId === 'food')).toBeUndefined();
    expect(r.categories.find((c) => c.categoryId === 'rent')).toBeUndefined();
    expect(r.newBills).toEqual([]);
    expect(suggestBudgets(world({ accounts, categories: baseCats }), TODAY)).toEqual({ categories: [], newBills: [] });
  });

  it('tidyUp', () => {
    expect([0, -5, 1, 4001, 9999, 10001, 40010, 50001, 199999, 200001].map(tidyUp)).toEqual([0, 0, 500, 4500, 10000, 11000, 41000, 52500, 200000, 205000]);
  });
});

describe('autofill', () => {
  it('fills pay only when there is none, and only $0 budgets', () => {
    const txns = [...every('2026-12-11', 14, 8, 77991), ...[
      { date: '2026-09-01', amount: -20000, categoryId: 'food' },
      { date: '2026-10-05', amount: -30000, categoryId: 'food' },
      { date: '2026-11-05', amount: -25000, categoryId: 'food' },
      { date: '2026-10-05', amount: -30000, categoryId: 'fun' },
      { date: '2026-11-05', amount: -25000, categoryId: 'fun' },
    ]];
    const s = world({ accounts, categories: baseCats, txns, monthlyPay: 0 });
    // History from Jul 31 (first paycheck) covers Sep-Nov.
    const r = autofill(s, TODAY);
    expect(r.plan).toMatchObject({ monthlyPay: Math.round((77991 * 26) / 12), schedule: { kind: 'biweekly', anchor: '2026-12-11' }, paycheck: 77991 });
    expect(r.categories).toEqual([{ id: 'food', patch: { monthlyBudget: 25000 } }]);
    expect(r.line).toBe('Filled in from your bank file: $779.91 every 2 weeks, and budgets for 1 category.');

    const set = world({ accounts, categories: baseCats, txns, monthlyPay: 300000 });
    const r2 = autofill(set, TODAY);
    expect(r2.plan).toBeNull();
    expect(r2.pay).not.toBeNull();
    expect(r2.line).toBe('Filled in from your bank file: budgets for 1 category.');
  });

  it('fills a bill amount and a missing due day, never a set due day', () => {
    const txns = ['2026-09-03', '2026-10-03', '2026-11-04'].map((date) => ({ date, amount: -6500, categoryId: 'phone' }));
    const cats = [...baseCats, { id: 'phone', name: 'Phone', group: 'bills' as const }, { id: 'net', name: 'Internet', group: 'bills' as const, dueDay: 20 }];
    txns.push(...['2026-10-10', '2026-11-10'].map((date) => ({ date, amount: -9000, categoryId: 'net' })));
    const r = autofill(world({ accounts, categories: cats, txns, monthlyPay: 100 }), TODAY);
    expect(r.categories).toEqual([
      { id: 'net', patch: { monthlyBudget: 9000 } },
      { id: 'phone', patch: { monthlyBudget: 6500, dueDay: 3 } },
    ]);
  });

  it('does nothing on the example budget (everything is already set)', () => {
    const r = autofill(materialize(exampleOps('dev-test')), EXAMPLE_TODAY);
    expect(r).toMatchObject({ plan: null, categories: [], line: '' });
  });
});
