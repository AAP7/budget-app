import { describe, expect, it } from 'vitest';
import { affordCheck, projectLowest } from '../src/core/afford';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { latestPaycheck, paycheckReceipt } from '../src/core/receipt';
import { materialize } from '../src/core/store';
import type { State } from '../src/core/types';
import { world } from './core-helpers';

const ex = materialize(exampleOps('dev'));
const T = EXAMPLE_TODAY;

describe('affordCheck verdicts', () => {
  it('cutoffs: easy ≤ 25% of safe, tight ≤ safe, else no', () => {
    // safe to spend is $508.00
    expect(affordCheck(ex, T, 12700).verdict).toBe('easy');
    expect(affordCheck(ex, T, 12701).verdict).toBe('tight');
    expect(affordCheck(ex, T, 50800).verdict).toBe('tight');
    expect(affordCheck(ex, T, 50801).verdict).toBe('no');
  });

  it('every result has exactly one best option and matching cta', () => {
    for (const amt of [500, 26000, 90000, 9_000_000]) {
      const r = affordCheck(ex, T, amt);
      expect(r.options.filter((o) => o.best)).toHaveLength(1);
      expect(r.cta.action).toBe(r.options.find((o) => o.best)!.action);
    }
  });

  it('tight: use the goal with most saved; extra per month to stay on track', () => {
    const r = affordCheck(ex, T, 26000);
    expect(r.title).toBe('Yes, but December gets tight');
    expect(r.body).toBe('Safe to spend would drop from $508 to $248, about $17 a day for the last 14 days.');
    expect(r.options[1]).toMatchObject({ title: 'Buy it now', tag: '$17 a day', action: 'buy' });
    expect(r.options[2]).toMatchObject({
      title: 'Take it from Emergency fund',
      action: 'from-goal',
      goalId: 'ex-goal-emergency',
      body: 'Emergency fund drops to $3,940. Add $22 a month to stay on track for Dec 2027.',
      monthly: 2200,
    });
  });

  it('no: save up / spread / borrow from the emergency goal', () => {
    const r = affordCheck(ex, T, 90000);
    expect(r.options.map((o) => o.action)).toEqual(['goal', 'spread', 'from-goal']);
    expect(r.options[0]).toMatchObject({ monthly: 30000, targetMonth: '2027-03' });
    expect(r.options[1].tag).toBe('$300 a month');
    expect(r.cta.label).toBe('Start a $900 goal');
    // No goal can cover it → no borrow option
    expect(affordCheck(ex, T, 9_000_000).options).toHaveLength(2);
  });

  it('no pay days: tight falls back to buy now', () => {
    const s: State = { ...ex, plan: { monthlyPay: 0, payDays: [] } };
    const r = affordCheck(s, T, 26000);
    expect(r.options[0]).toMatchObject({ action: 'buy', best: true });
    expect(r.cta.action).toBe('buy');
  });
});

describe('lowest balance projection', () => {
  it('example: tightest day is Jan 14, before the Jan 15 paycheck', () => {
    // 2140 − Dec 18–31 everyday (763.23) − hydro 96 + pay 2380 − Jan 1–14 everyday (763.23) − Jan bills 1814
    const low = projectLowest(ex, T, 0);
    expect(low).toEqual({ balance: 108354, date: '2027-01-14', belowZero: false, until: '2027-01-14', hasAccount: true });
    expect(projectLowest(ex, T, 90000)).toMatchObject({ balance: 18354, date: '2027-01-14' });
    expect(affordCheck(ex, T, 120000).lowest).toMatchObject({ balance: -11646, belowZero: true });
  });

  it('purchase today, pay on pay days, bills on due days', () => {
    const s = world({
      monthlyPay: 200000,
      payDays: [15],
      accounts: [{ id: 'chq', openingBalance: 50000, balanceDate: '2026-12-01' }],
      categories: [{ id: 'rent', group: 'bills', monthlyBudget: 120000, dueDay: 1 }],
    });
    // Dec 10 → next pay Dec 15 → after Jan 15 → project through Jan 14.
    const low = projectLowest(s, '2026-12-10', 10000);
    expect(low.until).toBe('2027-01-14');
    // Rent for December already passed and is unpaid → counted today.
    expect(low).toMatchObject({ balance: 50000 - 10000 - 120000, date: '2026-12-10', belowZero: true });
  });
});

