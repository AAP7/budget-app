import { describe, expect, it } from 'vitest';
import { affordCheck, projectLowest } from '../src/core/afford';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { latestPaycheck, paycheckReceipt } from '../src/core/receipt';
import { materialize } from '../src/core/store';
import type { State } from '../src/core/types';
import { randomWorld, rng, world } from './core-helpers';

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

  it('tight: use a goal (not the emergency fund) that covers it; extra per month to stay on track', () => {
    const r = affordCheck(ex, T, 26000);
    expect(r.title).toBe('Yes, but December gets tight');
    expect(r.body).toBe('Safe to spend would drop from $508 to $248, about $17 a day for the last 14 days.');
    expect(r.options[1]).toMatchObject({ title: 'Buy it now', tag: '$17 a day', action: 'buy' });
    // Mockup: "Use the Lisbon fund · Trip fund drops to $640. Add $33 a month to stay on track for August."
    expect(r.options[2]).toMatchObject({
      title: 'Take it from Trip to Lisbon',
      action: 'from-goal',
      goalId: 'ex-goal-lisbon',
      body: 'Trip to Lisbon drops to $640. Add $33 a month to stay on track for August.',
      monthly: 3300,
    });
  });

  it('tight: the emergency fund is only the last resort, and only if it covers the amount', () => {
    const goals = [
      { id: 'ef', name: 'Emergency fund', saved: 500000, target: 900000, monthly: 40000 },
      { id: 'trip', name: 'Trip', saved: 30000, target: 100000, monthly: 10000, targetMonth: '2027-08' },
      { id: 'car', name: 'Car', saved: 45000, target: 900000, monthly: 10000, targetMonth: '2029-12' },
    ];
    const s = world({ categories: [{ id: 'f', monthlyBudget: 100000 }], goals, payDays: [15, 31] });
    const pick = (amount: number) => affordCheck(s, '2026-12-18', amount).options.find((o) => o.action === 'from-goal')?.goalId;
    expect(pick(30000)).toBe('car'); // most saved of the non-emergency goals that cover it
    expect(pick(40000)).toBe('car');
    expect(pick(46000)).toBe('ef'); // nothing else covers it
    const noEf = world({ categories: [{ id: 'f', monthlyBudget: 100000 }], goals: goals.slice(1) });
    expect(affordCheck(noEf, '2026-12-18', 50000).options.some((o) => o.action === 'from-goal')).toBe(false);
    // A target more than a year away is shown with its year.
    expect(affordCheck(s, '2026-12-18', 30000).options[2].body).toContain('for Dec 2029');
  });

  it('a bad amount (NaN, negative) is treated as $0, never as NaN', () => {
    for (const bad of [Number.NaN, -500, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      const r = affordCheck(ex, T, bad);
      expect(r.amount).toBe(0);
      expect(r.verdict).toBe('easy');
      expect(r.body).not.toContain('NaN');
      expect(Number.isFinite(r.lowest.balance)).toBe(true);
    }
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
  it('pay days that land on the same date (30 and 31 in February) still pay both halves', () => {
    const s = world({ monthlyPay: 200000, payDays: [30, 31], accounts: [{ id: 'chq', openingBalance: 0, balanceDate: '2027-02-01' }] });
    // Feb 10 → next pay Feb 28 (both halves) → after Mar 30 → until Mar 29
    const low = projectLowest(s, '2027-02-10', 0);
    expect(low.until).toBe('2027-03-29');
    expect(low.balance).toBe(0);
    // $1,500 today → −1,500; Feb 28 both halves +2,000 → +500; Mar 1 rent 2,500 → −2,000 (lowest)
    const withRent = world({
      monthlyPay: 200000,
      payDays: [30, 31],
      accounts: [{ id: 'chq', openingBalance: 0, balanceDate: '2027-02-01' }],
      categories: [{ id: 'r', name: 'Rent', group: 'bills', monthlyBudget: 250000, dueDay: 1 }],
      txns: [{ categoryId: 'r', amount: -250000, date: '2027-02-01', accountId: 'other' }], // Feb rent paid
    });
    expect(projectLowest(withRent, '2027-02-10', 150000)).toMatchObject({ balance: -200000, date: '2027-03-01' });
  });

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

  it('temporary bills count only in their own months, also through affordCheck', () => {
    const base = {
      monthlyPay: 0,
      payDays: [15],
      accounts: [{ id: 'chq', openingBalance: 100000, balanceDate: '2026-12-01' }],
    };
    // A spread that starts next month is charged on its January and February due days
    // (projection runs Dec 20 → Feb 14, the day before the payday after next)…
    const starts = world({ ...base, categories: [{ id: 'p', name: 'Phone (3 payments)', group: 'bills', monthlyBudget: 30000, dueDay: 5, startMonth: '2027-01', endMonth: '2027-03' }] });
    expect(projectLowest(starts, '2026-12-20', 0)).toMatchObject({ balance: 40000, date: '2027-02-05', until: '2027-02-14' });
    expect(affordCheck(starts, '2026-12-20', 0).lowest).toMatchObject({ balance: 40000, date: '2027-02-05' });
    // …and one that ended this month is not charged again in January.
    const ended = world({
      ...base,
      categories: [{ id: 'p', name: 'Phone (3 payments)', group: 'bills', monthlyBudget: 30000, dueDay: 5, startMonth: '2026-10', endMonth: '2026-12' }],
      txns: [{ categoryId: 'p', amount: -30000, date: '2026-12-05', accountId: 'other' }],
    });
    expect(affordCheck(ended, '2026-12-20', 0).lowest.balance).toBe(100000);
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
    expect(amounts(withAmount(238037))).toEqual([95500, 84500, 40000, 18037]);
    for (const l of withAmount(238037).lines.slice(0, 3)) expect(l.amount % 100).toBe(0);
  });

  it('bigger paycheck: usual shares, extra is not planned', () => {
    expect(amounts(withAmount(300000))).toEqual([95500, 84500, 40000, 80000]);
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
    expect(r.note).toBe('This paycheck is $380 less than the usual $2,380. We trimmed $180 from Not planned yet, $200 from savings. Bills are fully covered.');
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
      '$180 has no job yet. Send $17 of it to New laptop each paycheck and that goal is no longer short. The rest stays as a cushion.',
    );
  });

  it('latestPaycheck picks the newest income txn; unknown txn → null', () => {
    expect(latestPaycheck(ex)!.id).toBe('ex-t023');
    expect(paycheckReceipt(ex, 'nope')).toBeNull();
    expect(latestPaycheck(world({}))).toBeNull();
  });
});

