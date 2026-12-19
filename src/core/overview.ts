// Month overview: money in, spent and saved for one calendar month, plus an honest bottom line.
// Spending comes straight from money.ts `monthTotals` and the bill/savings plan from
// `monthSummary`, so every number matches Home, Budget and the paycheck receipt.
// Pure: `today` is passed in; nothing reads the clock.
import { addDays, monthEnd, monthOf, payDatesInMonth, paychecksOn } from './dates';
import { allocations, monthSummary, monthTotals, resolveCategory, UNCATEGORISED, usualPaycheck } from './money';
import { stateForMonth } from './spread';
import type { Cents, ID, ISODate, State, YearMonth } from './types';

/** One transaction's share of a row: the whole txn, or its split part for that category. */
export interface MonthTxn {
  id: ID;
  date: ISODate;
  payee: string;
  /** Signed, as stored: negative = money out, positive = money in (refunds on a spending row). */
  amount: Cents;
  /** True when this is one part of a split txn. */
  split: boolean;
  /** True for money in on a card with no category yet: most likely a payment, listed with transfers. */
  noCategory?: boolean;
}

export interface IncomeRow {
  /** Category id, or UNCATEGORISED for money in with no category yet. */
  categoryId: ID;
  name: string;
  amount: Cents;
  /** The month's txns behind `amount`, newest first (they sum to `amount`). */
  txns: MonthTxn[];
}

export interface SpendRow {
  /** Category id, or UNCATEGORISED for money out with no category yet. */
  categoryId: ID;
  name: string;
  /** Money out net of refunds (positive = spent). */
  amount: Cents;
  /** The category's monthly budget (0 for Uncategorised or no budget), as Budget shows it. */
  budget: Cents;
  /** amount / budget, never below 0 (1 when there is spending but no budget), as Budget's bars. */
  pct: number;
  /** Everyday only, as Budget: over 85% of its budget, or spending with no budget. */
  warn: boolean;
  /** The month's txns behind `amount`, newest first (their amounts sum to −`amount`). */
  txns: MonthTxn[];
}

export interface SpendGroup {
  key: 'bills' | 'everyday';
  /** Group total: monthSummary's billsPaid or everydaySpent. */
  total: Cents;
  /** Largest first. */
  rows: SpendRow[];
}

/** The rest of the current month: pay still to come and what is still planned to go out. */
export interface Outlook {
  /** Money in so far + paychecks still to come this month. */
  expected: Cents;
  /** Paychecks still to come this month (0 when the plan has no pay). */
  paychecksLeft: number;
  /** The next of those paychecks, or null when none is left this month. */
  nextPayday: ISODate | null;
  /** The usual paycheck (monthlyPay ÷ paychecks per month), as the receipt counts it. */
  paycheck: Cents;
  /** Planned amounts of bills not paid yet this month (Budget's "still to pay"). */
  billsDue: Cents;
  /** Planned savings for the month not moved yet (never negative). */
  savingsToMove: Cents;
  /** expected − spent − saved − billsDue − savingsToMove. */
  left: Cents;
}

export interface MonthOverview {
  month: YearMonth;
  /** True when `month` is the month of `today` (numbers are "so far"). */
  current: boolean;
  /** Last day of the range shown: today for the current month, else the month's last day. */
  through: ISODate;
  moneyIn: Cents;
  /** Bills + everyday, equal to monthSummary's spent. */
  spent: Cents;
  /** Money moved to savings less money taken back out. */
  saved: Cents;
  /** Money in by source, largest first. */
  incomeBy: IncomeRow[];
  /** Bills, then everyday; groups with no spending are left out. */
  spending: SpendGroup[];
  /** Card payments and moves between your own accounts: shown, never counted. */
  transfers: Cents;
  /** The month's savings txns behind `saved`, each side as it was recorded, newest first. */
  savedTxns: MonthTxn[];
  /**
   * The month's transfer txns, each side as it was recorded (a card payment can show twice: out of
   * chequing and onto the card), plus card money in with no category yet. Newest first. Money out
   * among them sums to `transfers`.
   */
  transferTxns: MonthTxn[];
  /** Current month only. */
  outlook: Outlook | null;
  /** Past months with money in: moneyIn − spent − saved. Null otherwise. */
  kept: Cents | null;
}

/** A deposit this many days before a payday (or on it) is that paycheck arriving early. */
const EARLY_DAYS = 3;

const ok = (v: number) => (Number.isFinite(v) ? v : 0);
const byAmount = <T extends { amount: Cents; name: string }>(a: T, b: T) => b.amount - a.amount || a.name.localeCompare(b.name);

