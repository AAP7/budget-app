// "Can I afford it?" — a verdict, options, and the lowest chequing balance ahead.
import { addDays, addMonths, dayInMonth, daysInMonth, diffMonths, monthOf, nextPayDate, parts } from './dates';
import { formatDate, formatDollars, plural } from './format';
import { stateForMonth } from './spread';
import {
  activeCategories,
  activeGoals,
  billDueDate,
  everydayBudgetOf,
  goalRow,
  mainChequing,
  monthSummary,
} from './money';
import type { Cents, Goal, ID, ISODate, State, YearMonth } from './types';

export type AffordVerdict = 'easy' | 'tight' | 'no';
export type AffordAction = 'buy' | 'remind' | 'goal' | 'from-goal' | 'spread';

export interface AffordOption {
  title: string;
  /** Short label on the right: "Best", "$17 a day", "From savings". */
  tag: string;
  body: string;
  /** The recommended option (exactly one per result). */
  best: boolean;
  action: AffordAction;
  /** from-goal: the goal to take money from. */
  goalId?: ID;
  /** remind: the date to remind on (next payday). */
  date?: ISODate;
  /** goal / spread / from-goal pay-back: amount per month. */
  monthly?: Cents;
  /** goal: the month the new goal should be reached. */
  targetMonth?: YearMonth;
}

export interface LowestBalance {
  /** Lowest projected chequing balance (after the purchase). */
  balance: Cents;
  /** Day it happens. */
  date: ISODate;
  belowZero: boolean;
  /** Last day projected (the day before the payday after next). */
  until: ISODate;
  /** False when there is no account, so the projection started from $0. */
  hasAccount: boolean;
}

export interface AffordResult {
  amount: Cents;
  verdict: AffordVerdict;
  title: string;
  body: string;
  options: AffordOption[];
  cta: { label: string; action: AffordAction };
  lowest: LowestBalance;
  safeBefore: Cents;
  /** max(0, safeToSpend − amount). */
  safeAfter: Cents;
  /** floor(safeAfter / daysLeft). */
  perDayAfter: Cents;
}

const ceilDollars = (c: Cents) => Math.ceil(c / 100) * 100;

/**
 * Day-by-day chequing projection from today to the day before the payday after next.
 * Start balance − purchase (today); + paychecks on pay days after today; − unpaid bills this month
 * on their due days (already overdue ones today); − every bill in later months on its due day;
 * − everyday spending at everydayBudget / daysInMonth per day.
 */
export function projectLowest(s: State, today: ISODate, amount: Cents): LowestBalance {
  const acct = mainChequing(s);
  const payDays = s.plan.payDays ?? [];
  const next = nextPayDate(today, payDays);
  const after = next ? nextPayDate(next, payDays) : null;
  const until = after ? addDays(after, -1) : addDays(today, 30);

  // One paycheck per entry in payDays; two entries that clamp to the same date (30 and 31 in
  // February) both pay on that date.
  const uniqueDays = [...new Set(payDays)];
  const perPay = uniqueDays.length ? Math.round((Number.isFinite(s.plan.monthlyPay) ? s.plan.monthlyPay : 0) / uniqueDays.length) : 0;
  const paysOn = (d: ISODate) => uniqueDays.filter((p) => dayInMonth(monthOf(d), p) === d).length;
  const thisMonth = monthOf(today);
  const sum = monthSummary(s, today);
  const unpaidByDate = new Map<ISODate, Cents>();
  for (const b of sum.unpaidBills) {
    const d = b.dueDate < today ? today : b.dueDate;
    unpaidByDate.set(d, (unpaidByDate.get(d) ?? 0) + b.planned);
  }
  const bills = activeCategories(s, 'bills');
  const everyday = everydayBudgetOf(s);

  let bal = (acct?.balance ?? 0) - amount;
  let low = { balance: Infinity, date: today };
  for (let d = today; d <= until; d = addDays(d, 1)) {
    const ym = monthOf(d);
    if (d > today) bal += perPay * paysOn(d);
    if (ym === thisMonth) bal -= unpaidByDate.get(d) ?? 0;
    else for (const b of bills) if (billDueDate(b, ym) === d) bal -= b.monthlyBudget;
    // Cumulative rounding so a month's daily amounts add up to the budget exactly.
    const k = parts(d).d;
    const dim = daysInMonth(d);
    bal -= Math.round((everyday * k) / dim) - Math.round((everyday * (k - 1)) / dim);
    if (bal < low.balance) low = { balance: bal, date: d };
  }
  return { balance: low.balance, date: low.date, belowZero: low.balance < 0, until, hasAccount: !!acct };
}