describe('paycheck receipt', () => {
  const pay = latestPaycheck(ex)!;
  const withAmount = (amount: number) => {
    const s: State = { ...ex, txns: { ...ex.txns, [pay.id]: { ...pay, amount } } };
    return paycheckReceipt(s, pay.id)!;
  };
  const amounts = (r: ReturnType<typeof withAmount>) => r.lines.map((l) => l.amount);
  const total = (r: ReturnType<typeof withAmount>) => r.lines.reduce((a, l) => a + l.amount, 0);

  it('lines sum exactly, rounding goes in the last line', () => {
    for (const amt of [238000, 238037, 300000, 199999, 100000, 90000, 1]) {
      expect(total(withAmount(amt))).toBe(amt);
    }
    expect(amounts(withAmount(238037))).toEqual([95500, 84500, 48000, 10037]);
    for (const l of withAmount(238037).lines.slice(0, 3)) expect(l.amount % 100).toBe(0);
  });

  it('bigger paycheck: usual shares, extra is not planned', () => {
    expect(amounts(withAmount(300000))).toEqual([95500, 84500, 48000, 72000]);
    expect(withAmount(300000).short).toBe(false);
  });

  it('short paycheck: trim not planned → savings (largest gap first) → everyday; bills never', () => {
    const r = withAmount(200000);
    expect(r.short).toBe(true);
    expect(r.shortBy).toBe(38000);
    expect(amounts(r)).toEqual([95500, 84500, 20000, 0]);
    // Emergency fund has the largest gap, so it is trimmed first.
    expect(r.lines[2].items!.map((i) => [i.name, i.amount])).toEqual([
      ['Emergency fund', 0],
      ['Trip to Lisbon', 10000],
      ['New laptop', 10000],
    ]);
    expect(r.note).toBe('This paycheck is $380 less than the usual $2,380. We trimmed $100 from Not planned yet, $280 from savings. Bills are fully covered.');
    expect(r.suggestion).toBeNull();

    expect(amounts(withAmount(100000))).toEqual([95500, 4500, 0, 0]);
    const tiny = withAmount(90000);
    expect(amounts(tiny)).toEqual([95500, 0, 0, -5500]);
    expect(tiny.note).toContain('$55 is missing');
  });

  it('three pay days and odd budgets still sum exactly', () => {
    const s = world({
      monthlyPay: 500000,
      payDays: [1, 10, 20],
      categories: [
        { id: 'b', group: 'bills', monthlyBudget: 100001 },
        { id: 'e', group: 'everyday', monthlyBudget: 77777 },
        { id: 'p', group: 'income' },
      ],
      goals: [{ monthly: 33333, target: 100000 }],
      txns: [{ id: 'pay', amount: 166667, categoryId: 'p' }],
    });
    const r = paycheckReceipt(s, 'pay')!;
    expect(r.expected).toBe(166667);
    expect(r.lines.map((l) => l.amount)).toEqual([33300, 25900, 11100, 166667 - 33300 - 25900 - 11100]);
    expect(r.short).toBe(false);
  });

  it('suggestion sends spare money to the goal that is short', () => {
    const r = withAmount(238000);
    expect(r.suggestion!.text).toBe(
      '$100 has no job yet. Send $17 of it to New laptop each paycheck and that goal is no longer short. The rest stays as a cushion.',
    );
  });

  it('latestPaycheck picks the newest income txn; unknown txn → null', () => {
    expect(latestPaycheck(ex)!.id).toBe('ex-t023');
    expect(paycheckReceipt(ex, 'nope')).toBeNull();
    expect(latestPaycheck(world({}))).toBeNull();
  });
});