describe('paycheck receipt: edge cases (review)', () => {
  it('only a real money-in txn gets a receipt', () => {
    const s = world({
      monthlyPay: 200000,
      categories: [{ id: 'p', group: 'income' }],
      txns: [
        { id: 'out', amount: -5000, categoryId: 'p' },
        { id: 'zero', amount: 0, categoryId: 'p' },
        { id: 'gone', amount: 100000, categoryId: 'p', deleted: true },
        { id: 'ok', amount: 100000, categoryId: 'p' },
      ],
    });
    expect(paycheckReceipt(s, 'out')).toBeNull();
    expect(paycheckReceipt(s, 'zero')).toBeNull();
    expect(paycheckReceipt(s, 'gone')).toBeNull();
    expect(paycheckReceipt(s, 'ok')).not.toBeNull();
  });

  it('a few cents short is said in cents, not "$0 less"', () => {
    const s = world({ monthlyPay: 200000, payDays: [15, 31], categories: [{ id: 'p', group: 'income' }], txns: [{ id: 'pay', amount: 99970, categoryId: 'p' }] });
    const r = paycheckReceipt(s, 'pay')!;
    expect(r.short).toBe(true);
    expect(r.note).toContain('$0.30 less than the usual $1,000');
  });

  it('no plan yet (monthly pay 0): everything is "Not planned yet"', () => {
    const s = world({ monthlyPay: 0, categories: [{ id: 'p', group: 'income' }, { id: 'b', group: 'bills', monthlyBudget: 5000 }], txns: [{ id: 'pay', amount: 12345, categoryId: 'p' }] });
    const r = paycheckReceipt(s, 'pay')!;
    expect(r.lines.map((l) => l.amount)).toEqual([0, 0, 0, 12345]);
    expect(r.short).toBe(false);
  });

  it('subs list the biggest bills and categories first', () => {
    const r = paycheckReceipt(ex, latestPaycheck(ex)!.id)!;
    expect(r.lines[0].sub).toBe("This paycheck's share of rent, insurance, internet, hydro, phone, subscriptions");
    expect(r.lines[1].sub).toBe('Groceries, fun, eating out, transport, shopping, health');
  });
});

