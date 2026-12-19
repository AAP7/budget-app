import { describe, expect, it } from 'vitest';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import { goalsSummary, monthSummary, UNCATEGORISED } from '../src/core/money';
import { latestPaycheck, paycheckReceipt } from '../src/core/receipt';
import { earliestMonth, monthOverview, type MonthOverview } from '../src/core/overview';
import type { PaySchedule, State } from '../src/core/types';
import { world } from './core-helpers';

const $ = (d: number) => Math.round(d * 100);
const rows = (o: MonthOverview, key: 'bills' | 'everyday') => o.spending.find((g) => g.key === key)?.rows ?? [];

describe('monthOverview: example world', () => {
  const s = materialize(exampleOps('dev-a'));
  const o = monthOverview(s, '2026-12', EXAMPLE_TODAY);
  const m = monthSummary(s, EXAMPLE_TODAY);

  it('December so far', () => {
    expect(o.current).toBe(true);
    expect(o.through).toBe(EXAMPLE_TODAY);
    expect(o.moneyIn).toBe($(2380));
    expect(o.incomeBy).toMatchObject([{ categoryId: 'ex-pay', name: 'Paycheck', amount: $(2380) }]);
    expect(o.spent).toBe($(2996));
    expect(o.saved).toBe($(400));
    expect(o.transfers).toBe($(540));
    expect(o.kept).toBeNull();
  });

  it('left after next paycheck: expected pay − spent − saved − bills still due − savings still to move', () => {
    expect(o.outlook).toEqual({
      expected: $(4760),
      paychecksLeft: 1,
      nextPayday: '2026-12-31',
      paycheck: $(2380),
      billsDue: $(96), // Hydro
      savingsToMove: $(400), // $800 planned, $400 moved
      left: $(4760 - 2996 - 400 - 96 - 400),
    });
    // The same money Budget shows as "Not planned yet" plus everyday still left.
    expect(o.outlook!.left).toBe(m.pay.notPlanned + m.safeToSpend);
  });

  it('agrees with Home, Budget, Savings and the receipt', () => {
    expect(o.spent).toBe(m.spent);
    expect(o.spending.map((g) => g.total)).toEqual([m.billsPaid, m.everydaySpent]);
    expect(o.saved).toBe(goalsSummary(s, EXAMPLE_TODAY).savedByMonth.at(-1)!.amount);
    expect(o.moneyIn).toBe(paycheckReceipt(s, latestPaycheck(s)!.id)!.amount);
    expect(o.outlook!.paycheck).toBe(paycheckReceipt(s, latestPaycheck(s)!.id)!.expected);
    for (const g of o.spending) expect(g.rows.reduce((n, r) => n + r.amount, 0)).toBe(g.total);
    // Everyday rows and bars are Budget's rows, minus the ones with nothing spent.
    const budgetRows = m.everyday.filter((r) => r.spent !== 0).map((r) => ({ id: r.id, spent: r.spent, budget: r.budget, pct: r.pct, warn: r.warn }));
    const ours = rows(o, 'everyday').map((r) => ({ id: r.categoryId, spent: r.amount, budget: r.budget, pct: r.pct, warn: r.warn }));
    expect(ours.sort((a, b) => a.id.localeCompare(b.id))).toEqual(budgetRows.sort((a, b) => a.id.localeCompare(b.id)));
  });

  it('groups bills first, then everyday, largest first', () => {
    expect(o.spending.map((g) => g.key)).toEqual(['bills', 'everyday']);
    expect(rows(o, 'bills')[0]).toMatchObject({ categoryId: 'ex-rent', name: 'Rent', amount: $(1450), budget: $(1450), pct: 1, warn: false });
    expect(rows(o, 'everyday').find((r) => r.categoryId === 'ex-fun')).toMatchObject({ amount: $(371), budget: $(500) });
    for (const g of o.spending) for (let i = 1; i < g.rows.length; i++) expect(g.rows[i - 1].amount).toBeGreaterThanOrEqual(g.rows[i].amount);
    const all = o.spending.flatMap((g) => g.rows.map((r) => r.categoryId));
    expect(all).not.toContain('ex-transfer');
    expect(all).not.toContain('ex-tosavings');
  });

  it('a past month is counted whole and shows what was kept', () => {
    const nov = monthOverview(s, '2026-11', EXAMPLE_TODAY);
    expect(nov.current).toBe(false);
    expect(nov.through).toBe('2026-11-30');
    expect(nov.moneyIn).toBe($(4760));
    expect(nov.spent).toBe($(253.86));
    expect(nov.saved).toBe($(800));
    expect(nov.kept).toBe($(4760 - 253.86 - 800));
    expect(nov.outlook).toBeNull();
    expect(nov.spent).toBe(monthSummary(s, '2026-11-30').spent);
  });

  it('a month with no money in has no "kept"', () => {
    const oct = monthOverview(s, '2026-10', EXAMPLE_TODAY);
    expect(oct.moneyIn).toBe(0);
    expect(oct.saved).toBe($(450));
    expect(oct.kept).toBeNull();
  });

  it('earliest month limits going back', () => {
    expect(earliestMonth(s, EXAMPLE_TODAY)).toBe('2026-07');
  });
});

