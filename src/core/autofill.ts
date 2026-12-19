// Fill in setup from bank history, so the person types next to nothing: how often pay arrives and
// how much, everyday budgets, and monthly bills. Pure: takes State and `today`, reads no clock.
// Never overwrites anything the person set: `autofill` only fills pay when there is none and
// budgets that are still $0; everything else is a suggestion the UI may offer.
import { addDays, addMonths, dayInMonth, diffDays, monthEnd, monthOf, monthStart, parts } from './dates';
import { formatMoney } from './format';
import { allocations, monthlyFromPaycheck, resolveCategory, usualPaycheck } from './money';
import { normalizePayee } from './rules';
import type { Cents, ID, ISODate, PaySchedule, Plan, State, Txn, YearMonth } from './types';

// ------------------------------------------------------------------ helpers

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Median of numbers (mean of the middle two for an even count). Empty → 0. */
function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Round a monthly budget up to a tidy number: $5 steps under $100, $10 under $500, $25 under $2,000, then $50. */
export function tidyUp(c: Cents): Cents {
  if (!(c > 0)) return 0;
  const step = c < 10000 ? 500 : c < 50000 ? 1000 : c < 200000 ? 2500 : 5000;
  return Math.ceil(c / step) * step;
}

const live = (t: Txn) => !t.deleted && finite(t.amount) && typeof t.date === 'string';

// ------------------------------------------------------------------ pay

export interface PayDetection {
  schedule: PaySchedule;
  /** Usual take-home per paycheck: the median of the most recent regular deposits. */
  paycheck: Cents;
  /** Take-home per month (paycheck × average paychecks per month). */
  monthlyPay: Cents;
  confidence: 'high' | 'medium';
  evidence: {
    /** Regular paychecks the schedule was read from. */
    deposits: number;
    first: ISODate;
    last: ISODate;
    /** Paydays the schedule expected that had no deposit (a missed or late paycheck). */
    missed: number;
    /** Deposits from the same payer left out (bonuses, small top-ups). */
    skipped: number;
    /** Share of expected paydays that had a deposit, 0-1. */
    fit: number;
  };
}

/** Payees that look like pay even when the deposit isn't in an income category yet. */
const PAY_WORDS = /\b(payroll|pay ?dep|salary|salaire|paie|direct dep|dir dep|wages?|paycheque|paycheck|pay cheque)\b/i;

/** Days a payday may move (weekends, holidays) and still count. */
const TOL = 3;

interface Fit { score: number; fit: number; hits: number; expected: number; schedule: PaySchedule }

/** Score a list of candidate grid dates against the deposit dates. */
function scoreGrid(dates: ISODate[], grid: ISODate[]): { fit: number; hits: number; expected: number; resid: number } {
  const first = addDays(dates[0], -TOL);
  const last = addDays(dates[dates.length - 1], TOL);
  const inRange = grid.filter((g) => g >= first && g <= last);
  const hit = new Set<ISODate>();
  let resid = 0;
  for (const d of dates) {
    let best: ISODate | null = null;
    let bestDist = Infinity;
    for (const g of inRange) {
      const dist = Math.abs(diffDays(g, d));
      if (dist < bestDist) { bestDist = dist; best = g; }
    }
    if (best !== null && bestDist <= TOL && !hit.has(best)) {
      hit.add(best);
      resid += bestDist;
    }
  }
  const hits = hit.size;
  const expected = inRange.length;
  return { fit: hits / Math.max(expected, dates.length, 1), hits, expected, resid: hits ? resid / hits : TOL };
}

function bestRepeating(dates: ISODate[], period: 7 | 14): Fit | null {
  let best: Fit | null = null;
  const first = addDays(dates[0], -period - TOL);
  const last = addDays(dates[dates.length - 1], period + TOL);
  for (const a of dates) {
    const grid: ISODate[] = [];
    const k0 = Math.floor(diffDays(a, first) / period);
    for (let g = addDays(a, k0 * period); g <= last; g = addDays(g, period)) grid.push(g);
    const r = scoreGrid(dates, grid);
    const score = r.fit - 0.02 * r.resid;
    if (!best || score > best.score + 1e-9) {
      // Anchor on the payday nearest the most recent deposit, on the grid that fits best.
      const lastDep = dates[dates.length - 1];
      const anchor = addDays(a, Math.round(diffDays(a, lastDep) / period) * period);
      best = { score, fit: r.fit, hits: r.hits, expected: r.expected, schedule: { kind: period === 7 ? 'weekly' : 'biweekly', anchor } };
    }
  }
  return best;
}