describe('invariants over random worlds', () => {
  const days = ['2026-12-01', '2026-12-18', '2026-12-31', '2027-02-28', '2028-02-29'];

  it('receipt lines always sum exactly to the paycheck; bills are never cut', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const s = randomWorld(seed, days[seed % days.length]);
      s.categories.inc = { id: 'inc', name: 'Pay', group: 'income', monthlyBudget: 0 };
      const r = rng(seed * 7);
      for (const amount of [1, r.int(1, 50000), r.int(50000, 500000), r.int(1, 2_000_000), s.plan.monthlyPay || 1]) {
        s.txns.pay = { id: 'pay', date: days[seed % days.length], amount, payee: 'Payroll', accountId: 'chq', categoryId: 'inc', reviewed: true };
        const rc = paycheckReceipt(s, 'pay')!;
        expect(rc.lines.map((l) => l.key)).toEqual(['bills', 'everyday', 'savings', 'notPlanned']);
        expect(rc.lines.reduce((a, l) => a + l.amount, 0)).toBe(amount);
        for (const l of rc.lines.slice(0, 3)) {
          expect(l.amount % 100).toBe(0);
          expect(l.amount).toBeGreaterThanOrEqual(0);
        }
        expect(rc.lines[2].amount).toBe(rc.lines[2].items!.reduce((a, i) => a + i.amount, 0));
        if (rc.lines[3].amount < 0) {
          // only possible when bills alone exceed the paycheck: savings and everyday are already at 0
          expect(rc.lines[1].amount + rc.lines[2].amount).toBe(0);
        }
        if (rc.suggestion) expect(rc.suggestion.amount).toBeLessThanOrEqual(rc.lines[3].amount);
        expect(rc.note).not.toMatch(/NaN|\$0 less/);
      }
    }
  });

  it('afford verdict never gets better as the amount grows; exactly one best option', () => {
    const rank = { easy: 0, tight: 1, no: 2 } as const;
    for (let seed = 1; seed <= 150; seed++) {
      const today = days[seed % days.length];
      const s = randomWorld(seed, today);
      const r = rng(seed);
      const amounts = [0, 1, ...Array.from({ length: 12 }, () => r.int(0, 300000))].sort((a, b) => a - b);
      let prev = 0;
      for (const amount of amounts) {
        const res = affordCheck(s, today, amount);
        expect(rank[res.verdict]).toBeGreaterThanOrEqual(prev);
        prev = rank[res.verdict];
        expect(res.options.filter((o) => o.best)).toHaveLength(1);
        expect(res.cta.action).toBe(res.options.find((o) => o.best)!.action);
        expect(`${res.title} ${res.body} ${res.options.map((o) => o.body + o.tag).join(' ')}`).not.toMatch(/NaN|undefined|Infinity/);
        expect(Number.isFinite(res.lowest.balance)).toBe(true);
        const from = res.options.find((o) => o.action === 'from-goal');
        if (from && res.verdict === 'tight') expect(s.goals[from.goalId!].saved).toBeGreaterThanOrEqual(amount);
      }
    }
  });
});
