// Shared data types. All money is integer cents (CAD by default).
// Dates are local calendar dates 'YYYY-MM-DD'; months are 'YYYY-MM'.

export type ID = string;
export type Cents = number;
export type ISODate = string;
export type YearMonth = string;

export type AccountKind = 'chequing' | 'savings' | 'credit' | 'cash';

export interface Account {
  id: ID;
  name: string;
  kind: AccountKind;
  /** Balance on `balanceDate`, as the bank showed it. Credit cards: negative when you owe. */
  openingBalance: Cents;
  balanceDate: ISODate;
  /** Last 4 digits shown in the UI, optional. */
  /** @deprecated never written: card digits are not kept. */
  last4?: string;
  archived?: boolean;
}

export type CategoryGroup = 'bills' | 'everyday' | 'income' | 'savings' | 'transfer';

export interface Category {
  id: ID;
  name: string;
  group: CategoryGroup;
  /** Planned per month. For bills: expected monthly amount. For everyday: budget. */
  monthlyBudget: Cents;
  /** Bills only: day of month it is due (1-31, clamped to month length). */
  dueDay?: number;
  archived?: boolean;
  /** When a category is merged away, transactions resolve to this one. */
  mergedInto?: ID;
  /** First month ('YYYY-MM') this category counts in the plan. Absent = always. */
  startMonth?: YearMonth;
  /**
   * Last month ('YYYY-MM') this category counts in the plan, e.g. a purchase spread over
   * 3 months. Absent = no end. See spread.ts `activeInMonth`.
   */
  endMonth?: YearMonth;
}

export interface Split {
  categoryId: ID;
  amount: Cents;
}

export interface Txn {
  id: ID;
  date: ISODate;
  /** Negative = money out, positive = money in. */
  amount: Cents;
  payee: string;
  accountId: ID;
  categoryId: ID | null;
  /** false until the person confirms it in Review. Unreviewed still counts, under its guessed category. */
  reviewed: boolean;
  /** One-off purchases are excluded from category averages/suggestions, never from spending. */
  oneOff?: boolean;
  note?: string;
  /** Deterministic key from the bank file, used to skip duplicates on re-import. */
  importKey?: string;
  splits?: Split[];
  deleted?: boolean;
}

export interface Goal {
  id: ID;
  name: string;
  target: Cents;
  saved: Cents;
  /** Month the goal should be reached. */
  targetMonth: YearMonth;
  /** Money planned for this goal each month. */
  monthly: Cents;
  /**
   * Money borrowed out of this goal that is being paid back. `amount` is what was owed at the
   * start of `start`, the first pay-back month; each month from then on pays back `monthly`
   * (see money.ts `borrowedLeft`). Records without `start` (older versions) never count down.
   */
  borrowed?: { amount: Cents; monthly: Cents; reason: string; start?: YearMonth };
  archived?: boolean;
}

export interface Rule {
  id: ID;
  /** Case-insensitive substring of the payee. */
  match: string;
  categoryId: ID;
}

/**
 * How often pay arrives. Repeating schedules count from `anchor`, any real payday (past or
 * future): paydays are anchor ± every multiple of the period.
 */
export type PaySchedule =
  /** Every 7 days. */
  | { kind: 'weekly'; anchor: ISODate }
  /** Every 14 days. */
  | { kind: 'biweekly'; anchor: ISODate }
  /** Every `every` days, 2-60. */
  | { kind: 'everyNDays'; every: number; anchor: ISODate }
  /** Days of the month (1-31, 31 = last day; clamped to the month): monthly = 1 day, twice a month = 2. */
  | { kind: 'monthlyDays'; days: number[] };

export type PayScheduleKind = PaySchedule['kind'];

export interface Plan {
  /** Expected take-home pay per month: the basis of the whole plan (for repeating schedules, paycheck × paychecks per month). */
  monthlyPay: Cents;
  /**
   * Days of the month pay arrives, e.g. [15, 31] (31 = last day of month). Used when `schedule`
   * is absent (data from older versions). Kept in step with a monthlyDays schedule.
   */
  payDays: number[];
  /** When pay arrives. Absent = monthly days from `payDays`. See dates.ts `payScheduleOf`. */
  schedule?: PaySchedule;
  /** Take-home per paycheck as the person typed it (repeating schedules), so it can be shown again. */
  paycheck?: Cents;
}

export interface Settings {
  currency: string; // 'CAD'
  locale: string; // 'en-CA'
  /** 1 = Monday. Weeks are cut off at month end. */
  weekStart: number;
  onboarded: boolean;
  /**
   * Saved CSV column mappings, keyed by the file layout's signature (import.ts `csvSignature`),
   * so the next file from the same bank imports without asking again. Synced.
   */
  csvMappings?: Record<string, CsvColumnMapping>;
}

/**
 * Column indices for a CSV (see import.ts, which re-exports this as CsvMapping).
 * Either `amount` or `debit` + `credit`.
 */
export interface CsvColumnMapping {
  date: number;
  payee: number;
  amount?: number;
  debit?: number;
  credit?: number;
  account?: number;
  /** Extra text column used for the payee when the payee column is empty. */
  memo?: number;
  /** First row is a header row. */
  hasHeader: boolean;
  /** Date order; detected from values when omitted. */
  dateFormat?: 'ymd' | 'mdy' | 'dmy';
  /** Flip signs (some cards export purchases as positive). */
  negate?: boolean;
}

export interface State {
  accounts: Record<ID, Account>;
  categories: Record<ID, Category>;
  txns: Record<ID, Txn>;
  goals: Record<ID, Goal>;
  rules: Record<ID, Rule>;
  plan: Plan;
  settings: Settings;
  /**
   * importKey → ids of deleted txns that carried it. Built by materialize (deleted rows are
   * otherwise dropped), so a re-import never brings back a transaction the person deleted.
   */
  deletedImportKeys?: Record<string, ID[]>;
}

export type Entity = 'accounts' | 'categories' | 'txns' | 'goals' | 'rules' | 'plan' | 'settings';

/**
 * One change. Field-level last-writer-wins by `hlc` (hybrid logical clock string,
 * lexically sortable), ties broken by `device`. `plan` and `settings` use id 'singleton'.
 * `value` holds only the fields being changed. A delete is `{ deleted: true }`.
 */
export interface Op {
  hlc: string;
  device: string;
  entity: Entity;
  id: ID;
  value: Record<string, unknown>;
}
