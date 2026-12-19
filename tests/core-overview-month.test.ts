import { describe, expect, it } from 'vitest';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import { UNCATEGORISED } from '../src/core/money';
import { expectedMatchesPlan, monthOverview, type MonthOverview } from '../src/core/overview';
import type { PaySchedule, State } from '../src/core/types';
import { randomWorld, world } from './core-helpers';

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
      { id: 'xfer', name: 'Transfers', group: 'transfer' },
      { id: 'save', name: 'To savings', group: 'savings' },
    ],
    txns,
    ...extra,
  });

/** Every row's txns add up to the row, and are newest first. */
function expectRowsMatchTxns(o: MonthOverview) {
  for (const r of o.incomeBy) {
    expect(r.txns.reduce((n, t) => n + t.amount, 0)).toBe(r.amount);
    for (let i = 1; i < r.txns.length; i++) expect(r.txns[i - 1].date >= r.txns[i].date).toBe(true);
  }
  for (const g of o.spending)
    for (const r of g.rows) {
      expect(-r.txns.reduce((n, t) => n + t.amount, 0)).toBe(r.amount);
      for (let i = 1; i < r.txns.length; i++) expect(r.txns[i - 1].date >= r.txns[i].date).toBe(true);
    }
}

describe('monthOverview: the txns behind each row', () => {
  it('lists each month\'s income and spending txns, adding up to the rows (example world)', () => {
    const s = materialize(exampleOps('dev-a'));
    for (const m of ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']) expectRowsMatchTxns(monthOverview(s, m, EXAMPLE_TODAY));
    const dec = monthOverview(s, '2026-12', EXAMPLE_TODAY);
    expect(dec.incomeBy[0].txns.length).toBeGreaterThan(0);
    expect(dec.incomeBy[0].txns.every((t) => t.date.startsWith('2026-12') && t.amount > 0)).toBe(true);
  });

  it('adds up in random worlds too', () => {
    for (let seed = 1; seed <= 60; seed++) expectRowsMatchTxns(monthOverview(randomWorld(seed, T), '2026-12', T));
  });

  it('newest first; refunds stay on their row; splits list one part per row; deleted, transfers and savings are left out', () => {
    const o = monthOverview(
      base([
        { id: 'a', date: '2026-12-03', accountId: 'visa', amount: -4000, categoryId: 'food', payee: 'Corner shop' },
        { id: 'b', date: '2026-12-09', accountId: 'visa', amount: 1000, categoryId: 'food', payee: 'Corner shop' },
        { id: 'c', date: '2026-12-05', accountId: 'visa', amount: -9000, categoryId: 'food', deleted: true },
        {
          id: 'd',
          date: '2026-12-01',
          accountId: 'chq',
          amount: -110000,
          categoryId: null,
          payee: 'Landlord',
          splits: [
            { categoryId: 'rent', amount: -100000 },
            { categoryId: 'food', amount: -10000 },
          ],
        },
        { id: 'e', accountId: 'chq', amount: -50000, categoryId: 'xfer' },
        { id: 'f', accountId: 'sav', amount: 20000, categoryId: 'save' },
        { id: 'g', date: '2026-12-15', accountId: 'chq', amount: 200000, categoryId: 'pay', payee: 'Employer' },
        { id: 'h', date: '2026-12-02', accountId: 'visa', amount: 3000, categoryId: null },
      ]),
      '2026-12',
      T,
    );
    const food = o.spending.find((g) => g.key === 'everyday')!.rows.find((r) => r.categoryId === 'food')!;
    expect(food.txns.map((t) => [t.id, t.amount, t.split])).toEqual([
      ['b', 1000, false],
      ['a', -4000, false],
      ['d', -10000, true],
    ]);
    expect(o.spending.find((g) => g.key === 'bills')!.rows[0].txns).toEqual([
      { id: 'd', date: '2026-12-01', payee: 'Landlord', amount: -100000, split: true },
    ]);
    expect(o.incomeBy).toEqual([
      { categoryId: 'pay', name: 'Pay', amount: 200000, txns: [{ id: 'g', date: '2026-12-15', payee: 'Employer', amount: 200000, split: false }] },
    ]);
    const all = [...o.incomeBy.flatMap((r) => r.txns), ...o.spending.flatMap((g) => g.rows.flatMap((r) => r.txns))].map((t) => t.id);
    for (const id of ['c', 'e', 'f', 'h']) expect(all).not.toContain(id);
  });

  it('uncategorised money in is listed as its own row', () => {
    const o = monthOverview(base([{ id: 'u', accountId: 'chq', amount: 2500, categoryId: null }]), '2026-12', T);
    expect(o.incomeBy[0]).toMatchObject({ categoryId: UNCATEGORISED, txns: [{ id: 'u' }] });
  });

  it('a past month lists only that month', () => {
    const s = base([
      { id: 'n', date: '2026-11-30', accountId: 'visa', amount: -1000, categoryId: 'food' },
      { id: 'd', date: '2026-12-01', accountId: 'visa', amount: -2000, categoryId: 'food' },
    ]);
    expect(monthOverview(s, '2026-11', T).spending[0].rows[0].txns.map((t) => t.id)).toEqual(['n']);
  });
});

describe('monthOverview: saved counts each move to savings once, whichever side was recorded', () => {
  it('only the savings-account side', () => {
    expect(monthOverview(base([{ accountId: 'sav', amount: 40000, categoryId: 'save' }]), '2026-12', T).saved).toBe(40000);
  });

  it('only the side it came from', () => {
    expect(monthOverview(base([{ accountId: 'chq', amount: -40000, categoryId: 'save' }]), '2026-12', T).saved).toBe(40000);
  });

  it('both sides: counted once', () => {
    const o = monthOverview(
      base([
        { date: '2026-12-15', accountId: 'chq', amount: -40000, categoryId: 'save' },
        { date: '2026-12-16', accountId: 'sav', amount: 40000, categoryId: 'save' },
      ]),
      '2026-12',
      T,
    );
    expect(o.saved).toBe(40000);
  });

  it('both sides for one move and only one side for another', () => {
    const o = monthOverview(
      base([
        { date: '2026-12-01', accountId: 'chq', amount: -40000, categoryId: 'save' },
        { date: '2026-12-01', accountId: 'sav', amount: 40000, categoryId: 'save' },
        { date: '2026-12-15', accountId: 'chq', amount: -25000, categoryId: 'save' },
      ]),
      '2026-12',
      T,
    );
    expect(o.saved).toBe(65000);
  });

  it('money taken back out comes off, from either side', () => {
    expect(monthOverview(base([{ accountId: 'sav', amount: -10000, categoryId: 'save' }]), '2026-12', T).saved).toBe(-10000);
    expect(monthOverview(base([{ accountId: 'chq', amount: 10000, categoryId: 'save' }]), '2026-12', T).saved).toBe(-10000);
    const both = base([
      { accountId: 'sav', amount: -10000, categoryId: 'save' },
      { accountId: 'chq', amount: 10000, categoryId: 'save' },
    ]);
    expect(monthOverview(both, '2026-12', T).saved).toBe(-10000);
  });
});

describe('monthOverview: paycheck timing fixes', () => {
  const withSchedule = (schedule: PaySchedule, monthlyPay: number, txns: Parameters<typeof world>[0]['txns']): State => {
    const s = world({ categories: [{ id: 'pay', name: 'Pay', group: 'income' }], txns, monthlyPay });
    s.plan.schedule = schedule;
    if (schedule.kind === 'monthlyDays') s.plan.payDays = schedule.days;
    return s;
  };

  it("today's payday still counts as expected until the deposit shows up", () => {
    const s = withSchedule({ kind: 'monthlyDays', days: [15, 31] }, 400000, []);
    expect(monthOverview(s, '2026-12', '2026-12-15').outlook).toMatchObject({ paychecksLeft: 2, nextPayday: '2026-12-15', expected: 400000 });
    const paid = withSchedule({ kind: 'monthlyDays', days: [15, 31] }, 400000, [{ date: '2026-12-15', amount: 200000, categoryId: 'pay' }]);
    expect(monthOverview(paid, '2026-12', '2026-12-15').outlook).toMatchObject({ paychecksLeft: 1, nextPayday: '2026-12-31', expected: 400000 });
  });

  it('an early paycheck with no category yet is not expected again', () => {
    const s = withSchedule({ kind: 'monthlyDays', days: [15, 31] }, 400000, [
      { date: '2026-12-15', amount: 200000, categoryId: 'pay' },
      { date: '2026-12-29', amount: 200000, categoryId: null },
    ]);
    expect(monthOverview(s, '2026-12', '2026-12-29')).toMatchObject({ moneyIn: 400000, outlook: { paychecksLeft: 0, expected: 400000 } });
  });
});

describe('expectedMatchesPlan', () => {
  const biweekly = (txns: Parameters<typeof world>[0]['txns']) => {
    const s = world({ categories: [{ id: 'pay', name: 'Pay', group: 'income' }], txns, monthlyPay: Math.round((219700 * 26) / 12) });
    s.plan.schedule = { kind: 'biweekly', anchor: '2026-12-02' };
    return s;
  };

  it('a 3-paycheck month does not show "of" (it would beat the monthly pay)', () => {
    const s = biweekly([{ date: '2026-12-02', amount: 219700, categoryId: 'pay' }]);
    const o = monthOverview(s, '2026-12', '2026-12-10');
    expect(o.outlook!.expected).toBe(219700 * 3);
    expect(expectedMatchesPlan(o.outlook, s.plan.monthlyPay)).toBe(false);
  });

  it('a 2-paycheck month does', () => {
    const s = biweekly([{ date: '2026-11-04', amount: 219700, categoryId: 'pay' }]);
    const o = monthOverview(s, '2026-11', '2026-11-10');
    expect(expectedMatchesPlan(o.outlook, s.plan.monthlyPay)).toBe(true);
  });

  it('twice a month on set days does; no plan or no outlook does not', () => {
    const s = world({ categories: [{ id: 'pay', name: 'Pay', group: 'income' }], txns: [{ date: '2026-12-15', amount: 200000, categoryId: 'pay' }], monthlyPay: 400000 });
    expect(expectedMatchesPlan(monthOverview(s, '2026-12', T).outlook, 400000)).toBe(true);
    expect(expectedMatchesPlan(null, 400000)).toBe(false);
    const none = world({ txns: [] });
    expect(expectedMatchesPlan(monthOverview(none, '2026-12', T).outlook, 0)).toBe(false);
  });

});
