import { describe, expect, it } from 'vitest';
import { accountBalances, goalRow, goalsSummary, monthSummary, monthsLeftFor, resolveCategory } from '../src/core/money';
import { world } from './core-helpers';

const base = {
  categories: [
    { id: 'rent', name: 'Rent', group: 'bills' as const, monthlyBudget: 100000, dueDay: 1 },
    { id: 'hydro', name: 'Hydro', group: 'bills' as const, monthlyBudget: 9600, dueDay: 31 },
    { id: 'food', name: 'Food', group: 'everyday' as const, monthlyBudget: 31000 },
    { id: 'fun', name: 'Fun', group: 'everyday' as const, monthlyBudget: 31000 },
    { id: 'pay', name: 'Pay', group: 'income' as const },
    { id: 'xfer', name: 'Transfer', group: 'transfer' as const },
    { id: 'save', name: 'To savings', group: 'savings' as const },
  ],
};

describe('monthSummary rules', () => {
  it('days left counts today; perDay floors', () => {
    const s = world({ ...base, txns: [{ categoryId: 'food', amount: -1 }] });
    const m = monthSummary(s, '2026-12-18');
    expect(m.daysLeft).toBe(14);
    expect(m.safeToSpend).toBe(61999);
    expect(m.perDay).toBe(Math.floor(61999 / 14));
    expect(monthSummary(s, '2026-12-31').daysLeft).toBe(1);
    expect(monthSummary(s, '2026-12-01').daysLeft).toBe(31);
    expect(monthSummary(s, '2027-02-01').daysLeft).toBe(28);
  });

  it('what counts as everyday spending', () => {
    const s = world({
      ...base,
      categories: [...base.categories, { id: 'old', name: 'Old', group: 'everyday', mergedInto: 'fun' }],
      txns: [
        { categoryId: 'food', amount: -5000 },
        { categoryId: 'food', amount: 1000 }, // refund reduces spent
        { categoryId: null, amount: -700 }, // uncategorised out counts
        { categoryId: null, amount: 9999 }, // uncategorised in does not
        { categoryId: 'pay', amount: 238000 }, // income
        { categoryId: 'xfer', amount: -50000 }, // transfer
        { categoryId: 'save', amount: -40000 }, // savings
        { categoryId: 'old', amount: -300 }, // merged → fun
        { categoryId: 'food', amount: -100000, deleted: true }, // deleted
        { categoryId: 'food', amount: -800, reviewed: false }, // unreviewed counts
        { categoryId: 'food', amount: -12345, date: '2026-11-30' }, // last month
        { categoryId: 'gone', amount: -200 }, // missing category → uncategorised
        {
          categoryId: null,
          amount: -10000,
          splits: [
            { categoryId: 'food', amount: -4000 },
            { categoryId: 'rent', amount: -6000 },
          ],
        },
      ],
    });
    const m = monthSummary(s, '2026-12-18');
    const row = (id: string) => m.everyday.find((r) => r.id === id)!;
    expect(row('food').spent).toBe(5000 - 1000 + 800 + 4000);
    expect(row('fun').spent).toBe(300);
    expect(row('uncategorised').spent).toBe(900);
    expect(m.everydaySpent).toBe(8800 + 300 + 900);
    expect(m.billsPaid).toBe(6000);
    expect(m.bills.find((b) => b.category.id === 'rent')!.isPaid).toBe(true);
    expect(resolveCategory(s, 'old')!.id).toBe('fun');
  });

  it('over budget: safe 0, overBy', () => {
    const s = world({ ...base, txns: [{ categoryId: 'food', amount: -70000 }] });
    const m = monthSummary(s, '2026-12-10');
    expect(m.safeToSpend).toBe(0);
    expect(m.overBy).toBe(8000);
    expect(m.perDay).toBe(0);
    expect(m.flags[0].text).toBe('Food is $390 over budget');
  });

  it('pace: bills due so far + prorated everyday, rounded to $10 for display', () => {
    const s = world({ ...base, txns: [{ categoryId: 'rent', amount: -100000 }, { categoryId: 'food', amount: -24000 }] });
    const m = monthSummary(s, '2026-12-10');
    // rent due (100000) + 62000 × 10/31 = 20000
    expect(m.pace).toBe(100000 + 20000);
    expect(m.paceDiff).toBe(124000 - 120000);
    expect(m.paceDiffRounded).toBe(4000); // $40
    expect(m.spentPct).toBeCloseTo(124000 / 171600);
    expect(m.pacePct).toBeCloseTo(120000 / 171600);
    const late = monthSummary(s, '2026-12-31'); // hydro due today counts in pace
    expect(late.pace).toBe(109600 + 62000);
    expect(late.paceDiff).toBe(-47600);
    expect(late.paceDiffRounded).toBe(-48000); // −$476 → −$480
  });

  it('bill due dates clamp to month length; dueSoon window is 0..3 days', () => {
    const s = world(base);
    const feb = monthSummary(s, '2027-02-25');
    const hydro = feb.bills.find((b) => b.category.id === 'hydro')!;
    expect(hydro.dueDate).toBe('2027-02-28');
    expect(hydro.dueSoon).toBe(true);
    expect(feb.flags[0]).toMatchObject({ kind: 'bill', text: 'Hydro bill due Sunday', amount: 9600 });
    expect(monthSummary(s, '2027-02-24').bills.find((b) => b.category.id === 'hydro')!.dueSoon).toBe(false);
    expect(monthSummary(s, '2027-02-28').flags[0].text).toBe('Hydro bill due today');
    const rent = feb.bills.find((b) => b.category.id === 'rent')!;
    expect(rent).toMatchObject({ overdue: true, dueSoon: false });
  });

  it('flags: max 3, bills first, then categories by %, then goals', () => {
    const s = world({
      categories: [
        { id: 'a', name: 'A', group: 'bills', monthlyBudget: 100, dueDay: 19 },
        { id: 'b', name: 'B bill', group: 'bills', monthlyBudget: 100, dueDay: 20 },
        { id: 'e1', name: 'E1', group: 'everyday', monthlyBudget: 10000 },
        { id: 'e2', name: 'E2', group: 'everyday', monthlyBudget: 10000 },
      ],
      txns: [
        { categoryId: 'e1', amount: -8500 },
        { categoryId: 'e2', amount: -9000 },
      ],
      goals: [{ name: 'Car', target: 120000, monthly: 0 }],
    });
    const m = monthSummary(s, '2026-12-18');
    expect(m.flags.map((f) => f.text)).toEqual(['A bill due Saturday', 'B bill due Sunday', 'E2 is at 90% with 14 days left']);
    expect(m.everyday.find((r) => r.id === 'e1')!.warn).toBe(false); // exactly 85% is not > 85%
  });

  it('week: Monday start, cut at month start and end, weekFree = perDay × days', () => {
    const s = world({ ...base, txns: [{ categoryId: 'food', amount: -1000, date: '2026-11-30' }, { categoryId: 'food', amount: -500, date: '2026-12-01' }] });
    // Tue Dec 1: week runs Dec 1 (cut) .. Sun Dec 6
    const w1 = monthSummary(s, '2026-12-01').week;
    expect(w1).toMatchObject({ start: '2026-12-01', end: '2026-12-06', index: 1, daysLeft: 6, spent: 500 });
    expect(w1.free).toBe(Math.floor(61500 / 31) * 6);
    // Mon Dec 28: week Dec 28 .. Dec 31 (cut at month end)
    const w5 = monthSummary(s, '2026-12-28').week;
    expect(w5).toMatchObject({ start: '2026-12-28', end: '2026-12-31', index: 5, daysLeft: 4 });
    expect(w5.free).toBe(Math.floor(61500 / 4) * 4);
    // Sunday-start weeks
    const sun = { ...s, settings: { ...s.settings, weekStart: 0 } };
    expect(monthSummary(sun, '2026-12-18').week).toMatchObject({ start: '2026-12-13', end: '2026-12-19', index: 3, daysLeft: 2 });
  });

  it('pay split, including over-planned', () => {
    const s = world({ ...base, monthlyPay: 200000, goals: [{ monthly: 20000, borrowed: { amount: 1000, monthly: 500, reason: 'x' } }] });
    expect(monthSummary(s, '2026-12-01').pay).toEqual({
      monthlyPay: 200000,
      bills: 109600,
      everyday: 62000,
      savings: 20500,
      notPlanned: 7900,
      overPlanned: false,
    });
    const over = world({ ...base, monthlyPay: 100000 });
    expect(monthSummary(over, '2026-12-01').pay).toMatchObject({ notPlanned: -71600, overPlanned: true });
  });
});

