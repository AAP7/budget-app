// Paycheck receipt: where every dollar of one paycheck goes.
import { formatDollars, formatMoney } from './format';
import { activeCategories, activeGoals, billsPlannedOf, contributionOf, everydayBudgetOf, goalRow, resolveCategory } from './money';
import type { Cents, ID, ISODate, State, Txn } from './types';
import { stateForMonth } from './spread';
import { monthOf } from './dates';

export interface ReceiptGoalItem {
  goalId: ID;
  name: string;
  /** This paycheck's share for the goal, including any borrowed pay-back. */
  amount: Cents;
}

export interface ReceiptLine {
  key: 'bills' | 'everyday' | 'savings' | 'notPlanned';
  name: string; // "Fixed bills", "Everyday", "To savings", "Not planned yet"
  amount: Cents;
  /** One plain line under the amount. */
  sub: string;
  /** savings only: per-goal amounts. */
  items?: ReceiptGoalItem[];
}

export interface ReceiptSuggestion {
  goalId: ID;
  goalName: string;
  /** Per paycheck, whole dollars. */
  amount: Cents;
  /** amount × paychecks per month — add this to goal.monthly to accept. */
  monthlyIncrease: Cents;
  /** "$100 has no job yet. Send $17 of it to New laptop each paycheck and that goal is no longer short." */
  text: string;
  /** Button label: "Send $17 to New laptop each payday". */
  cta: string;
}

export interface Receipt {
  txn: Txn;
  date: ISODate;
  /** The paycheck. */
  amount: Cents;
  /** Usual paycheck: monthlyPay / number of pay days. */
  expected: Cents;
  /** amount / monthlyPay. */
  share: number;
  /** Always 4 lines in order: bills, everyday, savings, notPlanned. They sum exactly to amount. */
  lines: ReceiptLine[];
  /** amount < expected. */
  short: boolean;
  shortBy: Cents;
  /** Plain explanation (what was trimmed when short). */
  note: string;
  suggestion: ReceiptSuggestion | null;
}

const roundDollars = (c: number) => Math.round(c / 100) * 100;
const ceilDollars = (c: number) => Math.ceil(c / 100) * 100;
const floorDollars = (c: number) => Math.floor(c / 100) * 100;

function joinNames(names: string[], lower: boolean): string {
  const n = names.map((x, i) => (lower || i > 0 ? x.toLowerCase() : x));
  return n.join(', ');
}

/** Most recent income txn (positive amount in an 'income' category). */
export function latestPaycheck(s: State): Txn | null {
  let best: Txn | null = null;
  for (const t of Object.values(s.txns)) {
    if (t.deleted || t.amount <= 0 || resolveCategory(s, t.categoryId)?.group !== 'income') continue;
    if (!best || t.date > best.date || (t.date === best.date && t.id > best.id)) best = t;
  }
  return best;
}

/**
 * Split one paycheck into bills / everyday / savings / not planned, in whole dollars, with the
 * remainder (and any cents) in the last line so the lines sum exactly to the paycheck.
 * A paycheck at or above its usual size gets the usual shares, extra goes to "Not planned yet".
 * A short paycheck is trimmed: Not planned yet → savings (largest gap first) → everyday.
 * Bills are never cut. Returns null if the txn doesn't exist.
 */