function monthGrid(dates: ISODate[], days: number[]): ISODate[] {
  const out: ISODate[] = [];
  const from = addMonths(monthOf(dates[0]), -1);
  const to = addMonths(monthOf(dates[dates.length - 1]), 1);
  for (let ym = from; ym <= to; ym = addMonths(ym, 1)) for (const d of days) out.push(dayInMonth(ym, d));
  return [...new Set(out)].sort();
}

function bestMonthly(dates: ISODate[], pairs: boolean): Fit | null {
  let best: Fit | null = null;
  const consider = (days: number[]) => {
    const r = scoreGrid(dates, monthGrid(dates, days));
    const score = r.fit - 0.02 * r.resid;
    if (!best || score > best.score + 1e-9) best = { score, fit: r.fit, hits: r.hits, expected: r.expected, schedule: { kind: 'monthlyDays', days } };
  };
  // Later days first, so "last day" (31) wins a tie with the 30th.
  for (let d2 = 31; d2 >= 1; d2--) {
    if (!pairs) consider([d2]);
    else for (let d1 = 1; d1 <= d2 - 10; d1++) consider([d1, d2]);
  }
  return best;
}

/** One deposit per day: the one closest to the usual amount. */
function onePerDay(deps: { date: ISODate; amount: Cents }[], usual: Cents) {
  const byDay = new Map<ISODate, { date: ISODate; amount: Cents }>();
  for (const d of deps) {
    const had = byDay.get(d.date);
    if (!had || Math.abs(d.amount - usual) < Math.abs(had.amount - usual)) byDay.set(d.date, d);
  }
  return [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Money that came in as pay, grouped by who paid it (normalized payee). */
function payDeposits(s: State, from: ISODate, today: ISODate): Map<string, { date: ISODate; amount: Cents }[]> {
  const groups = new Map<string, { date: ISODate; amount: Cents }[]>();
  for (const t of Object.values(s.txns)) {
    if (!live(t) || t.amount <= 0 || t.date < from || t.date > today) continue;
    const acct = s.accounts[t.accountId];
    if (acct?.kind === 'credit') continue; // card refunds are never pay
    let amount = 0;
    let looksLikePay = false;
    for (const a of allocations(s, t)) {
      if (a.category?.group === 'income') { amount += a.amount; looksLikePay = true; }
    }
    if (!looksLikePay) {
      const c = resolveCategory(s, t.categoryId);
      if ((!c || c.group === 'everyday' || c.group === 'bills') && PAY_WORDS.test(t.payee ?? '')) { amount = t.amount; looksLikePay = true; }
    }
    if (!looksLikePay || !(amount > 0)) continue;
    const key = normalizePayee(t.payee ?? '') || 'pay';
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push({ date: t.date, amount });
  }
  return groups;
}

function detectIn(s: State, today: ISODate, days: number): PayDetection | null {
  const groups = payDeposits(s, addDays(today, -days), today);
  let newest = '';
  for (const t of Object.values(s.txns)) if (live(t) && t.date <= today && t.date > newest) newest = t.date;
  let result: PayDetection | null = null;
  let resultScore = -Infinity;
  for (const deps of groups.values()) {
    if (deps.length < 3) continue;
    const usual = median(deps.map((d) => d.amount));
    // Regular paychecks are near the usual amount; bonuses and small top-ups are left out.
    const regular = onePerDay(deps.filter((d) => d.amount >= usual * 0.6 && d.amount <= usual * 1.6), usual);
    if (regular.length < 3) continue;
    const dates = regular.map((d) => d.date);
    const fits = [bestRepeating(dates, 7), bestRepeating(dates, 14), bestMonthly(dates, false), bestMonthly(dates, true)].filter(
      (f): f is Fit => !!f,
    );
    const best = fits.sort((a, b) => b.score - a.score)[0];
    if (!best || best.fit < 0.7 || best.hits < 3) continue;
    const sc = best.schedule;
    // Still paying: the last paycheck is within about one and a half pay periods of the newest
    // transaction (an old job's deposits never win over the current one).
    const period = sc.kind === 'monthlyDays' ? 31 / sc.days.length : sc.kind === 'weekly' ? 7 : 14;
    if (diffDays(dates[dates.length - 1], newest) > period * 1.5 + TOL) continue;
    const paycheck = Math.round(median(regular.slice(-6).map((d) => d.amount)));
    const monthlyPay = sc.kind === 'monthlyDays' ? paycheck * sc.days.length : monthlyFromPaycheck(paycheck, sc);
    const confidence = best.fit >= 0.9 && best.hits >= 4 ? 'high' : 'medium';
    // A clear schedule first, then the payer that brings in the most per month.
    const rank = (confidence === 'high' ? 1e12 : 0) + monthlyPay;
    if (rank <= resultScore) continue;
    resultScore = rank;
    result = {
      schedule: sc,
      paycheck,
      monthlyPay,
      confidence,
      evidence: {
        deposits: regular.length,
        first: dates[0],
        last: dates[dates.length - 1],
        missed: Math.max(0, best.expected - best.hits),
        skipped: deps.length - regular.length,
        fit: Math.round(best.fit * 100) / 100,
      },
    };
  }
  return result;
}

/**
 * How often pay arrives and how much, read from deposits in income categories (or with payroll
 * words in the payee) on bank accounts over the last ~6 months. Null without at least three
 * regular paychecks on a clear schedule. Tolerates paydays moved by up to 3 days, a missed
 * paycheck, bonuses and small side deposits. Pay that stopped (an old job) is ignored. If the older history doesn't fit (a new job), the
 * last ~3 months are tried on their own.
 */
export function detectPay(s: State, today: ISODate): PayDetection | null {
  return detectIn(s, today, 200) ?? detectIn(s, today, 100);
}

/** The plan fields a detection describes (as Settings → Pay would save them). */
export function planFromDetection(d: PayDetection): Plan {
  const sc = d.schedule;
  if (sc.kind === 'monthlyDays') {
    return { monthlyPay: d.monthlyPay, payDays: [...sc.days], schedule: sc, ...(sc.days.length === 1 ? { paycheck: d.paycheck } : {}) };
  }
  return { monthlyPay: d.monthlyPay, payDays: [15, 31], schedule: sc, paycheck: d.paycheck };
}

/** "every 2 weeks", "every week", "on the 15th of each month", "twice a month". */
export function scheduleWords(sc: PaySchedule): string {
  switch (sc.kind) {
    case 'weekly':
      return 'every week';
    case 'biweekly':
      return 'every 2 weeks';
    case 'everyNDays':
      return `every ${sc.every} days`;
    case 'monthlyDays': {
      if (sc.days.length > 1) return sc.days.length === 2 ? 'twice a month' : `${sc.days.length} times a month`;
      const d = sc.days[0];
      if (d >= 31) return 'on the last day of each month';
      const suf = d % 100 >= 11 && d % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][d % 10] ?? 'th');
      return `on the ${d}${suf} of each month`;
    }
  }
}

