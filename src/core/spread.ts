// Temporary bills: a purchase spread over N months, or any category with a start/end month.
// Kept separate from money.ts so budget math only needs to ask "does this count this month?".
import { addMonths } from './dates';
import { randomId } from './ids';
import type { Category, Cents, ID, State, YearMonth } from './types';
import type { Store } from './store';

const YM = /^\d{4}-(0[1-9]|1[0-2])$/;

/** True if the category counts in month `ym` ('YYYY-MM'; an ISO date works too). */
export function activeInMonth(c: Pick<Category, 'startMonth' | 'endMonth'>, ym: YearMonth): boolean {
  const m = ym.slice(0, 7);
  return (!c.startMonth || m >= c.startMonth) && (!c.endMonth || m <= c.endMonth);
}

/**
 * The State as month `ym` sees it: categories outside their start/end months are marked
 * archived, so they drop out of planned totals and lists while their past transactions still
 * resolve to them (archived categories keep their history). Returns `s` itself when nothing
 * changes, so callers can use it freely in derived values.
 */
export function stateForMonth(s: State, ym: YearMonth): State {
  let categories: State['categories'] | null = null;
  for (const c of Object.values(s.categories)) {
    if (c.archived || activeInMonth(c, ym)) continue;
    categories ??= { ...s.categories };
    categories[c.id] = { ...c, archived: true };
  }
  return categories ? { ...s, categories } : s;
}

export interface SpreadInput {
  /** What it's for, e.g. "New phone". "(3 payments)" is added. */
  name: string;
  /** Whole amount in cents (> 0). */
  total: Cents;
  /** Number of monthly payments, 1–60. */
  months: number;
  /** First month that carries a payment ('YYYY-MM'). */
  startMonth: YearMonth;
  /** Per-month amount; default ceil(total / months) cents. Must cover the total. */
  monthly?: Cents;
  /** Day of the month the payment is due (1–31); default 1. */
  dueDay?: number;
}

export interface SpreadPlan {
  category: Category;
  /** Month of the last payment (= category.endMonth). */
  endMonth: YearMonth;
}

/** Pure: the bill category a spread creates. Throws RangeError on bad input. */
export function planSpread(input: SpreadInput, id: ID = randomId()): SpreadPlan {
  const { total, months, startMonth } = input;
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('The amount to spread must be more than $0.');
  if (!Number.isInteger(months) || months < 1 || months > 60) throw new RangeError('Spread it over 1 to 60 months.');
  if (typeof startMonth !== 'string' || !YM.test(startMonth)) throw new RangeError('Pick the first month of the spread.');
  const monthly = input.monthly ?? Math.ceil(total / months);
  if (!Number.isSafeInteger(monthly) || monthly <= 0 || monthly * months < total) {
    throw new RangeError('The monthly amount must cover the whole purchase.');
  }
  const dueDay = Math.min(31, Math.max(1, Math.trunc(input.dueDay ?? 1) || 1));
  const endMonth = addMonths(startMonth, months - 1);
  const base = input.name.trim() || 'Purchase';
  const category: Category = {
    id,
    name: months === 1 ? base : `${base} (${months} payments)`,
    group: 'bills',
    monthlyBudget: monthly,
    dueDay,
    startMonth,
    endMonth,
  };
  return { category, endMonth };
}

/**
 * Add a temporary monthly bill that pays off `total` over `months` months starting
 * `startMonth`, and stops counting after its last month. Returns the plan plus `undo`.
 */
export async function createSpread(store: Store, input: SpreadInput): Promise<SpreadPlan & { undo: () => Promise<void> }> {
  const plan = planSpread(input);
  const { id, ...row } = plan.category;
  await store.put('categories', { id, ...row });
  return { ...plan, undo: () => store.remove('categories', id) };
}
