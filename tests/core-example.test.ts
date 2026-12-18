import { describe, expect, it } from 'vitest';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import { accountBalances, goalsSummary, monthSummary } from '../src/core/money';
import { affordCheck } from '../src/core/afford';
import { latestPaycheck, paycheckReceipt } from '../src/core/receipt';
import { guessCategory } from '../src/core/rules';

const s = materialize(exampleOps('dev-a'));

describe('example world (mockups)', () => {
  it('Home numbers', () => {
    const m = monthSummary(s, EXAMPLE_TODAY);
    expect(m.safeToSpend).toBe(50800);
    expect(m.everydaySpent).toBe(118200);
    expect(m.spent).toBe(299600);
    expect(m.planned).toBe(360000);
    expect(m.billsPaid).toBe(181400);
    expect(m.unpaidBills.map((b) => b.category.name)).toEqual(['Hydro']);
    expect(m.daysLeft).toBe(14);
    expect(m.perDay).toBe(3628);
    expect(m.perDayWhole).toBe(3600);
    expect(m.paceDiffRounded).toBe(20000); // "$200 over pace"
    expect(Math.round(m.pacePct * 100)).toBe(78);
    expect(Math.round(m.spentPct * 100)).toBe(83);
    expect(m.unreviewed).toBe(8);
    expect(m.nextPayday).toBe('2026-12-31');
    expect(m.flags.map((f) => f.text)).toEqual([
      'Hydro bill due Saturday',
      'Eating out is at 92% with 14 days left',
      'New laptop is $33 a month short',
    ]);
    expect(m.flags[0].amount).toBe(9600);
  });

  it('Budget rows', () => {
    const m = monthSummary(s, EXAMPLE_TODAY);
    const row = (n: string) => m.everyday.find((r) => r.name === n)!;
    expect(row('Groceries').spent).toBe(41000);
    expect(row('Eating out').spent).toBe(20300);
    expect(row('Eating out').warn).toBe(true);
    expect(row('Transport').spent).toBe(9600);
    expect(row('Shopping').spent).toBe(6400);
    expect(row('Health').spent).toBe(3800);
    expect(row('Fun').spent).toBe(31100);
    expect(row('Uncategorised').spent).toBe(6000);
    expect(m.pay).toEqual({ monthlyPay: 476000, bills: 191000, everyday: 169000, savings: 96000, notPlanned: 20000, overPlanned: false });
  });

  it('week', () => {
    const w = monthSummary(s, EXAMPLE_TODAY).week;
    expect(w).toMatchObject({ start: '2026-12-14', end: '2026-12-20', index: 3, daysLeft: 3, free: 3628 * 3 });
    expect(w.spent).toBe(710 + 4626 + 3478 + 8640 + 685 + 4217 + 6000 + 1200 + 1825 + 2450);
    expect(w.total).toBe(w.free + w.spent);
  });

  it('accounts and goals', () => {
    expect(accountBalances(s).map((a) => [a.account.name, a.balance])).toEqual([
      ['Chequing', 214000],
      ['Savings (HISA)', 300000],
      ['TFSA', 210000],
      ['Visa', -61200],
    ]);
    const g = goalsSummary(s, EXAMPLE_TODAY);
    expect(g.savedTotal).toBe(510000);
    expect(g.savedByMonth.map((x) => x.amount / 100)).toEqual([520, 610, 800, 450, 800, 400]);
    const laptop = g.goals.find((x) => x.goal.name === 'New laptop')!;
    expect(laptop).toMatchObject({ monthsLeft: 6, need: 23334, short: 3334, onTrack: false });
    expect(g.goals.filter((x) => x.onTrack).length).toBe(2);
  });

  it('afford presets', () => {
    const easy = affordCheck(s, EXAMPLE_TODAY, 4500);
    expect(easy.verdict).toBe('easy');
    expect(easy.body).toBe("Safe to spend goes from $508 to $463. That's still about $33 a day until Dec 31.");
    const tight = affordCheck(s, EXAMPLE_TODAY, 26000);
    expect(tight.verdict).toBe('tight');
    expect(tight.options[0]).toMatchObject({ title: 'Wait for the Dec 31 paycheck', best: true, action: 'remind', date: '2026-12-31' });
    expect(tight.cta.label).toBe('Remind me on Dec 31');
    const no = affordCheck(s, EXAMPLE_TODAY, 90000);
    expect(no.verdict).toBe('no');
    expect(no.body).toContain('$392 more');
    expect(no.options[0].body).toBe('New goal: $900 by March at $300 a month. Safe to spend stays as it is.');
    expect(no.options[2].body).toBe('Pay it back at $150 a month once the current pay-back ends in April, done by October.');
  });

  it('paycheck receipt', () => {
    const pay = latestPaycheck(s)!;
    expect(pay.date).toBe('2026-12-15');
    const r = paycheckReceipt(s, pay.id)!;
    expect(r.lines.map((l) => l.amount / 100)).toEqual([955, 845, 480, 100]);
    expect(r.lines.reduce((a, l) => a + l.amount, 0)).toBe(238000);
    expect(r.short).toBe(false);
    expect(r.suggestion).toMatchObject({ goalName: 'New laptop', amount: 1700, monthlyIncrease: 3400 });
    expect(r.suggestion!.cta).toBe('Send $17 to New laptop each payday');
  });

  it('review guesses', () => {
    expect(guessCategory(s, 'Tim Hortons')).toMatchObject({ categoryId: 'ex-eating', reason: 'Same as your last 4 visits' });
    expect(guessCategory(s, 'NETFLIX.COM')).toMatchObject({ categoryId: 'ex-subs', reason: 'Your rule' });
    expect(guessCategory(s, 'E-transfer to M. Ali')).toMatchObject({ categoryId: null, reason: 'Pick one' });
  });
});