/** "$779.91 every 2 weeks". */
export function payWords(d: PayDetection, currency = 'CAD', locale = 'en-CA'): string {
  return `${formatMoney(d.paycheck, { currency, locale })} ${scheduleWords(d.schedule)}`;
}

/** True when the plan already says what the bank history shows (same paydays, paycheck within $1). */
export function payMatchesPlan(d: PayDetection, plan: Plan): boolean {
  const sc = plan.schedule;
  const want = d.schedule;
  let same = false;
  if (want.kind === 'monthlyDays') {
    const days = sc?.kind === 'monthlyDays' ? sc.days : !sc ? plan.payDays : null;
    same = !!days && [...new Set(days)].sort((a, b) => a - b).join() === [...want.days].sort((a, b) => a - b).join();
  } else if (sc && sc.kind === want.kind) {
    const p = want.kind === 'weekly' ? 7 : 14;
    same = ((diffDays(sc.anchor, want.anchor) % p) + p) % p === 0;
  }
  return same && Math.abs(usualPaycheck(plan) - d.paycheck) <= 100;
}

// ------------------------------------------------------------------ budgets

export interface BudgetSuggestion {
  categoryId: ID;
  name: string;
  group: 'everyday' | 'bills';
  /** Suggested monthly amount. */
  amount: Cents;
  /** Bills: suggested due day (1-31). */
  dueDay?: number;
  /** What the category has now. */
  current: Cents;
  /** Months of history behind the suggestion. */
  months: number;
}