/** Days apart that the two sides of one move to savings may be recorded on. */
const PAIR_DAYS = 5;

const byNewest = (a: MonthTxn, b: MonthTxn) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? 1 : -1);

/** Money in, savings and transfers in a month, plus the txns behind each income and spending row. */
function flows(s: State, month: YearMonth) {
  const income = new Map<ID, Cents>();
  const txnsBy = { income: new Map<ID, MonthTxn[]>(), spend: new Map<ID, MonthTxn[]>() };
  const savedTxns: MonthTxn[] = [];
  const transferTxns: MonthTxn[] = [];
  const list = (m: Map<ID, MonthTxn[]>, k: ID, x: MonthTxn) => (m.get(k) ?? m.set(k, []).get(k)!).push(x);
  const payDeposits: { date: ISODate; amount: Cents }[] = [];
  // A move to savings can be recorded on the savings account (+ in), on the account it came
  // from (− out), or both. Count the savings-account side, and the other side only when it has
  // no matching savings-account entry, so the total never depends on which side was imported.
  const savingsSide: { date: ISODate; amount: Cents; used: boolean }[] = [];
  const otherSide: { date: ISODate; amount: Cents }[] = [];
  let transfers = 0;
  for (const t of Object.values(s.txns)) {
    if (t.deleted || monthOf(t.date) !== month) continue;
    const kind = s.accounts[t.accountId]?.kind;
    const parts = allocations(s, t);
    for (const { category, amount: raw } of parts) {
      const amount = ok(raw);
      const row: MonthTxn = { id: t.id, date: t.date, payee: t.payee, amount, split: parts.length > 1 };
      if (!category) {
        // Unknown money in on a bank account counts as money in (and may be an early paycheck).
        // On a card it is most likely a payment or refund, which is not income. Unknown money
        // out is everyday spending (monthTotals).
        if (amount > 0 && kind !== 'credit') {
          income.set(UNCATEGORISED, (income.get(UNCATEGORISED) ?? 0) + amount);
          list(txnsBy.income, UNCATEGORISED, row);
          payDeposits.push({ date: t.date, amount });
        } else if (amount < 0) {
          list(txnsBy.spend, UNCATEGORISED, row);
        } else if (amount > 0) {
          transferTxns.push({ ...row, noCategory: true });
        }
      } else if (category.group === 'income') {
        income.set(category.id, (income.get(category.id) ?? 0) + amount);
        list(txnsBy.income, category.id, row);
        if (amount > 0) payDeposits.push({ date: t.date, amount });
      } else if (category.group === 'savings') {
        if (amount !== 0) savedTxns.push(row);
        if (kind === 'savings') savingsSide.push({ date: t.date, amount, used: false });
        else otherSide.push({ date: t.date, amount });
      } else if (category.group === 'transfer') {
        if (amount < 0) transfers += -amount;
        if (amount !== 0) transferTxns.push(row);
      } else if (amount !== 0) {
        // bills and everyday: totals come from monthTotals (refunds there reduce spending, never income)
        list(txnsBy.spend, category.id, row);
      }
    }
  }
  let saved = savingsSide.reduce((n, x) => n + x.amount, 0);
  for (const o of otherSide.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    const twin = savingsSide.find(
      (x) => !x.used && x.amount === -o.amount && x.date >= addDays(o.date, -PAIR_DAYS) && x.date <= addDays(o.date, PAIR_DAYS),
    );
    if (twin) twin.used = true;
    else saved -= o.amount;
  }
  for (const m of [txnsBy.income, txnsBy.spend]) for (const xs of m.values()) xs.sort(byNewest);
  savedTxns.sort(byNewest);
  transferTxns.sort(byNewest);
  return { income, txnsBy, payDeposits, saved, transfers, savedTxns, transferTxns };
}

/**
 * Paydays from `today` on this month that have not arrived yet. A payday counts as arrived when a
 * pay-sized deposit (at least half the usual paycheck) lands on it or up to EARLY_DAYS before.
 */
function paydaysLeft(s: State, today: ISODate, paycheck: Cents, deposits: { date: ISODate; amount: Cents }[]): ISODate[] {
  if (paycheck <= 0) return [];
  const unused = deposits.filter((d) => d.amount * 2 >= paycheck).sort((a, b) => (a.date < b.date ? -1 : 1));
  const out: ISODate[] = [];
  for (const day of payDatesInMonth(monthOf(today), s.plan)) {
    // Today's payday still counts until its deposit shows up.
    if (day < today) continue;
    // Two listed days that land on one date (30 and 31 in February) are two paychecks.
    for (let n = paychecksOn(day, s.plan) || 1; n > 0; n--) {
      const i = unused.findIndex((d) => d.date <= day && d.date >= addDays(day, -EARLY_DAYS));
      if (i >= 0) unused.splice(i, 1);
      else out.push(day);
    }
  }
  return out;
}