export function paycheckReceipt(s: State, txnId: ID): Receipt | null {
  const txn = s.txns[txnId];
  if (txn?.date) s = stateForMonth(s, monthOf(txn.date));
  // A receipt splits money that came in: nothing to split for money out, $0 or a deleted txn.
  if (!txn || txn.deleted || !Number.isFinite(txn.amount) || txn.amount <= 0) return null;
  const fmt = { locale: s.settings.locale, currency: s.settings.currency };
  const $ = (c: Cents) => formatDollars(c, fmt);
  /** Whole dollars when whole, else with cents (so 30¢ short never reads "$0 less"). */
  const $c = (c: Cents) => formatMoney(c, fmt);
  const amount = txn.amount;
  const n = Math.max(1, new Set(s.plan.payDays ?? []).size);
  const monthlyPay = s.plan.monthlyPay;
  const expected = monthlyPay > 0 ? Math.round(monthlyPay / n) : amount;
  const planned = monthlyPay > 0;

  // Biggest first, so the sub lines read "rent, insurance, …".
  const byBudget = (a: { monthlyBudget: Cents; name: string }, b: { monthlyBudget: Cents; name: string }) =>
    b.monthlyBudget - a.monthlyBudget || a.name.localeCompare(b.name);
  const billCats = activeCategories(s, 'bills').sort(byBudget);
  const dayCats = activeCategories(s, 'everyday').sort(byBudget);
  const payMonth = monthOf(txn.date);
  const goals = activeGoals(s).filter((g) => contributionOf(g, payMonth) > 0);

  const bills = planned ? roundDollars(billsPlannedOf(s) / n) : 0;
  let everyday = planned ? roundDollars(everydayBudgetOf(s) / n) : 0;
  const items: ReceiptGoalItem[] = planned
    ? goals.map((g) => ({ goalId: g.id, name: g.name, amount: roundDollars(contributionOf(g, payMonth) / n) }))
    : [];
  const savings = () => items.reduce((a, i) => a + i.amount, 0);

  const usualNotPlanned = Math.max(0, expected - bills - everyday - savings());
  let notPlanned = amount - bills - everyday - savings();
  const trimmed = { notPlanned: 0, savings: 0, everyday: 0 };
  if (notPlanned < 0) {
    // Not enough even after emptying "Not planned yet": trim in whole dollars, never bills.
    let deficit = ceilDollars(-notPlanned);
    const gap = (id: ID) => {
      const g = s.goals[id];
      return g.target - g.saved;
    };
    for (const it of items.slice().sort((a, b) => gap(b.goalId) - gap(a.goalId))) {
      const cut = Math.min(it.amount, deficit);
      it.amount -= cut;
      trimmed.savings += cut;
      deficit -= cut;
    }
    const cut = Math.min(everyday, deficit);
    everyday -= cut;
    trimmed.everyday = cut;
    notPlanned = amount - bills - everyday - savings();
  }
  const short = planned && amount < expected;
  const shortBy = short ? expected - amount : 0;
  if (short) trimmed.notPlanned = Math.min(usualNotPlanned, shortBy);

  // Suggestion: give spare money to the goal that is furthest behind.
  let suggestion: ReceiptSuggestion | null = null;
  const spare = floorDollars(notPlanned);
  if (spare > 0) {
    const behind = activeGoals(s)
      .map((g) => goalRow(g, txn.date))
      .filter((r) => r.short > 0)
      .sort((a, b) => b.short - a.short)[0];
    if (behind) {
      const per = Math.min(spare, ceilDollars(behind.short / n));
      const fixes = per * n >= behind.short;
      suggestion = {
        goalId: behind.goal.id,
        goalName: behind.goal.name,
        amount: per,
        monthlyIncrease: per * n,
        text:
          `${$(notPlanned)} has no job yet. Send ${$(per)} of it to ${behind.goal.name} each paycheck and ` +
          (fixes ? 'that goal is no longer short.' : `that goal gets ${$(per * n)} a month closer.`) +
          (per < spare ? ' The rest stays as a cushion.' : ''),
        cta: `Send ${$(per)} to ${behind.goal.name} each payday`,
      };
    }
  }

  let note = 'Bills always come first. If a paycheck is short, savings get trimmed before bills or everyday money.';
  if (short) {
    const parts: string[] = [];
    if (trimmed.notPlanned > 0) parts.push(`${$c(trimmed.notPlanned)} from Not planned yet`);
    if (trimmed.savings > 0) parts.push(`${$c(trimmed.savings)} from savings`);
    if (trimmed.everyday > 0) parts.push(`${$c(trimmed.everyday)} from everyday`);
    note =
      `This paycheck is ${$c(shortBy)} less than the usual ${$c(expected)}. ` +
      (parts.length ? `We trimmed ${parts.join(', ')}. ` : '') +
      (notPlanned < 0 ? `It doesn't cover this paycheck's share of bills: ${$c(-notPlanned)} is missing.` : 'Bills are fully covered.');
  }

  const savedSub = items.length
    ? items.map((i) => `${i.name} ${$(i.amount)}`).join(' · ')
    : 'No savings goals yet';
  const lines: ReceiptLine[] = [
    {
      key: 'bills',
      name: 'Fixed bills',
      amount: bills,
      sub: billCats.length ? `This paycheck's share of ${joinNames(billCats.map((c) => c.name), true)}` : 'No bills set up',
    },
    {
      key: 'everyday',
      name: 'Everyday',
      amount: everyday,
      sub: dayCats.length ? joinNames(dayCats.map((c) => c.name), false) : 'No everyday categories set up',
    },
    { key: 'savings', name: 'To savings', amount: savings(), sub: savedSub, items },
    {
      key: 'notPlanned',
      name: 'Not planned yet',
      amount: notPlanned,
      sub: suggestion ? 'Suggestion below' : notPlanned > 0 ? 'A cushion until you give it a job' : 'Every dollar has a job',
    },
  ];

  return {
    txn,
    date: txn.date,
    amount,
    expected,
    share: monthlyPay > 0 ? amount / monthlyPay : 1,
    lines,
    short,
    shortBy,
    note,
    suggestion,
  };
}