describe('monthOverview: rules', () => {
  const T = '2026-12-18';
  const base = (txns: Parameters<typeof world>[0]['txns'], extra: Partial<Parameters<typeof world>[0]> = {}) =>
    world({
      accounts: [
        { id: 'chq', kind: 'chequing' },
        { id: 'sav', kind: 'savings' },
        { id: 'visa', kind: 'credit' },
      ],
      categories: [
        { id: 'food', name: 'Food', group: 'everyday', monthlyBudget: 50000 },
        { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 100000, dueDay: 1 },
        { id: 'pay', name: 'Pay', group: 'income' },
        { id: 'side', name: 'Side gig', group: 'income' },
        { id: 'xfer', name: 'Transfers', group: 'transfer' },
        { id: 'save', name: 'To savings', group: 'savings' },
      ],
      txns,
      ...extra,
    });

  it('an empty month is calm zeros', () => {
    const o = monthOverview(base([]), '2026-12', T);
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, transfers: 0, incomeBy: [], spending: [], kept: null });
    // No pay planned: nothing expected, so only the unpaid rent comes off.
    expect(o.outlook).toMatchObject({ expected: 0, paychecksLeft: 0, nextPayday: null, billsDue: 100000, left: -100000 });
  });

  it('card payments and transfers are shown, never counted', () => {
    const o = monthOverview(
      base([
        { accountId: 'chq', amount: -50000, categoryId: 'xfer' },
        { accountId: 'visa', amount: 50000, categoryId: 'xfer' },
      ]),
      '2026-11',
      T,
    );
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, transfers: 0 });
    const d = monthOverview(
      base([
        { accountId: 'chq', amount: -50000, categoryId: 'xfer' },
        { accountId: 'visa', amount: 50000, categoryId: 'xfer' },
      ]),
      '2026-12',
      T,
    );
    expect(d).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, transfers: 50000, spending: [] });
  });

  it('refunds net out of spending, not into money in', () => {
    const o = monthOverview(
      base([
        { accountId: 'visa', amount: -8000, categoryId: 'food' },
        { accountId: 'visa', amount: 3000, categoryId: 'food' },
        { accountId: 'chq', amount: 200000, categoryId: 'pay' },
      ]),
      '2026-12',
      T,
    );
    expect(o.spent).toBe(5000);
    expect(o.moneyIn).toBe(200000);
    expect(rows(o, 'everyday')).toMatchObject([{ categoryId: 'food', name: 'Food', amount: 5000, budget: 50000, pct: 0.1, warn: false }]);
  });

  it('uncategorised money in counts on bank accounts only; uncategorised money out is everyday spending', () => {
    const o = monthOverview(
      base([
        { accountId: 'chq', amount: 2500, categoryId: null },
        { accountId: 'visa', amount: 9900, categoryId: null },
        { accountId: 'chq', amount: -1200, categoryId: null },
      ]),
      '2026-12',
      T,
    );
    expect(o.moneyIn).toBe(2500);
    expect(o.incomeBy).toMatchObject([{ categoryId: UNCATEGORISED, name: 'Uncategorised', amount: 2500, txns: [{ id: 't0', amount: 2500 }] }]);
    expect(rows(o, 'everyday')).toMatchObject([{ categoryId: UNCATEGORISED, name: 'Uncategorised', amount: 1200, budget: 0, pct: 1, warn: true, txns: [{ id: 't2', amount: -1200 }] }]);
  });

  it('ignores deleted txns; splits count per category; two income sources are listed', () => {
    const s = base([
      { accountId: 'chq', amount: 100000, categoryId: 'pay' },
      { accountId: 'chq', amount: 70000, categoryId: 'pay', deleted: true },
      { accountId: 'visa', amount: -4000, categoryId: 'food', deleted: true },
      {
        accountId: 'chq',
        amount: -110000,
        categoryId: null,
        splits: [
          { categoryId: 'rent', amount: -100000 },
          { categoryId: 'food', amount: -10000 },
        ],
      },
      { accountId: 'sav', amount: 20000, categoryId: 'save' },
      { accountId: 'chq', amount: 5000, categoryId: 'side' },
    ]);
    const o = monthOverview(s, '2026-11', T);
    expect(o.moneyIn).toBe(0); // all of it is in December
    const d = monthOverview(s, '2026-12', T);
    expect(d.moneyIn).toBe(105000);
    expect(d.incomeBy.map((r) => r.name)).toEqual(['Pay', 'Side gig']);
    expect(d.spent).toBe(110000);
    expect(d.spending.map((g) => [g.key, g.total])).toEqual([
      ['bills', 100000],
      ['everyday', 10000],
    ]);
    expect(d.saved).toBe(20000);
    expect(d.spent).toBe(monthSummary(s, T).spent);
  });

  it('counts by calendar month: the 30th and the 1st land in different months', () => {
    const s = base([
      { accountId: 'chq', amount: 240000, categoryId: 'pay', date: '2026-11-30' },
      { accountId: 'visa', amount: -1000, categoryId: 'food', date: '2026-11-30' },
      { accountId: 'visa', amount: -2000, categoryId: 'food', date: '2026-12-01' },
    ]);
    const nov = monthOverview(s, '2026-11', T);
    const dec = monthOverview(s, '2026-12', T);
    expect([nov.moneyIn, nov.spent, nov.kept]).toEqual([240000, 1000, 239000]);
    expect([dec.moneyIn, dec.spent]).toEqual([0, 2000]);
  });

  it('kept goes below zero when more went out than came in', () => {
    const s = base([
      { accountId: 'chq', amount: 50000, categoryId: 'pay', date: '2026-11-15' },
      { accountId: 'chq', amount: -100000, categoryId: 'rent', date: '2026-11-01' },
      { accountId: 'sav', amount: 10000, categoryId: 'save', date: '2026-11-20' },
    ]);
    expect(monthOverview(s, '2026-11', T).kept).toBe(50000 - 100000 - 10000);
  });

  it('a future month is all zeros', () => {
    const o = monthOverview(base([{ accountId: 'chq', amount: 100000, categoryId: 'pay', date: '2027-01-02' }]), '2027-01', T);
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, current: false, outlook: null, kept: null });
  });
});