/** Overview of `month` ('YYYY-MM') as of `today`. A future month is all zeros. */
export function monthOverview(state: State, month: YearMonth, today: ISODate): MonthOverview {
  const cur = monthOf(today);
  const current = month === cur;
  const through = current ? today : monthEnd(month);
  if (month > cur) {
    return { month, current, through, moneyIn: 0, spent: 0, saved: 0, incomeBy: [], spending: [], transfers: 0, savedTxns: [], transferTxns: [], outlook: null, kept: null };
  }

  const s = stateForMonth(state, month);
  const tot = monthTotals(s, month);
  const f = flows(s, month);
  const nameOf = (id: ID) => (id === UNCATEGORISED ? 'Uncategorised' : (resolveCategory(s, id)?.name ?? 'Unknown'));

  const incomeBy: IncomeRow[] = [...f.income]
    .filter(([, amount]) => amount !== 0)
    .map(([categoryId, amount]) => ({ categoryId, name: nameOf(categoryId), amount, txns: f.txnsBy.income.get(categoryId) ?? [] }))
    .sort(byAmount);
  const moneyIn = incomeBy.reduce((n, r) => n + r.amount, 0);
  const spent = tot.billsPaid + tot.everydaySpent;

  // Rows and bars worked out exactly as monthSummary's everyday rows (Budget's bars).
  const groups: Record<SpendGroup['key'], SpendRow[]> = { bills: [], everyday: [] };
  for (const [categoryId, amount] of tot.byCategory) {
    if (amount === 0) continue;
    const c = categoryId === UNCATEGORISED ? null : s.categories[categoryId];
    const key = c?.group === 'bills' ? 'bills' : 'everyday';
    const budget = c && !c.archived ? ok(c.monthlyBudget) : 0;
    const pct = Math.max(0, budget > 0 ? amount / budget : amount > 0 ? 1 : 0);
    const warn = key === 'everyday' && (budget > 0 ? pct > 0.85 : amount > 0);
    groups[key].push({ categoryId, name: nameOf(categoryId), amount, budget, pct, warn, txns: f.txnsBy.spend.get(categoryId) ?? [] });
  }
  const spending: SpendGroup[] = (
    [
      { key: 'bills', total: tot.billsPaid, rows: groups.bills.sort(byAmount) },
      { key: 'everyday', total: tot.everydaySpent, rows: groups.everyday.sort(byAmount) },
    ] as SpendGroup[]
  ).filter((g) => g.rows.length > 0);

  let outlook: Outlook | null = null;
  let kept: Cents | null = null;
  if (current) {
    const m = monthSummary(state, today);
    const paycheck = usualPaycheck(s.plan);
    const left = paydaysLeft(s, today, paycheck, f.payDeposits);
    const expected = moneyIn + left.length * paycheck;
    const billsDue = m.unpaidBills.reduce((n, b) => n + b.planned, 0);
    const savingsToMove = Math.max(0, m.pay.savings - f.saved);
    outlook = {
      expected,
      paychecksLeft: left.length,
      nextPayday: left[0] ?? null,
      paycheck,
      billsDue,
      savingsToMove,
      left: expected - spent - f.saved - billsDue - savingsToMove,
    };
  } else if (moneyIn > 0) {
    kept = moneyIn - spent - f.saved;
  }

  return { month, current, through, moneyIn, spent, saved: f.saved, incomeBy, spending, transfers: f.transfers, savedTxns: f.savedTxns, transferTxns: f.transferTxns, outlook, kept };
}

/** Earliest month with any (non-deleted) txn, or the month of `today` when there is none earlier. */
export function earliestMonth(s: State, today: ISODate): YearMonth {
  let d = today;
  for (const t of Object.values(s.txns)) if (!t.deleted && typeof t.date === 'string' && t.date < d) d = t.date;
  return monthOf(d);
}

/**
 * Whether "of $expected" belongs next to money in on Budget, under "Pay this month $monthlyPay":
 * only when the month expects about the planned pay (within half a paycheck). A 3-paycheck month
 * on a bi-weekly schedule, or a big extra deposit, would read as a contradiction there.
 */
export function expectedMatchesPlan(o: Outlook | null, monthlyPay: Cents): boolean {
  if (!o || o.paycheck <= 0) return false;
  return Math.abs(o.expected - monthlyPay) * 2 < o.paycheck;
}