export interface NewBillSuggestion {
  name: string;
  amount: Cents;
  dueDay: number;
  months: number;
}

export interface BudgetSuggestions {
  categories: BudgetSuggestion[];
  /** Charges that repeat monthly but aren't in a bill category (suggestions only, never created). */
  newBills: NewBillSuggestion[];
}

/** Months fully inside the history (it starts and ends within 3 days of the month's edges). */
function coveredMonths(s: State, months: YearMonth[]): YearMonth[] {
  let first = '';
  let last = '';
  for (const t of Object.values(s.txns)) {
    if (!live(t)) continue;
    if (!first || t.date < first) first = t.date;
    if (!last || t.date > last) last = t.date;
  }
  if (!first) return [];
  return months.filter((m) => first <= addDays(monthStart(m), TOL) && last >= addDays(monthEnd(m), -TOL));
}

/**
 * Monthly amounts from history. Everyday categories: the median of the last 3 full months'
 * spending (one-off purchases left out), rounded up tidily, when at least 2 of those months are
 * in the history and the category was used in 2. Bills: the median monthly charge and its usual
 * day, when charged in at least 2 of the last 3 full months. Also lists charges from the same
 * payee once a month for 3+ months that aren't in a bill category yet.
 */
export function suggestBudgets(s: State, today: ISODate): BudgetSuggestions {
  const thisMonth = monthOf(today);
  const last3 = [addMonths(thisMonth, -3), addMonths(thisMonth, -2), addMonths(thisMonth, -1)];
  const covered = coveredMonths(s, last3);

  // categoryId → month → spending (positive = spent) and charge dates.
  const spend = new Map<ID, Map<YearMonth, Cents>>();
  const dates = new Map<ID, Map<YearMonth, ISODate>>();
  const from = monthStart(last3[0]);
  const to = monthEnd(last3[2]);
  for (const t of Object.values(s.txns)) {
    if (!live(t) || t.oneOff || t.date < from || t.date > to) continue;
    const m = monthOf(t.date);
    for (const a of allocations(s, t)) {
      const c = a.category;
      if (!c || (c.group !== 'everyday' && c.group !== 'bills')) continue;
      let per = spend.get(c.id);
      if (!per) spend.set(c.id, (per = new Map()));
      per.set(m, (per.get(m) ?? 0) - a.amount);
      if (a.amount < 0) {
        let ds = dates.get(c.id);
        if (!ds) dates.set(c.id, (ds = new Map()));
        const had = ds.get(m);
        if (!had || t.date < had) ds.set(m, t.date);
      }
    }
  }

  const categories: BudgetSuggestion[] = [];
  for (const c of Object.values(s.categories)) {
    if (c.archived || c.mergedInto) continue;
    const per = spend.get(c.id);
    if (!per) continue;
    const current = finite(c.monthlyBudget) ? c.monthlyBudget : 0;
    if (c.group === 'everyday') {
      if (covered.length < 2) continue;
      const totals = covered.map((m) => per.get(m) ?? 0);
      if (totals.filter((v) => v > 0).length < 2) continue;
      const amount = tidyUp(Math.round(median(totals)));
      if (amount > 0) categories.push({ categoryId: c.id, name: c.name, group: 'everyday', amount, current, months: covered.length });
    } else if (c.group === 'bills') {
      const months = last3.filter((m) => (per.get(m) ?? 0) > 0);
      if (months.length < 2) continue;
      const amount = Math.round(median(months.map((m) => per.get(m)!)));
      const ds = dates.get(c.id);
      const days = months.map((m) => ds?.get(m)).filter((d): d is ISODate => !!d).map((d) => parts(d).d);
      const dueDay = days.length ? Math.round(median(days)) : undefined;
      if (amount > 0) categories.push({ categoryId: c.id, name: c.name, group: 'bills', amount, ...(dueDay ? { dueDay } : {}), current, months: months.length });
    }
  }
  categories.sort((a, b) => a.name.localeCompare(b.name));
  return { categories, newBills: newBillsFrom(s, today) };
}

