import { describe, expect, it } from 'vitest';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import { goalsSummary, monthSummary, UNCATEGORISED } from '../src/core/money';
import { monthOverview } from '../src/core/overview';
import { world } from './core-helpers';

const $ = (d: number) => Math.round(d * 100);

describe('monthOverview: example world', () => {
  const s = materialize(exampleOps('dev-a'));
  const o = monthOverview(s, '2026-12', EXAMPLE_TODAY);
  const m = monthSummary(s, EXAMPLE_TODAY);

  it('December so far', () => {
    expect(o.current).toBe(true);
    expect(o.through).toBe(EXAMPLE_TODAY);
    expect(o.moneyIn).toBe($(2380));
    expect(o.incomeBy).toEqual([{ categoryId: 'ex-pay', name: 'Paycheque', amount: $(2380) }]);
    expect(o.spent).toBe($(2996));
    expect(o.saved).toBe($(400));
    expect(o.left).toBe(o.moneyIn - o.spent - o.saved);
    expect(o.transfers).toBe($(540));
  });

  it('agrees with monthSummary and goalsSummary', () => {
    expect(o.everydaySpent).toBe(m.everydaySpent);
    expect(o.billsSpent).toBe(m.billsPaid);
    expect(o.spent).toBe(m.spent);
    expect(o.saved).toBe(goalsSummary(s, EXAMPLE_TODAY).savedByMonth.at(-1)!.amount);
    expect(o.spentBy.reduce((n, r) => n + r.amount, 0)).toBe(o.spent);
  });

  it('lists spending by category, largest first, with groups', () => {
    expect(o.spentBy[0]).toEqual({ categoryId: 'ex-rent', name: 'Rent', group: 'bills', amount: $(1450) });
    const fun = o.spentBy.find((r) => r.categoryId === 'ex-fun')!;
    expect(fun).toMatchObject({ group: 'everyday', amount: $(371) });
    for (let i = 1; i < o.spentBy.length; i++) expect(o.spentBy[i - 1].amount).toBeGreaterThanOrEqual(o.spentBy[i].amount);
    // Card payments and savings moves are never spending.
    expect(o.spentBy.some((r) => r.categoryId === 'ex-transfer' || r.categoryId === 'ex-tosavings')).toBe(false);
  });

  it('compares with November up to the same day', () => {
    expect(o.prev.month).toBe('2026-11');
    expect(o.prev.through).toBe('2026-11-18');
    expect(o.prev.moneyIn).toBe($(2380)); // Nov 15 paycheck; Nov 30 not yet
    expect(o.prev.saved).toBe($(800));
  });

  it('a past month is counted whole', () => {
    const nov = monthOverview(s, '2026-11', EXAMPLE_TODAY);
    expect(nov.current).toBe(false);
    expect(nov.moneyIn).toBe($(4760));
    expect(nov.spent).toBe($(253.86));
    expect(nov.saved).toBe($(800));
    expect(nov.left).toBe($(4760 - 253.86 - 800));
    expect(nov.prev.month).toBe('2026-10');
    expect(nov.prev.saved).toBe($(450));
  });
});

describe('monthOverview: rules', () => {
  const base = (txns: Parameters<typeof world>[0]['txns']) =>
    world({
      accounts: [
        { id: 'chq', kind: 'chequing' },
        { id: 'sav', kind: 'savings' },
        { id: 'visa', kind: 'credit' },
      ],
      categories: [
        { id: 'food', name: 'Food', group: 'everyday', monthlyBudget: 50000 },
        { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 100000 },
        { id: 'pay', name: 'Pay', group: 'income' },
        { id: 'side', name: 'Side gig', group: 'income' },
        { id: 'xfer', name: 'Transfers', group: 'transfer' },
        { id: 'save', name: 'To savings', group: 'savings' },
      ],
      txns,
    });
  const T = '2026-12-18';

  it('empty month gives zeros', () => {
    const o = monthOverview(base([]), '2026-12', T);
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, left: 0, transfers: 0, incomeBy: [], spentBy: [] });
    expect(o.prev).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, left: 0 });
  });

  it('card payments and transfers are shown, never counted', () => {
    const o = monthOverview(
      base([
        { accountId: 'chq', amount: -50000, categoryId: 'xfer' },
        { accountId: 'visa', amount: 50000, categoryId: 'xfer' },
      ]),
      '2026-12',
      T,
    );
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, left: 0, transfers: 50000 });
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
    expect(o.spentBy).toEqual([{ categoryId: 'food', name: 'Food', group: 'everyday', amount: 5000 }]);
  });

  it('uncategorised money in counts on bank accounts only; uncategorised money out is spending', () => {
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
    expect(o.incomeBy).toEqual([{ categoryId: UNCATEGORISED, name: 'Uncategorised', amount: 2500 }]);
    expect(o.spentBy).toEqual([{ categoryId: UNCATEGORISED, name: 'Uncategorised', group: 'everyday', amount: 1200 }]);
  });

  it('ignores deleted and future-dated txns; splits count per category', () => {
    const o = monthOverview(
      base([
        { accountId: 'chq', amount: 100000, categoryId: 'pay' },
        { accountId: 'chq', amount: 70000, categoryId: 'pay', date: '2026-12-31' },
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
      ]),
      '2026-12',
      T,
    );
    expect(o.moneyIn).toBe(105000);
    expect(o.incomeBy.map((r) => r.name)).toEqual(['Pay', 'Side gig']);
    expect(o.spent).toBe(110000);
    expect(o.billsSpent).toBe(100000);
    expect(o.everydaySpent).toBe(10000);
    expect(o.saved).toBe(20000);
    expect(o.left).toBe(105000 - 110000 - 20000);
  });

  it('a future month is all zeros', () => {
    const o = monthOverview(base([{ accountId: 'chq', amount: 100000, categoryId: 'pay', date: '2027-01-02' }]), '2027-01', T);
    expect(o).toMatchObject({ moneyIn: 0, spent: 0, saved: 0, current: false });
  });
});
