import { describe, expect, it } from 'vitest';
import {
  accountBalances,
  borrowedLeft,
  goalRow,
  goalsSummary,
  monthSummary,
  monthsLeftFor,
  paybackOf,
  planBorrow,
  resolveCategory,
} from '../src/core/money';
import { randomWorld, world } from './core-helpers';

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

describe('money: edge cases (review)', () => {
  it('empty state: everything is zero, nothing is NaN', () => {
    const m = monthSummary(world({}), '2027-02-28');
    expect(m).toMatchObject({ daysLeft: 1, safeToSpend: 0, perDay: 0, spent: 0, planned: 0, pace: 0, paceDiff: 0, spentPct: 0, pacePct: 0, flags: [], everyday: [], bills: [] });
    expect(m.week).toMatchObject({ start: '2027-02-22', end: '2027-02-28', daysLeft: 1, free: 0, spent: 0, total: 0 });
    expect(Object.is(m.paceDiffRounded, -0)).toBe(false);
    expect(goalsSummary(world({}), '2027-02-28')).toMatchObject({ savedTotal: 0, shortTotal: 0, monthlyTotal: 0 });
  });

  it('pace rounds to $10 the same way above and below pace', () => {
    // pace on Dec 1 = budget/31. +$45 over → +$50; $45 under → −$50 (not −$40)
    const s1 = world({ categories: [{ id: 'f', monthlyBudget: 31000 }], txns: [{ categoryId: 'f', amount: -5500 }] });
    expect(monthSummary(s1, '2026-12-01').paceDiff).toBe(4500);
    expect(monthSummary(s1, '2026-12-01').paceDiffRounded).toBe(5000);
    const s3 = world({ categories: [{ id: 'f', monthlyBudget: 310000 }], txns: [{ categoryId: 'f', amount: -5500 }] }); // pace 10000
    expect(monthSummary(s3, '2026-12-01').paceDiff).toBe(-4500);
    expect(monthSummary(s3, '2026-12-01').paceDiffRounded).toBe(-5000);
  });

  it('a category flag never says 100% while there is money left', () => {
    const s = world({ categories: [{ id: 'f', name: 'Food', monthlyBudget: 100000 }], txns: [{ categoryId: 'f', amount: -99600 }] });
    expect(monthSummary(s, '2026-12-18').flags[0].text).toBe('Food is at 99% with 14 days left');
    const exact = world({ categories: [{ id: 'f', name: 'Food', monthlyBudget: 100000 }], txns: [{ categoryId: 'f', amount: -100000 }] });
    expect(monthSummary(exact, '2026-12-18').flags[0].text).toBe('Food is at 100% with 14 days left');
  });

  it('a corrupt budget (NaN) does not turn every total into NaN', () => {
    const s = world({ categories: [{ id: 'f', monthlyBudget: 50000 }, { id: 'g', monthlyBudget: Number.NaN }, { id: 'b', group: 'bills', monthlyBudget: Number.NaN, dueDay: 1 }] });
    const m = monthSummary(s, '2026-12-18');
    expect(m.everydayBudget).toBe(50000);
    expect(m.safeToSpend).toBe(50000);
    expect(m.planned).toBe(50000);
    expect(Number.isFinite(m.pace)).toBe(true);
  });

  it('net refunds: row pct and spent never go below zero on the bar', () => {
    const s = world({ categories: [{ id: 'f', monthlyBudget: 10000 }], txns: [{ categoryId: 'f', amount: 2000 }] });
    const row = monthSummary(s, '2026-12-18').everyday[0];
    expect(row.spent).toBe(-2000); // spec: refunds reduce spent
    expect(row.pct).toBe(0);
  });

  it('week at month end in February, and Sunday as the last day of a Monday week', () => {
    const s = world({ categories: [{ id: 'f', monthlyBudget: 28000 }] });
    expect(monthSummary(s, '2027-02-28').week).toMatchObject({ start: '2027-02-22', end: '2027-02-28', daysLeft: 1, index: 4 });
    // Mon Mar 1 2027 starts a fresh week and month
    expect(monthSummary(s, '2027-03-01').week).toMatchObject({ start: '2027-03-01', end: '2027-03-07', index: 1, daysLeft: 7 });
    // Sun Mar 7: still week 1
    expect(monthSummary(s, '2027-03-07').week).toMatchObject({ start: '2027-03-01', end: '2027-03-07', index: 1, daysLeft: 1 });
    // Wed Mar 31: week Mar 29 .. Mar 31 (cut), week 5
    expect(monthSummary(s, '2027-03-31').week).toMatchObject({ start: '2027-03-29', end: '2027-03-31', index: 5, daysLeft: 1 });
    // leap day
    expect(monthSummary(s, '2028-02-29')).toMatchObject({ daysLeft: 1, daysInMonth: 29 });
  });

  it('a pay-back counts towards its goal; a finished pay-back counts nowhere', () => {
    const g = { id: 'e', name: 'Emergency fund', target: 900000, saved: 420000, targetMonth: '2027-12', monthly: 24000 };
    const row = goalRow({ ...g, borrowed: { amount: 64000, monthly: 16000, reason: 'Car tires' } }, '2026-12-18');
    expect(row).toMatchObject({ need: 40000, contribution: 40000, onTrack: true, short: 0 });
    const done = goalRow({ ...g, borrowed: { amount: 0, monthly: 16000, reason: 'Car tires' } }, '2026-12-18');
    expect(done).toMatchObject({ contribution: 24000, onTrack: false, short: 16000 });
    const s = world({ monthlyPay: 100000, goals: [{ ...g, borrowed: { amount: 0, monthly: 16000, reason: 'x' } }] });
    expect(monthSummary(s, '2026-12-18').pay.savings).toBe(24000);
    expect(goalsSummary(s, '2026-12-18').monthlyTotal).toBe(24000);
  });

  it('a pay-back with a start month counts down and stops when paid off', () => {
    const b = { amount: 50000, monthly: 20000, reason: 'x', start: '2027-01' };
    expect(borrowedLeft(b, '2026-12')).toBe(50000);
    expect(borrowedLeft(b, '2027-01')).toBe(50000);
    expect(borrowedLeft(b, '2027-03')).toBe(10000);
    expect(borrowedLeft(b, '2027-04')).toBe(0);
    const g = { id: 'e', name: 'E', target: 0, saved: 0, targetMonth: '2027-12', monthly: 1000, borrowed: b };
    expect(paybackOf(g, '2026-12')).toBe(0); // not started yet
    expect(paybackOf(g, '2027-02')).toBe(20000);
    expect(paybackOf(g, '2027-03')).toBe(10000); // last month pays only what is left
    expect(paybackOf(g, '2027-04')).toBe(0);
    expect(goalRow(g, '2027-05-01').contribution).toBe(1000);
  });

  it('borrowing again while a pay-back runs combines them from this month', () => {
    const fresh = planBorrow(undefined, 90000, 15000, '2026-12');
    expect(fresh).toEqual({ borrowed: { amount: 90000, monthly: 15000, start: '2027-01' }, doneMonth: '2027-06', stacked: false });
    const prev = { amount: 80000, monthly: 16000, reason: 'Car tires', start: '2026-12' };
    // Feb: Dec and Jan paid → 48,000 left + 90,000 new, at 31,000 a month from Feb → 5 months.
    expect(planBorrow(prev, 90000, 15000, '2027-02')).toEqual({
      borrowed: { amount: 138000, monthly: 31000, start: '2027-02' },
      doneMonth: '2027-06',
      stacked: true,
    });
    // A finished pay-back is replaced, not added to.
    expect(planBorrow(prev, 90000, 15000, '2027-06').stacked).toBe(false);
  });

  it('goal pct stays within 0..1', () => {
    expect(goalRow({ id: 'g', name: 'x', target: 1000, saved: -500, targetMonth: '2027-01', monthly: 0 }, '2026-12-18').pct).toBe(0);
  });
});

