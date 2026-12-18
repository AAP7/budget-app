// All budget math. Pure: every function takes State and `today`; nothing reads the clock.
// Money is integer cents throughout; rounding happens only where the spec says so.
import {
  addDays,
  addMonths,
  dayInMonth,
  daysInMonth,
  diffDays,
  diffMonths,
  maxDate,
  minDate,
  monthEnd,
  monthOf,
  monthStart,
  nextPayDate,
  parts,
  weekStartOf,
} from './dates';
import { formatDate, formatDollars, plural } from './format';
import { stateForMonth } from './spread';
import type { Account, Category, Cents, Goal, ID, ISODate, State, Txn, YearMonth } from './types';

// ------------------------------------------------------------------ category helpers

/** Follow `mergedInto` to the surviving category. Missing/deleted → null. */
export function resolveCategory(s: State, id: ID | null | undefined): Category | null {
  let c = id ? s.categories[id] : undefined;
  for (let hops = 0; c?.mergedInto && hops < 20; hops++) c = s.categories[c.mergedInto];
  return c && !c.mergedInto ? c : null;
}

/** Categories shown in lists: not merged away, not archived. */
export function activeCategories(s: State, group?: Category['group']): Category[] {
  return Object.values(s.categories)
    .filter((c) => !c.mergedInto && !c.archived && (!group || c.group === group))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A txn's money per category: its splits if present, else the whole amount. */
export function allocations(s: State, t: Txn): { category: Category | null; amount: Cents }[] {
  if (t.splits && t.splits.length) {
    return t.splits.map((sp) => ({ category: resolveCategory(s, sp.categoryId), amount: cents(sp.amount) }));
  }
  return [{ category: resolveCategory(s, t.categoryId), amount: cents(t.amount) }];
}

/** Sum of cents. A corrupt value (NaN, Infinity, missing) counts as 0 instead of poisoning every total. */
const sum = (xs: number[]) => xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
/** A stored amount as usable cents (corrupt → 0). */
const cents = (v: unknown): Cents => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** Round to a multiple of `step`, halves away from zero (so −$45 → −$50 like +$45 → +$50). */
const roundTo = (v: number, step: number) => (Math.sign(v) * Math.round(Math.abs(v) / step) * step) || 0;

export const billsPlannedOf = (s: State) => sum(activeCategories(s, 'bills').map((c) => c.monthlyBudget));
export const everydayBudgetOf = (s: State) => sum(activeCategories(s, 'everyday').map((c) => c.monthlyBudget));
export const activeGoals = (s: State) => Object.values(s.goals).filter((g) => !g.archived);
/** Monthly pay-back into a goal; 0 once nothing is left to pay back. */
export const paybackOf = (g: Goal): Cents => (g.borrowed && cents(g.borrowed.amount) > 0 ? cents(g.borrowed.monthly) : 0);
/** Money going into a goal each month: its own monthly amount plus any pay-back. */
export const contributionOf = (g: Goal): Cents => cents(g.monthly) + paybackOf(g);
/** Goal contributions + borrowed pay-backs per month. */
export const savingsPlannedOf = (s: State) => sum(activeGoals(s).map(contributionOf));

/** Count of txns waiting in Review. */
export const unreviewedCount = (s: State) => Object.values(s.txns).filter((t) => !t.reviewed).length;

/** Bill due date in a month (missing dueDay is treated as the 1st). */
export const billDueDate = (c: Category, ym: YearMonth): ISODate => dayInMonth(ym, c.dueDay ?? 1);

// ------------------------------------------------------------------ month summary

/** Id used for the synthetic "Uncategorised" everyday row. */
export const UNCATEGORISED = 'uncategorised';

export interface BillRow {
  category: Category;
  /** Expected monthly amount. */
  planned: Cents;
  /** Money paid in this category this month (positive). */
  paid: Cents;
  /** A txn in this category exists this month. */
  isPaid: boolean;
  /** Due date this month (dueDay clamped to month length). */
  dueDate: ISODate;
  /** dueDate − today in days (negative = past). */
  daysUntilDue: number;
  /** Unpaid and due within the next 3 days (today counts). */
  dueSoon: boolean;
  /** Unpaid and the due date has passed. */
  overdue: boolean;
}

export interface EverydayRow {
  /** Category id, or UNCATEGORISED. */
  id: ID;
  name: string;
  /** null for Uncategorised. */
  category: Category | null;
  spent: Cents;
  budget: Cents;
  /** budget − spent (negative when over). */
  left: Cents;
  /** spent / budget as a fraction, never below 0 (1 when there is spending but no budget). */
  pct: number;
  /** spent/budget > 0.85. */
  warn: boolean;
}

export interface Flag {
  kind: 'bill' | 'category' | 'goals';
  /** Plain sentence, e.g. "Hydro bill due Saturday", "Eating out is at 92% with 14 days left". */
  text: string;
  /** Shown on the right when present (bill amount). */
  amount?: Cents;
  tone: 'neutral' | 'warn';
  /** Category or goal id this flag is about, if one. */
  refId?: ID;
}

export interface WeekSummary {
  /** First day of this week, cut at month start. */
  start: ISODate;
  /** Last day of this week, cut at month end. */
  end: ISODate;
  /** 1-based week of the month (week 1 starts on the 1st). */
  index: number;
  /** Days from today through `end`, counting today. */
  daysLeft: number;
  /** perDay × daysLeft. */
  free: Cents;
  /** Everyday spent from `start` through today. */
  spent: Cents;
  /** free + spent. */
  total: Cents;
}

export interface PaySplit {
  monthlyPay: Cents;
  bills: Cents;
  everyday: Cents;
  /** Goal contributions + borrowed pay-backs. */
  savings: Cents;
  /** monthlyPay − the rest. Negative means over-planned. */
  notPlanned: Cents;
  overPlanned: boolean;
}

export interface MonthSummary {
  today: ISODate;
  month: YearMonth;
  monthEnd: ISODate;
  dayOfMonth: number;
  daysInMonth: number;
  /** Days from today through month end, counting today (Dec 18 → 14). */
  daysLeft: number;

  everydayBudget: Cents;
  everydaySpent: Cents;
  /** max(0, everydayBudget − everydaySpent). */
  safeToSpend: Cents;
  /** max(0, everydaySpent − everydayBudget). */
  overBy: Cents;
  /** floor(safeToSpend / daysLeft), in cents. */
  perDay: Cents;
  /** perDay floored to whole dollars (in cents), for display: "About $36 a day". */
  perDayWhole: Cents;

  bills: BillRow[];
  unpaidBills: BillRow[];
  billsPlanned: Cents;
  billsPaid: Cents;

  /** billsPaid + everydaySpent. */
  spent: Cents;
  /** billsPlanned + everydayBudget. */
  planned: Cents;
  /** Planned bills due so far + everydayBudget × day/daysInMonth. */
  pace: Cents;
  /** spent − pace (positive = over pace). */
  paceDiff: Cents;
  /** paceDiff rounded to the nearest $10 (halves away from zero), for display. */
  paceDiffRounded: Cents;
  /** spent / planned (fraction, may exceed 1). */
  spentPct: number;
  /** pace / planned (fraction). */
  pacePct: number;

  everyday: EverydayRow[];
  /** Up to 3, in order: bills due soon, categories ≥ 85%, goals short. */
  flags: Flag[];
  week: WeekSummary;
  pay: PaySplit;
  /** Next pay date after today, from plan.payDays. */
  nextPayday: ISODate | null;
  /** Txns not yet reviewed (all dates). */
  unreviewed: number;
}

interface MonthTotals {
  everydaySpent: Cents;
  billsPaid: Cents;
  byCategory: Map<ID, Cents>; // money out (positive) per category id, uncategorised under UNCATEGORISED
  paidBills: Set<ID>;
  everydayByDate: Map<ISODate, Cents>;
}

function monthTotals(s: State, month: YearMonth): MonthTotals {
  const r: MonthTotals = {
    everydaySpent: 0,
    billsPaid: 0,
    byCategory: new Map(),
    paidBills: new Set(),
    everydayByDate: new Map(),
  };
  const add = (m: Map<string, Cents>, k: string, v: Cents) => m.set(k, (m.get(k) ?? 0) + v);
  for (const t of Object.values(s.txns)) {
    if (t.deleted || monthOf(t.date) !== month) continue;
    for (const { category, amount } of allocations(s, t)) {
      if (!category) {
        // Unknown money in is not spending; unknown money out counts as everyday.
        if (amount >= 0) continue;
        r.everydaySpent += -amount;
        add(r.byCategory, UNCATEGORISED, -amount);
        add(r.everydayByDate, t.date, -amount);
      } else if (category.group === 'everyday') {
        r.everydaySpent += -amount;
        add(r.byCategory, category.id, -amount);
        add(r.everydayByDate, t.date, -amount);
      } else if (category.group === 'bills') {
        r.billsPaid += -amount;
        add(r.byCategory, category.id, -amount);
        r.paidBills.add(category.id);
      }
      // income, savings and transfer never count as spending
    }
  }
  return r;
}

export function paySplit(s: State): PaySplit {
  const monthlyPay = s.plan.monthlyPay;
  const bills = billsPlannedOf(s);
  const everyday = everydayBudgetOf(s);
  const savings = savingsPlannedOf(s);
  const notPlanned = monthlyPay - bills - everyday - savings;
  return { monthlyPay, bills, everyday, savings, notPlanned, overPlanned: notPlanned < 0 };
}

export function monthSummary(s: State, today: ISODate): MonthSummary {
  s = stateForMonth(s, monthOf(today));
  const month = monthOf(today);
  const dim = daysInMonth(today);
  const day = parts(today).d;
  const daysLeft = dim - day + 1;
  const end = monthEnd(today);
  const tot = monthTotals(s, month);

  // Bills
  const bills: BillRow[] = activeCategories(s, 'bills')
    .map((c) => {
      const dueDate = billDueDate(c, month);
      const isPaid = tot.paidBills.has(c.id);
      const daysUntilDue = diffDays(today, dueDate);
      return {
        category: c,
        planned: cents(c.monthlyBudget),
        paid: tot.byCategory.get(c.id) ?? 0,
        isPaid,
        dueDate,
        daysUntilDue,
        dueSoon: !isPaid && daysUntilDue >= 0 && daysUntilDue <= 3,
        overdue: !isPaid && daysUntilDue < 0,
      };
    })
    .sort((a, b) => (a.dueDate === b.dueDate ? a.category.name.localeCompare(b.category.name) : a.dueDate < b.dueDate ? -1 : 1));
  const billsPlanned = sum(bills.map((b) => b.planned));
  const billsPaid = tot.billsPaid;

  // Everyday
  const everydayBudget = everydayBudgetOf(s);
  const everydaySpent = tot.everydaySpent;
  const safeToSpend = Math.max(0, everydayBudget - everydaySpent);
  const overBy = Math.max(0, everydaySpent - everydayBudget);
  const perDay = Math.floor(safeToSpend / daysLeft);

  const row = (id: ID, name: string, category: Category | null, budget: Cents): EverydayRow => {
    const spent = tot.byCategory.get(id) ?? 0;
    const pct = Math.max(0, budget > 0 ? spent / budget : spent > 0 ? 1 : 0);
    return { id, name, category, spent, budget, left: budget - spent, pct, warn: budget > 0 ? pct > 0.85 : spent > 0 };
  };
  const everyday = activeCategories(s, 'everyday').map((c) => row(c.id, c.name, c, cents(c.monthlyBudget)));
  // Archived everyday categories still show if they have spending this month.
  for (const c of Object.values(s.categories)) {
    if (c.group === 'everyday' && c.archived && !c.mergedInto && tot.byCategory.get(c.id)) {
      everyday.push(row(c.id, c.name, c, 0));
    }
  }
  if (tot.byCategory.get(UNCATEGORISED)) everyday.push(row(UNCATEGORISED, 'Uncategorised', null, 0));

  // Home bar and pace
  const spent = billsPaid + everydaySpent;
  const planned = billsPlanned + everydayBudget;
  const billsDueSoFar = sum(bills.filter((b) => b.dueDate <= today).map((b) => b.planned));
  const pace = billsDueSoFar + Math.round((everydayBudget * day) / dim);
  const paceDiff = spent - pace;

  // Week (cut at month start and month end)
  const wsRaw = weekStartOf(today, s.settings.weekStart ?? 1);
  const weekStart = maxDate(wsRaw, monthStart(today));
  const weekEnd = minDate(addDays(wsRaw, 6), end);
  const week1End = minDate(addDays(weekStartOf(monthStart(today), s.settings.weekStart ?? 1), 6), end);
  const weekIndex = weekStart <= week1End ? 1 : 1 + Math.ceil(diffDays(week1End, weekStart) / 7);
  const weekDaysLeft = diffDays(today, weekEnd) + 1;
  let weekSpent = 0;
  for (const [d, v] of tot.everydayByDate) if (d >= weekStart && d <= today) weekSpent += v;
  const weekFree = perDay * weekDaysLeft;

  const goals = goalsSummary(s, today);
  const locale = s.settings.locale;

  // Flags, in order, max 3
  const flags: Flag[] = [];
  for (const b of bills.filter((x) => x.dueSoon)) {
    const name = /\bbill$/i.test(b.category.name) ? b.category.name : `${b.category.name} bill`;
    const when = b.daysUntilDue === 0 ? 'today' : formatDate(b.dueDate, 'weekday', locale);
    flags.push({ kind: 'bill', text: `${name} due ${when}`, amount: b.planned, tone: 'neutral', refId: b.category.id });
  }
  const hot = everyday
    .filter((r) => r.category && r.budget > 0 && r.pct >= 0.85)
    .sort((a, b) => b.pct - a.pct);
  for (const r of hot) {
    const text =
      r.spent > r.budget
        ? `${r.name} is ${formatDollars(r.spent - r.budget, { locale })} over budget`
        : `${r.name} is at ${r.spent === r.budget ? 100 : Math.min(99, Math.round(r.pct * 100))}% with ${plural(daysLeft, 'day')} left`;
    flags.push({ kind: 'category', text, tone: 'warn', refId: r.id });
  }
  if (goals.shortTotal > 0) {
    const short = goals.goals.filter((g) => g.short > 0);
    const text =
      short.length === 1
        ? `${short[0].goal.name} is ${formatDollars(short[0].short, { locale })} a month short`
        : `${short.length} goals are ${formatDollars(goals.shortTotal, { locale })} a month short`;
    flags.push({ kind: 'goals', text, tone: 'warn', refId: short.length === 1 ? short[0].goal.id : undefined });
  }

  return {
    today,
    month,
    monthEnd: end,
    dayOfMonth: day,
    daysInMonth: dim,
    daysLeft,
    everydayBudget,
    everydaySpent,
    safeToSpend,
    overBy,
    perDay,
    perDayWhole: Math.floor(perDay / 100) * 100,
    bills,
    unpaidBills: bills.filter((b) => !b.isPaid),
    billsPlanned,
    billsPaid,
    spent,
    planned,
    pace,
    paceDiff,
    paceDiffRounded: roundTo(paceDiff, 1000),
    spentPct: planned > 0 ? spent / planned : 0,
    pacePct: planned > 0 ? pace / planned : 0,
    everyday,
    flags: flags.slice(0, 3),
    week: {
      start: weekStart,
      end: weekEnd,
      index: weekIndex,
      daysLeft: weekDaysLeft,
      free: weekFree,
      spent: weekSpent,
      total: weekFree + weekSpent,
    },
    pay: paySplit(s),
    nextPayday: nextPayDate(today, s.plan.payDays),
    unreviewed: unreviewedCount(s),
  };
}

// ------------------------------------------------------------------ goals

export interface GoalRow {
  goal: Goal;
  /** target − saved, never negative. */
  remaining: Cents;
  /** Months from next month through targetMonth inclusive (min 1). */
  monthsLeft: number;
  /** ceil(remaining / monthsLeft). */
  need: Cents;
  /**
   * Money going into the goal each month: goal.monthly + any borrowed pay-back (a pay-back refills
   * the goal, and pay split / receipt already count it as savings). Show this as "$400/mo".
   */
  contribution: Cents;
  /** contribution ≥ need. */
  onTrack: boolean;
  /** max(0, need − contribution). */
  short: Cents;
  /** saved / target (fraction, capped at 1). */
  pct: number;
  /** saved ≥ target. */
  done: boolean;
}

export interface GoalsSummary {
  goals: GoalRow[];
  savedTotal: Cents;
  targetTotal: Cents;
  /** Sum of contributions (goal.monthly + pay-backs): "You save $800". */
  monthlyTotal: Cents;
  /** Sum of short across goals. */
  shortTotal: Cents;
  /** Money moved to savings per month (positive amounts in 'savings' group categories), oldest first, 6 months ending this month. */
  savedByMonth: { month: YearMonth; amount: Cents }[];
}

/** Months from next month through targetMonth inclusive, min 1. */
export function monthsLeftFor(targetMonth: YearMonth, today: ISODate): number {
  return Math.max(1, diffMonths(monthOf(today), targetMonth));
}

export function goalRow(g: Goal, today: ISODate): GoalRow {
  const target = cents(g.target);
  const saved = cents(g.saved);
  const remaining = Math.max(0, target - saved);
  const monthsLeft = monthsLeftFor(g.targetMonth, today);
  const need = Math.ceil(remaining / monthsLeft);
  const contribution = contributionOf(g);
  return {
    goal: g,
    remaining,
    monthsLeft,
    need,
    contribution,
    onTrack: contribution >= need,
    short: Math.max(0, need - contribution),
    pct: target > 0 ? Math.min(1, Math.max(0, saved / target)) : 1,
    done: saved >= target,
  };
}

export function goalsSummary(s: State, today: ISODate): GoalsSummary {
  const goals = activeGoals(s)
    .map((g) => goalRow(g, today))
    .sort((a, b) => (a.goal.targetMonth === b.goal.targetMonth ? a.goal.name.localeCompare(b.goal.name) : a.goal.targetMonth < b.goal.targetMonth ? 1 : -1));
  const thisMonth = monthOf(today);
  const months = Array.from({ length: 6 }, (_, i) => addMonths(thisMonth, i - 5));
  const byMonth = new Map(months.map((m) => [m, 0]));
  for (const t of Object.values(s.txns)) {
    const m = monthOf(t.date);
    if (t.deleted || !byMonth.has(m)) continue;
    for (const a of allocations(s, t)) {
      if (a.category?.group === 'savings' && a.amount > 0) byMonth.set(m, byMonth.get(m)! + a.amount);
    }
  }
  return {
    goals,
    savedTotal: sum(goals.map((g) => g.goal.saved)),
    targetTotal: sum(goals.map((g) => g.goal.target)),
    monthlyTotal: sum(goals.map((g) => g.contribution)),
    shortTotal: sum(goals.map((g) => g.short)),
    savedByMonth: months.map((month) => ({ month, amount: byMonth.get(month)! })),
  };
}

// ------------------------------------------------------------------ accounts

const KIND_ORDER: Record<Account['kind'], number> = { chequing: 0, savings: 1, credit: 2, cash: 3 };

/** Balance = openingBalance + txns on the account dated after balanceDate. Archived accounts are left out. */
export function accountBalances(s: State): { account: Account; balance: Cents }[] {
  const bal = new Map<ID, Cents>();
  for (const a of Object.values(s.accounts)) bal.set(a.id, cents(a.openingBalance));
  for (const t of Object.values(s.txns)) {
    const a = s.accounts[t.accountId];
    if (!a || t.deleted || t.date <= a.balanceDate) continue;
    bal.set(a.id, bal.get(a.id)! + cents(t.amount));
  }
  return Object.values(s.accounts)
    .filter((a) => !a.archived)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name))
    .map((account) => ({ account, balance: bal.get(account.id)! }));
}

/** The main chequing account (first non-archived chequing, else first account). */
export function mainChequing(s: State): { account: Account; balance: Cents } | null {
  const all = accountBalances(s);
  return all.find((a) => a.account.kind === 'chequing') ?? all[0] ?? null;
}
