// "This month" overview: money in, spent, saved and what's left for one calendar month.
// Spending comes straight from money.ts `monthTotals`, so everyday and bills match monthSummary
// (Home, Budget) exactly. Pure: `today` is passed in; nothing reads the clock.
import { addMonths, dayInMonth, daysInMonth, monthEnd, monthOf, parts } from './dates';
import { allocations, monthTotals, resolveCategory, UNCATEGORISED } from './money';
import type { CategoryGroup, Cents, ID, ISODate, State, YearMonth } from './types';

export interface IncomeRow {
  /** Category id, or UNCATEGORISED for money in with no category yet. */
  categoryId: ID;
  name: string;
  amount: Cents;
}

export interface SpendRow {
  /** Category id, or UNCATEGORISED for money out with no category yet. */
  categoryId: ID;
  name: string;
  group: Extract<CategoryGroup, 'bills' | 'everyday'>;
  /** Money out net of refunds (positive = spent). */
  amount: Cents;
}

export interface MonthTotalsLite {
  month: YearMonth;
  /** Last day counted: month end, or today for the current month. */
  through: ISODate;
  moneyIn: Cents;
  spent: Cents;
  saved: Cents;
  /** moneyIn − spent − saved (negative when more went out than came in). */
  left: Cents;
}

export interface MonthOverview extends MonthTotalsLite {
  /** True when `month` is the month of `today` (numbers are "so far"). */
  current: boolean;
  /** Money in by income category, largest first; uncategorised money in on bank accounts last-ish by size. */
  incomeBy: IncomeRow[];
  /** Bills + everyday spending by category, largest first. Equals monthSummary's billsPaid + everydaySpent. */
  spentBy: SpendRow[];
  /** Bills paid (net), as monthSummary counts them. */
  billsSpent: Cents;
  /** Everyday spent (net of refunds), as monthSummary counts it. */
  everydaySpent: Cents;
  /** Money moved between your own accounts (card payments, transfers): shown, never counted. */
  transfers: Cents;
  /**
   * The month before, for a small comparison. For the current month it is counted up to the
   * same day of the month (clamped), so "so far" compares with "by this time last month".
   */
  prev: MonthTotalsLite;
}

const ok = (v: number) => (Number.isFinite(v) ? v : 0);

/** Money in, savings and transfers for a month through `through` (txns dated after it are left out). */
function flows(s: State, month: YearMonth, through: ISODate) {
  const income = new Map<ID, Cents>();
  let saved = 0;
  let transfers = 0;
  for (const t of Object.values(s.txns)) {
    if (t.deleted || monthOf(t.date) !== month || t.date > through) continue;
    const onCard = s.accounts[t.accountId]?.kind === 'credit';
    for (const { category, amount: raw } of allocations(s, t)) {
      const amount = ok(raw);
      if (!category) {
        // Unknown money in on a bank account counts as money in. On a card it is most likely a
        // payment or refund, which is not income. Unknown money out is spending (monthTotals).
        if (amount > 0 && !onCard) income.set(UNCATEGORISED, (income.get(UNCATEGORISED) ?? 0) + amount);
      } else if (category.group === 'income') {
        income.set(category.id, (income.get(category.id) ?? 0) + amount);
      } else if (category.group === 'savings') {
        // Money moved to savings (positive) less money taken back out (negative).
        saved += amount;
      } else if (category.group === 'transfer') {
        if (amount < 0) transfers += -amount;
      }
      // bills and everyday: counted by monthTotals (refunds there reduce spending, never income)
    }
  }
  return { income, saved, transfers };
}

/** The last day counted for `month`: its last day, today for the current month, or null if it is in the future. */
function throughFor(month: YearMonth, today: ISODate): ISODate | null {
  const cur = monthOf(today);
  if (month > cur) return null;
  return month === cur ? today : monthEnd(month);
}

function lite(s: State, month: YearMonth, through: ISODate | null): MonthTotalsLite {
  if (!through) return { month, through: monthEnd(month), moneyIn: 0, spent: 0, saved: 0, left: 0 };
  const tot = monthTotals(s, month, through);
  const f = flows(s, month, through);
  let moneyIn = 0;
  for (const v of f.income.values()) moneyIn += v;
  const spent = tot.billsPaid + tot.everydaySpent;
  return { month, through, moneyIn, spent, saved: f.saved, left: moneyIn - spent - f.saved };
}

/**
 * Overview of `month` ('YYYY-MM') as of `today`. Future months are all zeros; future-dated and
 * deleted txns are ignored.
 */
export function monthOverview(s: State, month: YearMonth, today: ISODate): MonthOverview {
  const through = throughFor(month, today);
  const current = month === monthOf(today);

  // Previous month: whole month, or up to the same day when looking at the current month.
  const prevMonth = addMonths(month, -1);
  const prevThrough = current
    ? dayInMonth(prevMonth, Math.min(parts(today).d, daysInMonth(prevMonth)))
    : throughFor(prevMonth, today);
  const prev = lite(s, prevMonth, prevThrough);

  if (!through) {
    return {
      ...lite(s, month, null),
      current,
      incomeBy: [],
      spentBy: [],
      billsSpent: 0,
      everydaySpent: 0,
      transfers: 0,
      prev,
    };
  }

  const tot = monthTotals(s, month, through);
  const f = flows(s, month, through);

  const nameOf = (id: ID) => (id === UNCATEGORISED ? 'Uncategorised' : (resolveCategory(s, id)?.name ?? s.categories[id]?.name ?? 'Unknown'));
  const byAmount = <T extends { amount: Cents; name: string }>(a: T, b: T) => b.amount - a.amount || a.name.localeCompare(b.name);

  const incomeBy: IncomeRow[] = [...f.income]
    .filter(([, amount]) => amount !== 0)
    .map(([categoryId, amount]) => ({ categoryId, name: nameOf(categoryId), amount }))
    .sort(byAmount);

  const spentBy: SpendRow[] = [...tot.byCategory]
    .filter(([, amount]) => amount !== 0)
    .map(([categoryId, amount]) => ({
      categoryId,
      name: nameOf(categoryId),
      group: (categoryId !== UNCATEGORISED && s.categories[categoryId]?.group === 'bills' ? 'bills' : 'everyday') as SpendRow['group'],
      amount,
    }))
    .sort(byAmount);

  let moneyIn = 0;
  for (const r of incomeBy) moneyIn += r.amount;
  const spent = tot.billsPaid + tot.everydaySpent;

  return {
    month,
    through,
    current,
    moneyIn,
    spent,
    saved: f.saved,
    left: moneyIn - spent - f.saved,
    incomeBy,
    spentBy,
    billsSpent: tot.billsPaid,
    everydaySpent: tot.everydaySpent,
    transfers: f.transfers,
    prev,
  };
}