function newBillsFrom(s: State, today: ISODate): NewBillSuggestion[] {
  const thisMonth = monthOf(today);
  const from = monthStart(addMonths(thisMonth, -4));
  const byPayee = new Map<string, { date: ISODate; amount: Cents; payee: string }[]>();
  for (const t of Object.values(s.txns)) {
    if (!live(t) || t.oneOff || t.amount >= 0 || t.splits?.length || t.date < from || t.date > today) continue;
    const c = resolveCategory(s, t.categoryId);
    if (c && c.group !== 'everyday') continue; // bills are handled above; money moves and pay never are bills
    const key = normalizePayee(t.payee ?? '');
    if (!key) continue;
    let g = byPayee.get(key);
    if (!g) byPayee.set(key, (g = []));
    g.push({ date: t.date, amount: -t.amount, payee: String(t.payee ?? '').trim() });
  }
  const out: NewBillSuggestion[] = [];
  for (const list of byPayee.values()) {
    const months = new Set(list.map((x) => monthOf(x.date)));
    if (months.size !== list.length || months.size < 3) continue; // once a month, at least 3 months
    if (!months.has(thisMonth) && !months.has(addMonths(thisMonth, -1))) continue; // still going
    const amounts = list.map((x) => x.amount);
    const mid = median(amounts);
    if (amounts.some((a) => Math.abs(a - mid) > mid * 0.15)) continue;
    const days = list.map((x) => parts(x.date).d);
    if (Math.max(...days) - Math.min(...days) > 6) continue;
    list.sort((a, b) => (a.date < b.date ? 1 : -1));
    out.push({ name: list[0].payee.slice(0, 40), amount: Math.round(mid), dueDay: Math.round(median(days)), months: months.size });
  }
  return out.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ fill in

export interface AutofillResult {
  /** Plan fields to write, only when the plan has no pay yet. */
  plan: Record<string, unknown> | null;
  pay: PayDetection | null;
  /** Category fields to write: budgets that are still $0 (and a missing bill due day). */
  categories: { id: ID; patch: Record<string, unknown> }[];
  /** One quiet line for the person, or '' when nothing was filled in. */
  line: string;
}

/**
 * What can be filled in from the history without touching anything the person set: pay when
 * monthlyPay is still 0, and category budgets that are still $0.
 */
export function autofill(s: State, today: ISODate): AutofillResult {
  const pay = detectPay(s, today);
  let plan: Record<string, unknown> | null = null;
  if (pay && !(finite(s.plan.monthlyPay) && s.plan.monthlyPay > 0)) {
    const p = planFromDetection(pay);
    plan = { monthlyPay: p.monthlyPay, schedule: p.schedule, paycheck: p.paycheck ?? null };
    if (pay.schedule.kind === 'monthlyDays') plan.payDays = pay.schedule.days;
  }
  const categories: AutofillResult['categories'] = [];
  for (const sg of suggestBudgets(s, today).categories) {
    const c = s.categories[sg.categoryId];
    if (!c || (finite(c.monthlyBudget) && c.monthlyBudget !== 0)) continue;
    const patch: Record<string, unknown> = { monthlyBudget: sg.amount };
    if (sg.group === 'bills' && sg.dueDay && c.dueDay === undefined) patch.dueDay = sg.dueDay;
    categories.push({ id: c.id, patch });
  }
  const bits: string[] = [];
  if (plan && pay) bits.push(payWords(pay, s.settings.currency || 'CAD', s.settings.locale || 'en-CA'));
  if (categories.length) bits.push(`budgets for ${categories.length} ${categories.length === 1 ? 'category' : 'categories'}`);
  const line = bits.length ? `Filled in from your bank file: ${bits.join(', and ')}.` : '';
  return { plan, pay, categories, line };
}
