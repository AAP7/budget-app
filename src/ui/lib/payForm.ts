// The pay-schedule form (Onboarding pay step and Settings → Pay), kept free of Svelte so it can
// be tested: plan → form answers → plan.
import { addDays, diffDays, isISODate, nextPayDate, payScheduleOf, paychecksPerMonth, weekday, MAX_EVERY_DAYS, MIN_EVERY_DAYS } from '../../core/dates';
import { monthlyFromPaycheck, usualPaycheck } from '../../core/money';
import type { Cents, ISODate, PaySchedule, Plan } from '../../core/types';

export type PayChoice = 'weekly' | 'biweekly' | 'twice' | 'monthly' | 'custom';
export type CustomMode = 'every' | 'dates';

export const PAY_CHOICES: { id: PayChoice; label: string }[] = [
  { id: 'weekly', label: 'Weekly' },
  { id: 'biweekly', label: 'Every 2 weeks' },
  { id: 'twice', label: 'Twice a month' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'custom', label: 'Custom' },
];

/** Day 31 means the last day of the month (clamped in shorter months). */
export const LAST_DAY = 31;

export interface PayForm {
  choice: PayChoice;
  customMode: CustomMode;
  /** Weekly / every 2 weeks / every N days: a real payday, normally the next one. */
  nextPayday: ISODate;
  everyDays: number;
  /** Twice a month: two days of the month. */
  twice: [number, number];
  /** Monthly: one day of the month. */
  monthlyDay: number;
  /** Custom "on these dates". */
  customDays: number[];
  /** Take-home per paycheck (every choice except custom dates). */
  paycheck: Cents;
  /** Take-home per month (custom dates). */
  monthlyPay: Cents;
  /** What the plan held when the form opened, so an untouched form never shifts a cent. */
  orig: { monthlyPay: Cents; paycheck: Cents; perMonth: number };
}

/** True when the form asks for one paycheck rather than pay per month. */
export const asksPaycheck = (f: Pick<PayForm, 'choice' | 'customMode'>) => !(f.choice === 'custom' && f.customMode === 'dates');

/** The next Friday after `today` (the most common payday), as a starting guess the person confirms. */
export function nextFriday(today: ISODate): ISODate {
  return addDays(today, ((5 - weekday(today) + 7) % 7) || 7);
}

const uniqSorted = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);

/** Form answers for a plan. Plans without a schedule read their payDays as Monthly / Twice a month. */
export function formFromPlan(plan: Plan, today: ISODate): PayForm {
  const sc = payScheduleOf(plan);
  const perMonth = paychecksPerMonth(sc);
  const derived = usualPaycheck(plan);
  // The typed paycheck when it still matches monthlyPay (another device may have changed it).
  const typed = Number.isFinite(plan.paycheck) && Math.round((plan.paycheck as number) * perMonth) === plan.monthlyPay ? (plan.paycheck as number) : null;
  const paycheck = typed ?? derived;
  const f: PayForm = {
    choice: 'twice',
    customMode: 'every',
    nextPayday: nextFriday(today),
    everyDays: 10,
    twice: [15, LAST_DAY],
    monthlyDay: LAST_DAY,
    customDays: [1, 15],
    paycheck,
    monthlyPay: Number.isFinite(plan.monthlyPay) ? plan.monthlyPay : 0,
    orig: { monthlyPay: Number.isFinite(plan.monthlyPay) ? plan.monthlyPay : 0, paycheck, perMonth },
  };
  if (sc.kind === 'monthlyDays') {
    const days = uniqSorted(sc.days);
    if (days.length === 1) {
      f.choice = 'monthly';
      f.monthlyDay = days[0];
    } else if (days.length === 2) {
      f.choice = 'twice';
      f.twice = [days[0], days[1]];
    } else if (days.length > 2) {
      f.choice = 'custom';
      f.customMode = 'dates';
      f.customDays = days;
    }
    return f;
  }
  // Repeating: show the next payday so the person sees a date they recognise.
  f.nextPayday = nextPayDate(addDays(today, -1), sc) ?? f.nextPayday;
  if (sc.kind === 'weekly') f.choice = 'weekly';
  else if (sc.kind === 'biweekly') f.choice = 'biweekly';
  else {
    f.choice = 'custom';
    f.customMode = 'every';
    f.everyDays = sc.every;
  }
  return f;
}