/** A goal that is named like an emergency fund / safety cushion. */
export const isEmergencyGoal = (g: Goal) => /emergenc|rainy|cushion|safety/i.test(g.name);

/** Goal most likely to be the emergency fund: name match, else the largest saved. */
function emergencyGoal(goals: Goal[]): Goal | null {
  const named = goals.filter(isEmergencyGoal);
  const pool = named.length ? named : goals;
  return pool.slice().sort((a, b) => b.saved - a.saved)[0] ?? null;
}

export function affordCheck(s: State, today: ISODate, amount: Cents): AffordResult {
  s = stateForMonth(s, monthOf(today));
  amount = Number.isFinite(amount) ? Math.max(0, Math.round(amount)) : 0;
  const locale = s.settings.locale;
  const $ = (c: Cents) => formatDollars(c, { locale, currency: s.settings.currency });
  /** Per-day amounts are floored to whole dollars for display (never promise more than there is). */
  const perDay$ = (c: Cents) => $(Math.floor(c / 100) * 100);
  const m = monthSummary(s, today);
  const safe = m.safeToSpend;
  const safeAfter = Math.max(0, safe - amount);
  const perDayAfter = Math.floor(safeAfter / m.daysLeft);
  const endText = formatDate(m.monthEnd, 'short', locale);
  const monthName = formatDate(m.month, 'month', locale);
  const nextMonthName = formatDate(addMonths(m.month, 1), 'month', locale);
  const lowest = projectLowest(s, today, amount);
  const goals = activeGoals(s);
  const base = { amount, lowest, safeBefore: safe, safeAfter, perDayAfter };

  // ---- easy
  if (amount <= safe * 0.25) {
    return {
      ...base,
      verdict: 'easy',
      title: 'Yes, easily',
      body: `Safe to spend goes from ${$(safe)} to ${$(safeAfter)}. That's still about ${perDay$(perDayAfter)} a day until ${endText}.`,
      options: [
        {
          title: 'Buy it',
          tag: 'Okay',
          body: `You'd still have ${$(safeAfter)} for everyday spending this month.`,
          best: true,
          action: 'buy',
        },
      ],
      cta: { label: 'Add it as spent', action: 'buy' },
    };
  }

  // ---- tight
  if (amount <= safe) {
    const options: AffordOption[] = [];
    const payday = m.nextPayday;
    if (payday) {
      const freshMonth = monthOf(payday) !== m.month || payday === m.monthEnd;
      options.push({
        title: `Wait for the ${formatDate(payday, 'short', locale)} paycheck`,
        tag: 'Best',
        body: freshMonth
          ? `${nextMonthName} starts with ${$(m.everydayBudget)} for everyday spending, so it fits more easily then.`
          : `Your next paycheck lands on ${formatDate(payday, 'short', locale)}. Buying after it keeps the rest of ${monthName} easier.`,
        best: true,
        action: 'remind',
        date: payday,
      });
    }
    options.push({
      title: 'Buy it now',
      tag: `${perDay$(perDayAfter)} a day`,
      body: `Doable, but everyday spending would need to stay light until the ${parts(m.monthEnd).d}${ordinal(parts(m.monthEnd).d)}.`,
      best: !payday,
      action: 'buy',
    });
    // Use a goal: one that can cover the whole amount, most saved first. A want should come out
    // of the emergency fund only as a last resort, so emergency-type goals go after all others.
    const source = goals
      .filter((g) => g.saved >= amount)
      .sort((a, b) => Number(isEmergencyGoal(a)) - Number(isEmergencyGoal(b)) || b.saved - a.saved)[0];
    if (source) {
      const after = goalRow({ ...source, saved: source.saved - amount }, today);
      // Extra needed on top of what already goes in (monthly + any pay-back).
      const extra = after.short;
      const monthsAway = diffMonths(m.month, source.targetMonth);
      const when = formatDate(source.targetMonth, monthsAway >= 1 && monthsAway <= 11 ? 'month' : 'monthYear', locale);
      options.push({
        title: `Take it from ${source.name}`,
        tag: 'From savings',
        body:
          `${source.name} drops to ${$(source.saved - amount)}. ` +
          (extra > 0 ? `Add ${$(ceilDollars(extra))} a month to stay on track for ${when}.` : `It stays on track for ${when}.`),
        best: false,
        action: 'from-goal',
        goalId: source.id,
        monthly: ceilDollars(extra),
      });
    }
    return {
      ...base,
      verdict: 'tight',
      title: `Yes, but ${monthName} gets tight`,
      body: `Safe to spend would drop from ${$(safe)} to ${$(safeAfter)}, about ${perDay$(perDayAfter)} a day for the last ${plural(m.daysLeft, 'day')}.`,
      options,
      cta: payday
        ? { label: `Remind me on ${formatDate(payday, 'short', locale)}`, action: 'remind' }
        : { label: 'Add it as spent', action: 'buy' },
    };
  }

  // ---- no
  const monthly = ceilDollars(amount / 3);
  const targetMonth = addMonths(m.month, 3);
  const options: AffordOption[] = [
    {
      title: 'Save up for it',
      tag: 'Best',
      body: `New goal: ${$(amount)} by ${formatDate(targetMonth, 'month', locale)} at ${$(monthly)} a month. Safe to spend stays as it is.`,
      best: true,
      action: 'goal',
      monthly,
      targetMonth,
    },
    {
      title: 'Spread it over 3 months',
      tag: `${$(monthly)} a month`,
      body: `Each month from ${nextMonthName} has ${$(monthly)} less safe to spend.`,
      best: false,
      action: 'spread',
      monthly,
    },
  ];
  const ef = emergencyGoal(goals);
  if (ef && ef.saved >= amount) {
    const payback = ceilDollars(amount / 6);
    const months = Math.ceil(amount / payback);
    // Pay-back starts after any current pay-back finishes.
    const busy = ef.borrowed && ef.borrowed.monthly > 0 ? Math.ceil(ef.borrowed.amount / ef.borrowed.monthly) : 0;
    const start = addMonths(m.month, 1 + busy);
    const doneMonth = addMonths(start, months - 1);
    const after = busy
      ? ` once the current pay-back ends in ${formatDate(addMonths(start, -1), 'month', locale)}`
      : ` starting ${formatDate(start, 'month', locale)}`;
    options.push({
      title: `Borrow from ${ef.name}`,
      tag: 'Pay back',
      body: `Pay it back at ${$(payback)} a month${after}, done by ${formatDate(doneMonth, 'month', locale)}.`,
      best: false,
      action: 'from-goal',
      goalId: ef.id,
      monthly: payback,
    });
  }
  return {
    ...base,
    verdict: 'no',
    title: 'Not from this month',
    body: `That's ${$(amount - safe)} more than is safe to spend before ${endText}. Here are ways to make it work.`,
    options,
    cta: { label: `Start a ${$(amount)} goal`, action: 'goal' },
  };
}

function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
}