describe('goals', () => {
  it('months left from next month through target, min 1', () => {
    expect(monthsLeftFor('2027-06', '2026-12-18')).toBe(6);
    expect(monthsLeftFor('2027-01', '2026-12-31')).toBe(1);
    expect(monthsLeftFor('2026-12', '2026-12-18')).toBe(1);
    expect(monthsLeftFor('2025-01', '2026-12-18')).toBe(1);
  });

  it('need = ceil(remaining / months), short = need − monthly', () => {
    expect(goalRow({ id: 'g', name: 'L', target: 140000, saved: 0, targetMonth: '2027-06', monthly: 20000 }, '2026-12-18')).toMatchObject({
      need: 23334,
      short: 3334,
      onTrack: false,
      pct: 0,
    });
    expect(goalRow({ id: 'g', name: 'D', target: 100, saved: 150, targetMonth: '2027-06', monthly: 0 }, '2026-12-18')).toMatchObject({
      need: 0,
      onTrack: true,
      done: true,
      pct: 1,
      remaining: 0,
    });
  });

  it('savedByMonth: positive savings-group money, 6 months ending this month', () => {
    const s = world({
      ...base,
      txns: [
        { categoryId: 'save', amount: 10000, date: '2026-07-03' },
        { categoryId: 'save', amount: 5000, date: '2026-12-03' },
        { categoryId: 'save', amount: -2000, date: '2026-12-04' },
        { categoryId: 'save', amount: 7000, date: '2026-06-30' }, // too old
        { categoryId: 'food', amount: 7000, date: '2026-12-05' },
      ],
      goals: [{ saved: 100 }, { saved: 200, archived: true }],
    });
    const g = goalsSummary(s, '2026-12-18');
    expect(g.savedByMonth).toEqual([
      { month: '2026-07', amount: 10000 },
      { month: '2026-08', amount: 0 },
      { month: '2026-09', amount: 0 },
      { month: '2026-10', amount: 0 },
      { month: '2026-11', amount: 0 },
      { month: '2026-12', amount: 5000 },
    ]);
    expect(g.savedTotal).toBe(100);
  });
});

describe('accounts', () => {
  it('balance = opening + txns after balanceDate', () => {
    const s = world({
      accounts: [
        { id: 'chq', openingBalance: 10000, balanceDate: '2026-12-10' },
        { id: 'visa', kind: 'credit', openingBalance: -5000, balanceDate: '2026-12-10' },
        { id: 'old', archived: true },
      ],
      txns: [
        { accountId: 'chq', amount: -1000, date: '2026-12-10' }, // on the balance date: already included
        { accountId: 'chq', amount: -2500, date: '2026-12-11' },
        { accountId: 'chq', amount: -2500, date: '2026-12-12', deleted: true },
        { accountId: 'visa', amount: -700, date: '2026-12-15' },
      ],
    });
    expect(accountBalances(s).map((a) => [a.account.id, a.balance])).toEqual([
      ['chq', 7500],
      ['visa', -5700],
    ]);
  });
});