/** The schedule the answers describe, or an error to show (in plain words). */
export function scheduleFromForm(f: PayForm, today: ISODate): { schedule: PaySchedule } | { error: string } {
  const anchorOk = () => {
    if (!isISODate(f.nextPayday)) return 'Pick the date of your next payday.';
    if (Math.abs(diffDays(today, f.nextPayday)) > 366) return 'Pick a payday within a year of today.';
    return '';
  };
  switch (f.choice) {
    case 'weekly':
    case 'biweekly': {
      const e = anchorOk();
      return e ? { error: e } : { schedule: { kind: f.choice, anchor: f.nextPayday } };
    }
    case 'twice': {
      const days = uniqSorted(f.twice.map(Number));
      if (days.length !== 2 || !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 31)) return { error: 'Pick two different paydays.' };
      return { schedule: { kind: 'monthlyDays', days } };
    }
    case 'monthly': {
      const d = Number(f.monthlyDay);
      if (!Number.isInteger(d) || d < 1 || d > 31) return { error: 'Pick the day of the month you are paid.' };
      return { schedule: { kind: 'monthlyDays', days: [d] } };
    }
    case 'custom': {
      if (f.customMode === 'dates') {
        const days = uniqSorted(f.customDays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 31));
        return days.length ? { schedule: { kind: 'monthlyDays', days } } : { error: 'Pick at least one day of the month.' };
      }
      const n = Number(f.everyDays);
      if (!Number.isInteger(n) || n < MIN_EVERY_DAYS || n > MAX_EVERY_DAYS)
        return { error: `Enter how many days apart, from ${MIN_EVERY_DAYS} to ${MAX_EVERY_DAYS}.` };
      const e = anchorOk();
      return e ? { error: e } : { schedule: { kind: 'everyNDays', every: n, anchor: f.nextPayday } };
    }
  }
}

/** Monthly pay the answers come to (0 when the schedule isn't valid yet). */
export function monthlyFromForm(f: PayForm, schedule: PaySchedule | null): Cents {
  if (!asksPaycheck(f)) return Number.isFinite(f.monthlyPay) ? Math.max(0, f.monthlyPay) : 0;
  if (!schedule || !Number.isFinite(f.paycheck)) return 0;
  const perMonth = paychecksPerMonth(schedule);
  // Untouched: keep monthlyPay exactly as it was (the shown paycheck may be rounded from it).
  if (f.paycheck === f.orig.paycheck && perMonth === f.orig.perMonth) return f.orig.monthlyPay;
  return monthlyFromPaycheck(Math.max(0, f.paycheck), schedule);
}

/**
 * The plan fields to write (as one patch; null clears a field), or an error. Days-of-the-month
 * schedules also write payDays so older versions of the app on other devices agree.
 */
export function planPatchFromForm(f: PayForm, today: ISODate): { patch: Record<string, unknown>; monthlyPay: Cents } | { error: string } {
  const r = scheduleFromForm(f, today);
  if ('error' in r) return r;
  const monthlyPay = monthlyFromForm(f, r.schedule);
  if (!(monthlyPay > 0)) return { error: asksPaycheck(f) ? 'Enter how much each paycheck is.' : 'Enter your take-home pay per month.' };
  const patch: Record<string, unknown> = {
    monthlyPay,
    schedule: r.schedule,
    paycheck: asksPaycheck(f) ? Math.max(0, f.paycheck) : null,
  };
  if (r.schedule.kind === 'monthlyDays') patch.payDays = r.schedule.days;
  return { patch, monthlyPay };
}

/** "Last day" for 31, else "15th". */
export function dayLabel(d: number): string {
  if (d >= LAST_DAY) return 'Last day';
  const s = d % 100 >= 11 && d % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][d % 10] ?? 'th');
  return `${d}${s}`;
}
