// Paycheck receipt: where every dollar of one paycheck goes.
import { formatDollars, formatMoney } from './format';
import { activeCategories, activeGoals, billsPlannedOf, contributionOf, everydayBudgetOf, goalRow, resolveCategory, usualPaycheck } from './money';
import type { Cents, ID, ISODate, State, Txn } from './types';
import { stateForMonth } from './spread';
import { addMonths, diffDays, monthOf, payDatesInMonth, payPeriodDays, payScheduleOf, paychecksPerMonth } from './dates';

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
  /** Usual paycheck: monthlyPay ÷ average paychecks per month. */
  expected: Cents;
  /** amount / monthlyPay. */
  share: number;
  /** Always 4 lines in order: bills, everyday, savings, notPlanned. They sum exactly to amount. */
  lines: ReceiptLine[];
  /** amount < expected (never for an extra paycheck, which has nothing planned to trim). */
  short: boolean;
  /**
   * A paycheck beyond the usual count for its month (the 3rd with pay every two weeks, the 5th
   * weekly). The plan already counts on the usual ones, so all of it is "Not planned yet".
   */
  extra: boolean;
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

const ORDINALS = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th', '11th', '12th', '13th', '14th', '15th', '16th'];
const ordinal = (n: number) => ORDINALS[n - 1] ?? `${n}th`;

/**
 * For repeating schedules: which paycheck of its month `date` is (the nearest scheduled payday,
 * so a deposit that lands a day or two early or late still counts as that payday), and whether
 * that month has more paychecks than the usual floor(paychecks per month). Null otherwise.
 */
export function extraPaycheckInfo(s: State, date: ISODate): { index: number; usual: number; inMonth: number } | null {
  const sc = payScheduleOf(s.plan);
  const period = payPeriodDays(sc);
  if (period === null) return null;
  const usual = Math.max(1, Math.floor(paychecksPerMonth(sc) + 1e-9));
  const m = monthOf(date);
  let best: { date: ISODate; dist: number } | null = null;
  for (const ym of [addMonths(m, -1), m, addMonths(m, 1)]) {
    for (const d of payDatesInMonth(ym, sc)) {
      const dist = Math.abs(diffDays(d, date));
      if (!best || dist < best.dist) best = { date: d, dist };
    }
  }
  if (!best || best.dist > Math.floor(period / 2)) return null;
  const dates = payDatesInMonth(monthOf(best.date), sc);
  const index = dates.indexOf(best.date) + 1;
  return index > usual ? { index, usual, inMonth: dates.length } : null;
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
  // Average paychecks per month: weekly 52/12, every two weeks 26/12, days of the month: how many.
  const n = paychecksPerMonth(s.plan) > 0 ? paychecksPerMonth(s.plan) : 1;
  const monthlyPay = s.plan.monthlyPay;
  const expected = monthlyPay > 0 ? usualPaycheck(s.plan) || Math.round(monthlyPay) : amount;
  // The 3rd paycheck in a two-paycheck month (or 5th weekly): the plan already counts on the
  // usual ones, so nothing is planned for this one.
  const extraInfo = monthlyPay > 0 ? extraPaycheckInfo(s, txn.date) : null;
  const extra = !!extraInfo;
  const planned = monthlyPay > 0 && !extra;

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
  if (spare > 0 && !extra) {
    const behind = activeGoals(s)
      .map((g) => goalRow(g, txn.date))
      .filter((r) => r.short > 0)
      .sort((a, b) => b.short - a.short)[0];
    if (behind) {
      const per = Math.min(spare, ceilDollars(behind.short / n));
      const perMonth = Math.round(per * n);
      const fixes = perMonth >= behind.short;
      suggestion = {
        goalId: behind.goal.id,
        goalName: behind.goal.name,
        amount: per,
        monthlyIncrease: perMonth,
        text:
          `${$(notPlanned)} has no job yet. Send ${$(per)} of it to ${behind.goal.name} each paycheck and ` +
          (fixes ? 'that goal is no longer short.' : `that goal gets ${$(perMonth)} a month closer.`) +
          (per < spare ? ' The rest stays as a cushion.' : ''),
        cta: `Send ${$(per)} to ${behind.goal.name} each payday`,
      };
    }
  }

  let note = 'Bills always come first. If a paycheck is short, savings get trimmed before bills or everyday money.';
  if (extraInfo) {
    note =
      `${ordinal(extraInfo.index)} paycheck this month: nothing is planned for it yet. ` +
      `Most months have ${extraInfo.usual}, and your plan already counts on those, so all ${$c(amount)} is extra. ` +
      'Give it a job: a goal, a cushion, or next month.';
  } else if (short) {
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
    : extra && goals.length
      ? "Covered by this month's usual paychecks"
      : 'No savings goals yet';
  const lines: ReceiptLine[] = [
    {
      key: 'bills',
      name: 'Fixed bills',
      amount: bills,
      sub: extra
        ? "Covered by this month's usual paychecks"
        : billCats.length
          ? `This paycheck's share of ${joinNames(billCats.map((c) => c.name), true)}`
          : 'No bills set up',
    },
    {
      key: 'everyday',
      name: 'Everyday',
      amount: everyday,
      sub: extra
        ? "Covered by this month's usual paychecks"
        : dayCats.length
          ? joinNames(dayCats.map((c) => c.name), false)
          : 'No everyday categories set up',
    },
    { key: 'savings', name: 'To savings', amount: savings(), sub: savedSub, items },
    {
      key: 'notPlanned',
      name: 'Not planned yet',
      amount: notPlanned,
      sub: extra
        ? 'Extra paycheck this month'
        : suggestion
          ? 'Suggestion below'
          : notPlanned > 0
            ? 'A cushion until you give it a job'
            : 'Every dollar has a job',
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
    extra,
    note,
    suggestion,
  };
}