describe('monthOverview: pay still to come', () => {
  const withSchedule = (schedule: PaySchedule, monthlyPay: number, txns: Parameters<typeof world>[0]['txns']): State => {
    const s = world({ categories: [{ id: 'pay', name: 'Pay', group: 'income' }], txns, monthlyPay });
    s.plan.schedule = schedule;
    if (schedule.kind === 'monthlyDays') s.plan.payDays = schedule.days;
    return s;
  };

  it('twice a month (15th and last day): one paycheck left on Dec 18', () => {
    const s = withSchedule({ kind: 'monthlyDays', days: [15, 31] }, 400000, [{ date: '2026-12-15', amount: 200000, categoryId: 'pay' }]);
    expect(monthOverview(s, '2026-12', '2026-12-18').outlook).toMatchObject({ expected: 400000, paychecksLeft: 1, nextPayday: '2026-12-31', paycheck: 200000 });
  });

  it('monthly on the 1st: nothing left to come after it', () => {
    const s = withSchedule({ kind: 'monthlyDays', days: [1] }, 400000, [{ date: '2026-12-01', amount: 400000, categoryId: 'pay' }]);
    expect(monthOverview(s, '2026-12', '2026-12-18').outlook).toMatchObject({ expected: 400000, paychecksLeft: 0, nextPayday: null });
  });

  it('every two weeks: a 3-paycheck month expects all three', () => {
    // Dec 2, Dec 16, Dec 30.
    const s = withSchedule({ kind: 'biweekly', anchor: '2026-12-02' }, Math.round((260000 * 26) / 12), [
      { date: '2026-12-02', amount: 260000, categoryId: 'pay' },
    ]);
    const o = monthOverview(s, '2026-12', '2026-12-10').outlook!;
    expect(o).toMatchObject({ paycheck: 260000, paychecksLeft: 2, nextPayday: '2026-12-16', expected: 260000 * 3 });
  });

  it('every two weeks: a 2-paycheck month expects two', () => {
    // Nov 4, Nov 18 (then Dec 2).
    const s = withSchedule({ kind: 'biweekly', anchor: '2026-12-02' }, Math.round((260000 * 26) / 12), [
      { date: '2026-11-04', amount: 260000, categoryId: 'pay' },
    ]);
    expect(monthOverview(s, '2026-11', '2026-11-10').outlook).toMatchObject({ paychecksLeft: 1, nextPayday: '2026-11-18', expected: 520000 });
  });

  it('a paycheck that arrives a day early is not expected again', () => {
    const s = withSchedule({ kind: 'biweekly', anchor: '2026-12-02' }, Math.round((260000 * 26) / 12), [
      { date: '2026-12-02', amount: 260000, categoryId: 'pay' },
      { date: '2026-12-16', amount: 260000, categoryId: 'pay' },
      { date: '2026-12-29', amount: 260000, categoryId: 'pay' },
    ]);
    expect(monthOverview(s, '2026-12', '2026-12-29').outlook).toMatchObject({ paychecksLeft: 0, nextPayday: null, expected: 780000 });
  });

  it('a small side deposit does not count as an early paycheck', () => {
    const s = withSchedule({ kind: 'monthlyDays', days: [15, 31] }, 400000, [
      { date: '2026-12-15', amount: 200000, categoryId: 'pay' },
      { date: '2026-12-29', amount: 5000, categoryId: 'pay' },
    ]);
    expect(monthOverview(s, '2026-12', '2026-12-29').outlook).toMatchObject({ paychecksLeft: 1, expected: 405000 });
  });

  it('weekly: counts every payday still to come', () => {
    // Fridays: Dec 4, 11, 18, 25.
    const s = withSchedule({ kind: 'weekly', anchor: '2026-12-04' }, Math.round((100000 * 52) / 12), [
      { date: '2026-12-04', amount: 100000, categoryId: 'pay' },
      { date: '2026-12-11', amount: 100000, categoryId: 'pay' },
    ]);
    expect(monthOverview(s, '2026-12', '2026-12-15').outlook).toMatchObject({ paycheck: 100000, paychecksLeft: 2, nextPayday: '2026-12-18', expected: 400000 });
  });
});