describe('money: invariants over random worlds', () => {
  const days = ['2026-12-01', '2026-12-18', '2026-12-31', '2027-02-28', '2028-02-29', '2027-03-07'];
  it('safe to spend + spent == everyday budget (or over by), and the bar adds up', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const today = days[seed % days.length];
      const s = randomWorld(seed, today);
      const m = monthSummary(s, today);
      expect(m.safeToSpend - m.overBy + m.everydaySpent).toBe(m.everydayBudget);
      if (m.overBy === 0) expect(m.safeToSpend + m.everydaySpent).toBe(m.everydayBudget);
      expect(m.safeToSpend).toBeGreaterThanOrEqual(0);
      expect(m.spent).toBe(m.billsPaid + m.everydaySpent);
      expect(m.planned).toBe(m.billsPlanned + m.everydayBudget);
      expect(m.perDay * m.daysLeft).toBeLessThanOrEqual(m.safeToSpend);
      expect(m.perDayWhole).toBeLessThanOrEqual(m.perDay);
      expect(m.week.free).toBeLessThanOrEqual(m.safeToSpend);
      expect(m.week.total).toBe(m.week.free + m.week.spent);
      expect(m.week.daysLeft).toBeGreaterThanOrEqual(1);
      expect(m.week.daysLeft).toBeLessThanOrEqual(Math.min(7, m.daysLeft));
      expect(m.week.start <= today && today <= m.week.end).toBe(true);
      const rows = m.everyday.reduce((a, r) => a + r.spent, 0);
      expect(rows).toBe(m.everydaySpent);
      expect(m.flags.length).toBeLessThanOrEqual(3);
      expect(m.pay.monthlyPay - m.pay.bills - m.pay.everyday - m.pay.savings).toBe(m.pay.notPlanned);
      for (const v of [m.pace, m.paceDiff, m.spentPct, m.pacePct, m.perDay]) expect(Number.isFinite(v)).toBe(true);
    }
  });
});
