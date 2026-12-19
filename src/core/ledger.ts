// Bring over from Ledger: read the owner's old Ledger app's "Download backup" file (a JSON dump
// of its whole state) and turn its setup into this app's categories, budgets, rules, goals,
// pay and, optionally, past transactions. Pure until `commitLedgerImport`, which writes in one
// batch. Everything happens in memory on the device; nothing from the file is kept except what
// the plan lists, and only after the same cleaning a bank file gets.
//
// The file is untrusted: it is size-checked, parsed with a reviver that drops prototype keys,
// and every field is read through a type check. Unknown fields are never read. Ledger account
// ids, card digits (`last4`) and file history (`files`) are never read or stored.
import { addMonths, diffDays, diffMonths, isISODate, monthOf, weekday } from './dates';
import { randomId } from './ids';
import { planImport, toTxns, type ImportPlan, type ImportRow } from './import';
import { monthlyFromPaycheck } from './money';
import { foldWord, guardText, guardTyped, looksIdentifying, scrubDescription, scrubDetailed } from './privacy';
import { BUILTIN_RULES, matchingRule, normalizePayee, ruleTextMatches } from './rules';
import type { Account, AccountKind, Category, CategoryGroup, Cents, Goal, ID, ISODate, PaySchedule, Rule, State, Txn, YearMonth } from './types';
import type { Store } from './store';

// ------------------------------------------------------------------ limits

export const LEDGER_LIMITS = { bytes: 20 * 1024 * 1024, txns: 50_000, rules: 2_000, chars: 500 } as const;
const MAX_LIST = 500;
const MAX_ACCOUNTS = 100;
const MAX_SAVE_LINES = 200;
const MAX_MONTHS = 600;

// ------------------------------------------------------------------ Ledger's fixed lists
// Ledger kept income and transfer categories as fixed lists, and its spending categories in `cats`.

const INCOME_CATS = ['Pay', 'Benefits', 'Refunds & claims', 'Other money in'];
const XFER_CATS = ['Card payment', 'Savings transfer', 'Investments'];
const FIXED_CATS = ['Rent', 'Bills'];
const UNCATEGORIZED = 'Uncategorized';

// ------------------------------------------------------------------ types

export type LedgerAccountType = 'bank' | 'savings' | 'credit';
export type LedgerKind = 'spend' | 'income' | 'transfer';

export interface LedgerAccount {
  /** Ledger's own key for the account. Used only to link its transactions; never stored. */
  key: string;
  name: string;
  type: LedgerAccountType;
  /** Latest balance Ledger knew (dollars, as Ledger showed it) and its date. */
  balance: { v: number; asOf: ISODate } | null;
}

export interface LedgerTxn {
  /** Ledger's transaction id: only used to find its overrides and spread links; never stored. */
  id: string;
  a: string;
  d: ISODate;
  desc: string;
  sub: string;
  /** Dollars, as in the bank file (card purchases positive). */
  amt: number;
  bal: number | null;
}

export interface LedgerOverride {
  kind?: LedgerKind;
  cat?: string;
  note?: string;
  reviewed?: boolean;
  oneoff?: boolean | null;
}

export interface LedgerRule {
  text: string;
  kind: LedgerKind;
  cat: string;
  acct: 'any' | 'bank' | 'credit';
  dir: 'any' | 'in' | 'out';
  /** Limited by amount (min/max) or weekday: this app's rules can't do that. */
  limited: boolean;
  min: number | null;
  max: number | null;
  dow: number | null;
  /** Ledger's per-rule one-off flag (null = use the category's). */
  oneoff: boolean | null;
}

export interface LedgerBill { name: string; amount: number; day: number; cat: string }
export interface LedgerOnce { name: string; amt: number; month: YearMonth; months: number; cat: string; tx: string[] }
export interface LedgerSaveLine {
  name: string;
  kind: 'save' | 'payback';
  dest: string;
  start: YearMonth | null;
  end: YearMonth | null;
  amts: Map<YearMonth, number>;
  target: number;
  by: YearMonth | null;
  base: number;
  fixed: boolean;
}
export type LedgerFrequency = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly';

export interface LedgerData {
  cats: { name: string; oneoff: boolean }[];
  rules: LedgerRule[];
  /** month → category name → dollars. Carried forward: a month without a value uses the last one before it. */
  budgets: Map<YearMonth, Map<string, number>>;
  accounts: LedgerAccount[];
  txns: LedgerTxn[];
  overrides: Map<string, LedgerOverride>;
  bills: LedgerBill[];
  once: LedgerOnce[];
  saveLines: LedgerSaveLine[];
  pay: { amount: number; next: ISODate; freq: LedgerFrequency } | null;
  thresholds: { etMin: number; bigMin: number; inMin: number };
  /** Transactions in the file that could not be read (bad date or amount). */
  unreadable: number;
  /** Ledger features in the file that have no place here. */
  extras: { rollover: boolean; netWorth: boolean };
}

export type LedgerParseResult = { ok: true; data: LedgerData } | { ok: false; error: string; ownBackup?: boolean };

// ------------------------------------------------------------------ reading

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string =>
  typeof v === 'string' ? v.slice(0, LEDGER_LIMITS.chars) : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
/** Dollars from a number or a plain numeric string; null for anything else (NaN, Infinity, huge, text). */
const dollarsOf = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d{1,12}(\.\d{1,6})?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && Math.abs(n) < 1e9 ? n : null;
};
const ymOf = (v: unknown): YearMonth | null => (typeof v === 'string' && YM_RE.test(v) ? v : null);
const oneOf = <T extends string>(v: unknown, xs: readonly T[], dflt: T): T => (typeof v === 'string' && (xs as readonly string[]).includes(v) ? (v as T) : dflt);
const present = (v: unknown) => v !== null && v !== undefined && v !== '';
const entries = (v: unknown, max: number): [string, unknown][] => (isObj(v) ? Object.entries(v).slice(0, max) : []);
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const toCents = (dollars: number): Cents => Math.round(dollars * 100);

const notLedger = "That file isn't a Ledger backup. In Ledger, use Download backup and choose that file.";

/**
 * Read a Ledger backup file. Returns the typed data, or a plain error to show. This app's own
 * encrypted backup is recognised and pointed at Restore. Never throws, never echoes file text.
 */
export function parseLedgerBackup(text: string): LedgerParseResult {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'That file looks empty.' };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length > LEDGER_LIMITS.bytes) return { ok: false, error: 'That file is too big for a Ledger backup.' };
  let root: unknown;
  try {
    root = JSON.parse(text, (k, v) => (BAD_KEYS.has(k) ? undefined : v));
  } catch {
    return { ok: false, error: notLedger };
  }
  if (isObj(root) && root.format === 'budget-backup') {
    return { ok: false, ownBackup: true, error: 'That is a backup from this app, not Ledger. Use Restore in Settings, under Backup file.' };
  }
  if (!isObj(root) || !Array.isArray(root.txns) || !Array.isArray(root.cats) || !isObj(root.accounts) || !Array.isArray(root.rules)) {
    return { ok: false, error: notLedger };
  }
  if (root.txns.length > LEDGER_LIMITS.txns) return { ok: false, error: 'That backup has more than 50,000 transactions, more than this app can bring over at once.' };
  if (root.rules.length > LEDGER_LIMITS.rules) return { ok: false, error: 'That backup has more than 2,000 rules, more than this app can bring over.' };
  try {
    return { ok: true, data: readLedger(root) };
  } catch {
    return { ok: false, error: notLedger };
  }
}

function readLedger(root: Record<string, unknown>): LedgerData {
  // Spending categories, in Ledger's order. Only the name and the one-off flag are read.
  const cats: LedgerData['cats'] = [];
  const seenCat = new Set<string>();
  for (const c of list(root.cats, MAX_LIST)) {
    if (!isObj(c)) continue;
    const name = str(c.name).trim();
    if (!name || seenCat.has(name)) continue;
    seenCat.add(name);
    cats.push({ name, oneoff: c.oneoff === true });
  }

  const rules: LedgerRule[] = [];
  for (const r of list(root.rules, LEDGER_LIMITS.rules)) {
    if (!isObj(r)) continue;
    const text = str(r.text);
    const cat = str(r.cat).trim();
    if (!text.trim() || !cat) continue;
    const dow = present(r.dow) && Number.isInteger(Number(r.dow)) ? Number(r.dow) : null;
    rules.push({
      text,
      kind: oneOf(r.kind, ['spend', 'income', 'transfer'] as const, 'spend'),
      cat,
      acct: oneOf(r.acct, ['any', 'bank', 'credit'] as const, 'any'),
      dir: oneOf(r.dir, ['any', 'in', 'out'] as const, 'any'),
      limited: present(r.min) || present(r.max) || present(r.dow),
      min: present(r.min) ? dollarsOf(r.min) : null,
      max: present(r.max) ? dollarsOf(r.max) : null,
      dow,
      oneoff: typeof r.oneoff === 'boolean' ? r.oneoff : null,
    });
  }

  const budgets: LedgerData['budgets'] = new Map();
  for (const [m, row] of entries(root.budgets, MAX_MONTHS)) {
    const month = ymOf(m);
    if (!month || !isObj(row)) continue;
    const by = new Map<string, number>();
    for (const [name, v] of entries(row, MAX_LIST)) {
      const d = dollarsOf(v);
      if (d !== null && name.length <= LEDGER_LIMITS.chars) by.set(name, Math.max(0, d));
    }
    budgets.set(month, by);
  }

  // Accounts: name and type only. Ledger's ids, card digits and file history are never read.
  const balances = new Map(entries(root.acctBal, MAX_ACCOUNTS * 2));
  const accounts: LedgerAccount[] = [];
  for (const [key, a] of entries(root.accounts, MAX_ACCOUNTS)) {
    if (!isObj(a)) continue;
    const b = balances.get(key);
    const v = isObj(b) ? dollarsOf(b.v) : null;
    const asOf = isObj(b) && typeof b.asOf === 'string' && isISODate(b.asOf.slice(0, 10)) ? b.asOf.slice(0, 10) : null;
    accounts.push({
      key: key.slice(0, LEDGER_LIMITS.chars),
      name: str(a.name),
      type: oneOf(a.type, ['bank', 'savings', 'credit'] as const, 'bank'),
      balance: v !== null && asOf ? { v, asOf } : null,
    });
  }
  const accountKeys = new Set(accounts.map((a) => a.key));

  const txns: LedgerTxn[] = [];
  let unreadable = 0;
  for (const t of root.txns as unknown[]) {
    if (!isObj(t)) { unreadable++; continue; }
    const d = str(t.d ?? t.date).slice(0, 10);
    const amt = dollarsOf(t.amt);
    const a = str(t.a);
    if (!isISODate(d) || amt === null || !accountKeys.has(a)) { unreadable++; continue; }
    txns.push({ id: str(t.id), a, d, desc: str(t.desc).trim(), sub: str(t.sub).trim(), amt, bal: dollarsOf(t.bal) });
  }

  const overrides: LedgerData['overrides'] = new Map();
  for (const [id, o] of entries(root.overrides, LEDGER_LIMITS.txns * 2)) {
    if (!isObj(o)) continue;
    overrides.set(id.slice(0, LEDGER_LIMITS.chars), {
      kind: o.kind === undefined ? undefined : oneOf(o.kind, ['spend', 'income', 'transfer'] as const, 'spend'),
      cat: typeof o.cat === 'string' ? str(o.cat) : undefined,
      note: typeof o.note === 'string' ? str(o.note) : undefined,
      reviewed: o.reviewed === true,
      oneoff: typeof o.oneoff === 'boolean' ? o.oneoff : null,
    });
  }

  const cf = isObj(root.cashflow) ? root.cashflow : {};
  const bills: LedgerBill[] = [];
  for (const b of list(cf.bills, MAX_LIST)) {
    if (!isObj(b)) continue;
    const amount = dollarsOf(b.amount);
    const day = Number(b.day);
    if (amount === null || amount <= 0) continue;
    bills.push({ name: str(b.name), amount, day: Number.isInteger(day) ? Math.min(31, Math.max(1, day)) : 1, cat: str(b.cat) });
  }
  const payAmount = dollarsOf(cf.payAmount);
  const next = str(cf.nextPayday).slice(0, 10);
  const pay = payAmount !== null && payAmount > 0 && isISODate(next)
    ? { amount: payAmount, next, freq: oneOf(cf.frequency, ['weekly', 'biweekly', 'semimonthly', 'monthly'] as const, 'biweekly') }
    : null;

  const once: LedgerOnce[] = [];
  for (const o of list(root.budgetOnce, MAX_LIST)) {
    if (!isObj(o)) continue;
    const amt = dollarsOf(o.amt);
    const month = ymOf(o.month);
    if (amt === null || amt <= 0 || !month) continue;
    const months = Math.min(60, Math.max(1, Math.round(Number(o.months) || 1)));
    once.push({ name: str(o.name), amt, month, months, cat: str(o.cat), tx: list(o.tx, 1000).map(str).filter(Boolean) });
  }

  const saveLines: LedgerSaveLine[] = [];
  for (const l of list(root.saveLines, MAX_SAVE_LINES)) {
    if (!isObj(l)) continue;
    const amts = new Map<YearMonth, number>();
    for (const [m, v] of entries(l.amts, MAX_MONTHS)) {
      const month = ymOf(m);
      const d = dollarsOf(v);
      if (month && d !== null) amts.set(month, Math.max(0, d));
    }
    saveLines.push({
      name: str(l.name),
      kind: l.kind === 'payback' ? 'payback' : 'save',
      dest: str(l.dest) || 'sav',
      start: ymOf(l.start),
      end: ymOf(l.end),
      amts,
      target: Math.max(0, dollarsOf(l.target) ?? 0),
      by: ymOf(l.by),
      base: Math.max(0, dollarsOf(l.base) ?? 0),
      fixed: l.fixed === true,
    });
  }

  const st = isObj(root.settings) ? root.settings : {};
  const nw = isObj(root.nw) ? root.nw : {};
  return {
    cats,
    rules,
    budgets,
    accounts,
    txns,
    overrides,
    bills,
    once,
    saveLines,
    pay,
    thresholds: { etMin: dollarsOf(st.etMin) ?? 50, bigMin: dollarsOf(st.bigMin) ?? 300, inMin: dollarsOf(st.inMin) ?? 50 },
    unreadable,
    extras: {
      rollover: entries(root.budgetRoll, 1).length > 0,
      netWorth: list(nw.items, 1).length > 0,
    },
  };
}

// ------------------------------------------------------------------ Ledger's own logic (ported)

interface Classified {
  kind: LedgerKind;
  cat: string;
  one: boolean;
  /** Ledger would have asked about it in its review list. */
  flagged: boolean;
  note: string;
  /** Signed dollars, money out negative on every account (Ledger's flowOf). */
  flow: number;
}

interface Ledgerish {
  acctType: (key: string) => 'bank' | 'credit';
  flowOf: (t: LedgerTxn) => number;
  classify: (t: LedgerTxn) => Classified;
  spendCat: (name: string) => { name: string; oneoff: boolean } | undefined;
}

const ledgerishCache = new WeakMap<LedgerData, Ledgerish>();

/** Ledger's acctType, flowOf, ruleHit and classify, on the parsed data. */
function ledgerish(data: LedgerData): Ledgerish {
  const hit = ledgerishCache.get(data);
  if (hit) return hit;
  const types = new Map(data.accounts.map((a) => [a.key, a.type]));
  const acctType = (key: string) => (types.get(key) === 'credit' ? 'credit' : 'bank');
  const flowOf = (t: LedgerTxn) => (acctType(t.a) === 'credit' ? -t.amt : t.amt);
  const cats = new Map(data.cats.map((c) => [c.name, c]));
  const spendCat = (name: string) => cats.get(name);
  // A short word (4 letters or fewer) only matches at the start of a word, as in Ledger.
  const hitTok = (x: string, s: string) => {
    if (!/^[a-z0-9]{1,4}$/.test(s)) return x.includes(s);
    for (let i = x.indexOf(s); i >= 0; i = x.indexOf(s, i + 1)) if (i === 0 || !/[a-z0-9]/.test(x[i - 1])) return true;
    return false;
  };
  // A real Ledger file has a few hundred rule texts at most; a cap keeps a crafted one from hanging the tab.
  let altBudget = MAX_RULE_TEXTS;
  const alts = data.rules.map((r) => {
    const a = ruleAlts(r.text).slice(0, Math.max(0, altBudget));
    altBudget -= a.length;
    return a;
  });
  const ruleHit = (i: number, t: LedgerTxn, x: string) => {
    const r = data.rules[i];
    if (r.acct !== 'any' && acctType(t.a) !== r.acct) return false;
    const f = flowOf(t);
    if (r.dir === 'out' && f >= 0) return false;
    if (r.dir === 'in' && f <= 0) return false;
    const a = Math.abs(t.amt);
    if (r.min !== null && a < r.min) return false;
    if (r.max !== null && a > r.max) return false;
    if (r.dow !== null && weekday(t.d) !== r.dow) return false;
    return alts[i].some((s) => hitTok(x, s));
  };
  const classify = (t: LedgerTxn): Classified => {
    const o = data.overrides.get(t.id);
    const f = flowOf(t);
    let kind: LedgerKind;
    let cat: string;
    let ruleOne: boolean | null = null;
    if (o && o.cat) {
      kind = o.kind ?? 'spend';
      cat = o.cat;
    } else {
      const x = `${t.desc} ${t.sub}`.toLowerCase();
      const i = data.rules.findIndex((_, k) => ruleHit(k, t, x));
      if (i >= 0) {
        kind = data.rules[i].kind;
        cat = data.rules[i].cat;
        ruleOne = data.rules[i].oneoff;
      } else if (f > 0 && acctType(t.a) !== 'credit') {
        kind = 'income';
        cat = 'Other money in';
      } else {
        kind = 'spend';
        cat = UNCATEGORIZED;
      }
    }
    if (kind === 'spend' && !spendCat(cat)) cat = UNCATEGORIZED;
    if (kind === 'income' && !INCOME_CATS.includes(cat)) cat = 'Other money in';
    if (kind === 'transfer' && !XFER_CATS.includes(cat)) cat = 'Savings transfer';
    let one = false;
    if (kind === 'spend') one = o && o.oneoff != null ? o.oneoff : ruleOne ?? !!spendCat(cat)?.oneoff;
    let flagged = false;
    if (!(o && o.reviewed)) {
      const s = data.thresholds;
      if (kind === 'spend' && cat === UNCATEGORIZED) flagged = true;
      else if (kind === 'spend' && cat === 'E-transfers sent' && -f >= s.etMin) flagged = true;
      else if (kind === 'spend' && !one && !FIXED_CATS.includes(cat) && -f >= s.bigMin) flagged = true;
      else if (kind === 'income' && cat === 'Other money in' && f >= s.inMin) flagged = true;
    }
    return { kind, cat, one, flagged, note: o?.note ?? '', flow: f };
  };
  const out: Ledgerish = { acctType, flowOf, classify, spendCat };
  ledgerishCache.set(data, out);
  return out;
}

/** Ledger's budgetOf: the value for `month`, carried forward from the last month that set it. */
export function ledgerBudgetOf(data: LedgerData, month: YearMonth, cat: string): number {
  let best: YearMonth | null = null;
  for (const [m, row] of data.budgets) if (m <= month && row.has(cat) && (!best || m > best)) best = m;
  return best ? data.budgets.get(best)!.get(cat) ?? 0 : 0;
}

/** Where a Ledger category goes here; null for Uncategorized. */
export function ledgerGroup(name: string): CategoryGroup | null {
  if (name === UNCATEGORIZED) return null;
  if (INCOME_CATS.includes(name)) return 'income';
  if (name === 'Card payment') return 'transfer';
  if (name === 'Savings transfer' || name === 'Investments') return 'savings';
  if (FIXED_CATS.includes(name)) return 'bills';
  return 'everyday';
}

const KIND_OF: Record<LedgerAccountType, AccountKind> = { bank: 'chequing', savings: 'savings', credit: 'credit' };
const DEFAULT_ACCOUNT_NAME: Record<LedgerAccountType, string> = { bank: 'Chequing', savings: 'Savings', credit: 'Credit card' };

/** Folded name for matching: case, accents and spacing ignored. */
export const foldName = (s: string) => foldWord(s.normalize('NFKC')).replace(/\s+/g, ' ').trim();

/** A name from the file, cleaned like typed text and then like bank text (emails, card numbers, any 4+ digit run out), at most 60 characters. */
const cleanName = (s: string, own?: readonly string[]) => guardText(guardTyped(s, own)).slice(0, 60).trim();

/** Account names: Ledger added "••1234" card digits; guardText takes those and any 4+ digit run out. */
const cleanAccountName = (a: LedgerAccount, own?: readonly string[]) =>
  guardTyped(guardText(a.name), own).replace(/[•·*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || DEFAULT_ACCOUNT_NAME[a.type];

/** Latest balance Ledger had for an account: what you typed, or the last balance in its bank files (Ledger's dayBals). */
function latestBalance(data: LedgerData, a: LedgerAccount): { cents: Cents; date: ISODate } | null {
  let best: { v: number; date: ISODate } | null = a.balance ? { v: a.balance.v, date: a.balance.asOf } : null;
  if (a.type !== 'credit') {
    const byDay = new Map<ISODate, LedgerTxn[]>();
    for (const t of data.txns) {
      if (t.a !== a.key || t.bal === null) continue;
      const day = byDay.get(t.d);
      if (day) day.push(t);
      else byDay.set(t.d, [t]);
    }
    const last = [...byDay.keys()].sort().pop();
    if (last && (!best || last > best.date)) {
      const ts = byDay.get(last)!;
      const starts = new Set(ts.map((t) => Math.round((t.bal! - t.amt) * 100)));
      const ends = ts.filter((t) => !starts.has(Math.round(t.bal! * 100)));
      best = { v: (ends.length === 1 ? ends[0] : ts[0]).bal!, date: last };
    }
  }
  if (!best) return null;
  // Ledger shows what you owe on a card as a positive number; here it is below zero.
  return { cents: a.type === 'credit' ? -Math.abs(toCents(best.v)) : toCents(best.v), date: best.date };
}

// ------------------------------------------------------------------ pay

/** Ledger's median (the upper middle for an even count). */
const medianOf = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

/**
 * Ledger's payGuess, for when its pay settings were left empty: the last 9 days with a "Pay"
 * deposit, the median gap between them and the median of the last 4. Null unless there are at
 * least 3 and the last is within 45 days of the newest transaction.
 */
export function ledgerPayGuess(data: LedgerData): LedgerData['pay'] {
  const L = ledgerish(data);
  const by = new Map<ISODate, number>();
  let newest = '';
  data.txns.forEach((t) => {
    if (t.d > newest) newest = t.d;
    const c = L.classify(t);
    if (c.kind === 'income' && c.cat === 'Pay') by.set(t.d, (by.get(t.d) ?? 0) + c.flow);
  });
  const ds = [...by.keys()].sort().slice(-9);
  if (ds.length < 3 || diffDays(ds[ds.length - 1], newest) > 45) return null;
  const gap = medianOf(ds.slice(1).map((d, i) => diffDays(ds[i], d)));
  const amount = Math.round(medianOf(ds.slice(-4).map((d) => by.get(d)!)) * 100) / 100;
  if (!(amount > 0)) return null;
  const freq: LedgerFrequency = gap <= 9 ? 'weekly' : gap <= 15 ? 'biweekly' : gap <= 20 ? 'semimonthly' : 'monthly';
  return { amount, next: ds[ds.length - 1], freq };
}

/** This app's pay plan fields for Ledger's pay settings (or, with none, what its deposits show), or null. */
export function ledgerPay(data: LedgerData): { schedule: PaySchedule; paycheck: Cents; monthlyPay: Cents; patch: Record<string, unknown>; guessed: boolean } | null {
  const p = data.pay ?? ledgerPayGuess(data);
  if (!p) return null;
  const paycheck = toCents(p.amount);
  const day = +p.next.slice(8, 10);
  let schedule: PaySchedule;
  if (p.freq === 'weekly' || p.freq === 'biweekly') schedule = { kind: p.freq, anchor: p.next };
  else if (p.freq === 'monthly') schedule = { kind: 'monthlyDays', days: [day] };
  else schedule = { kind: 'monthlyDays', days: day === 1 ? [1, 15] : [15, 31] };
  const monthlyPay = monthlyFromPaycheck(paycheck, schedule);
  // Twice a month on set dates is "Custom dates" here, which asks for pay per month.
  const twice = schedule.kind === 'monthlyDays' && schedule.days.length > 1;
  const patch: Record<string, unknown> = { monthlyPay, schedule, paycheck: twice ? null : paycheck };
  if (schedule.kind === 'monthlyDays') patch.payDays = schedule.days;
  return { schedule, paycheck, monthlyPay, patch, guessed: !data.pay };
}

// ------------------------------------------------------------------ plan

export interface LedgerOptions {
  today: ISODate;
  /** The owner's words to always remove (names…). */
  ownerWords?: readonly string[];
  categories?: boolean;
  rules?: boolean;
  goals?: boolean;
  /** Pay-backs onto goals. Default: same as `goals`. */
  paybacks?: boolean;
  transactions?: boolean;
  pay?: boolean;
  /** Set Ledger's budget on categories that are already here when the two differ. */
  useLedgerBudgets?: boolean;
  /** Ledger account key → this app's account id, or 'new'. Missing keys use the best match. */
  accountMap?: Record<string, ID | 'new'>;
  /** Only create new categories in these groups (spread purchases always come). Used after setup. */
  onlyGroups?: CategoryGroup[];
  /** With `onlyGroups`: also the everyday categories the setup step leaves out (no budget, or one-off). */
  unlistedEveryday?: boolean;
}

export interface LedgerCategoryLine {
  /** Ledger's name. */
  ledgerName: string;
  name: string;
  group: CategoryGroup;
  /** Ledger's budget for this month (cents; bills and everyday only). */
  budget: Cents;
  /** The category already here with the same name, kept as it is. */
  existing?: Category;
}

export interface LedgerAccountLine {
  key: string;
  name: string;
  kind: AccountKind;
  txns: number;
  /** Where its transactions go: an account id here, or 'new'. */
  target: ID | 'new';
}

export interface LedgerDrop { what: string; why: string }

export interface LedgerPlan {
  opts: LedgerOptions;
  month: YearMonth;
  categories: {
    lines: LedgerCategoryLine[];
    create: Category[];
    /** Already here (merged by name; your group and budget kept). */
    kept: number;
    /** Kept categories whose Ledger budget differs from yours. */
    differ: { id: ID; name: string; yours: Cents; ledger: Cents }[];
  };
  rules: { create: Rule[]; dropped: LedgerDrop[]; already: number };
  goals: { create: Goal[]; skipped: string[]; borrowed: { goalId: ID; borrowed: NonNullable<Goal['borrowed']> }[] };
  accounts: { lines: LedgerAccountLine[]; create: Account[] };
  txns: {
    count: number; accounts: number; from: ISODate | null; to: ISODate | null; plan: ImportPlan;
    /** Bank rows already here and waiting in Review that will take Ledger's category. */
    fill: number;
    /** Of those, rows whose Ledger category only comes over with "Categories". */
    fillNew: number;
  };
  pay: ReturnType<typeof ledgerPay>;
  /** What can't come across, with reasons, for "What stays behind". */
  staysBehind: LedgerDrop[];
}

/** Cached per file: scrubbed descriptions and Txns (import keys) per account, so options can change cheaply. */
const txnCache = new WeakMap<LedgerData, Map<string, unknown>>();
function cached<T>(data: LedgerData, key: string, make: () => T): T {
  let m = txnCache.get(data);
  if (!m) txnCache.set(data, (m = new Map()));
  if (!m.has(key)) m.set(key, make());
  return m.get(key) as T;
}

/** The description the CSV path builds for the same bank row, so both give the same import key. */
const rowText = (t: LedgerTxn) => (t.sub && t.sub !== t.desc ? `${t.desc} ${t.sub}` : t.desc);


function defaultAccountTargets(s: State, data: LedgerData, own?: readonly string[]): Map<string, ID | 'new'> {
  const live = Object.values(s.accounts).filter((a) => !a.archived).sort((a, b) => (a.id < b.id ? -1 : 1));
  const used = new Set<ID>();
  const out = new Map<string, ID | 'new'>();
  for (const a of data.accounts) {
    const name = foldName(cleanAccountName(a, own));
    const kind = KIND_OF[a.type];
    const hit = live.find((x) => !used.has(x.id) && foldName(x.name) === name) ?? live.find((x) => !used.has(x.id) && x.kind === kind);
    if (hit) used.add(hit.id);
    out.set(a.key, hit ? hit.id : 'new');
  }
  return out;
}

/**
 * Work out what a Ledger backup brings over, without writing anything. Conflicts: categories
 * merge by folded name and keep your group and budget (unless `useLedgerBudgets`); rules with
 * the same text and goals with the same name are skipped. Transactions get the same cleaning
 * and import keys as a bank file, so a later CSV of the same rows adds nothing.
 */
export async function planLedgerImport(s: State, data: LedgerData, opts: LedgerOptions): Promise<LedgerPlan> {
  const o: LedgerOptions = { categories: true, rules: true, goals: true, transactions: false, pay: false, ...opts };
  const own = o.ownerWords;
  const month = monthOf(o.today);
  const L = ledgerish(data);
  const staysBehind: LedgerDrop[] = [];
  const classified = cached(data, 'classified', () => data.txns.map(L.classify));

  // ---- categories
  const liveCats = Object.values(s.categories).filter((c) => !c.archived && !c.mergedInto);
  const byFold = new Map<string, Category>();
  for (const c of liveCats.sort((a, b) => (a.id < b.id ? -1 : 1))) if (!byFold.has(foldName(c.name))) byFold.set(foldName(c.name), c);

  // Income and transfer categories are fixed lists in Ledger: bring the ones it actually used.
  const used = new Set<string>();
  for (const r of data.rules) if (r.kind !== 'spend') used.add(r.kind === 'income' ? (INCOME_CATS.includes(r.cat) ? r.cat : 'Other money in') : XFER_CATS.includes(r.cat) ? r.cat : 'Savings transfer');
  for (const c of classified) if (c.kind !== 'spend') used.add(c.cat);
  const names = [
    ...data.cats.map((c) => c.name).filter((n) => n !== UNCATEGORIZED && !INCOME_CATS.includes(n) && !XFER_CATS.includes(n)),
    ...INCOME_CATS.filter((n) => used.has(n)),
    ...XFER_CATS.filter((n) => used.has(n)),
  ];

  const lines: LedgerCategoryLine[] = [];
  const create: Category[] = [];
  const differ: LedgerPlan['categories']['differ'] = [];
  /** Ledger category name → category id here (new or existing). */
  const catId = new Map<string, ID>();
  const planned = new Map<string, Category>();
  // Ledger's separate bills (name, amount, due day) each become a bills category of their own.
  // A bill named like its own category (a "Rent" bill in Rent) stays part of that category.
  const billParent = (b: LedgerBill) => (b.cat && names.includes(b.cat) && ledgerGroup(b.cat) === 'bills' ? b.cat : 'Bills');
  const ownBill = (b: LedgerBill) => {
    const n = foldName(cleanName(b.name, own));
    return !n || n === foldName(cleanName(billParent(b), own));
  };
  if (data.bills.some((b) => billParent(b) === 'Bills') && !names.includes('Bills')) names.unshift('Bills');
  // Spending categories past payments are in: kept even when their bills all moved out. (A rule
  // into one only comes over when past payments agree with it, so payments are enough.)
  const usedSpend = new Set<string>(classified.filter((c) => c.kind === 'spend').map((c) => c.cat));

  const plan = (ledgerName: string, name: string, group: CategoryGroup, budget: Cents, dueDay?: number, oneoff = false): Category | null => {
    const key = foldName(name);
    const had = planned.get(key);
    if (had) {
      catId.set(ledgerName, had.id);
      // A second bill with the same name as a new one: its due day and amount fill gaps.
      if (create.includes(had) && had.group === 'bills' && group === 'bills') {
        if (!had.monthlyBudget) had.monthlyBudget = budget;
        if (!had.dueDay && dueDay) had.dueDay = dueDay;
      }
      return null;
    }
    const existing = byFold.get(key);
    lines.push({ ledgerName, name, group, budget, existing });
    if (existing) {
      catId.set(ledgerName, existing.id);
      planned.set(key, existing);
      const budgeted = existing.group === 'bills' || existing.group === 'everyday';
      if (budgeted && budget > 0 && budget !== existing.monthlyBudget) differ.push({ id: existing.id, name: existing.name, yours: existing.monthlyBudget, ledger: budget });
      return null;
    }
    const allowed = !o.onlyGroups || o.onlyGroups.includes(group) || (group === 'everyday' && o.unlistedEveryday && !(budget > 0 && !oneoff));
    if (!o.categories || !allowed) return null;
    const c: Category = { id: randomId(), name, group, monthlyBudget: budget, ...(dueDay ? { dueDay } : {}) };
    create.push(c);
    planned.set(key, c);
    catId.set(ledgerName, c.id);
    return c;
  };

  for (const ledgerName of names) {
    const group = ledgerGroup(ledgerName)!;
    const name = cleanName(ledgerName, own);
    if (!name) continue;
    let budget = 0;
    let dueDay: number | undefined;
    let split: LedgerBill[] = [];
    if (group === 'bills' || group === 'everyday') {
      budget = toCents(ledgerBudgetOf(data, month, ledgerName));
      if (group === 'bills') {
        const mine = data.bills.filter((b) => billParent(b) === ledgerName);
        split = mine.filter((b) => !ownBill(b));
        const stay = mine.filter(ownBill);
        const stayTotal = stay.reduce((t, b) => t + toCents(b.amount), 0);
        // With separate bills, only what's left of Ledger's budget once they have their own.
        if (!budget) budget = stayTotal;
        else if (split.length) budget = Math.max(0, budget - split.reduce((t, b) => t + toCents(b.amount), 0));
        if (stay.length) dueDay = Math.min(...stay.map((b) => b.day));
      }
    }
    // A bills category emptied by its separate bills is left out unless something points at it.
    const empty = split.length > 0 && !budget && !usedSpend.has(ledgerName);
    if (!empty) plan(ledgerName, name, group, budget, dueDay, !!L.spendCat(ledgerName)?.oneoff);
    for (const b of split) plan(b.name, cleanName(b.name, own), 'bills', toCents(b.amount), b.day);
  }

  // Spread purchases still running: an everyday category for the months that are left.
  const spreadOf = new Map<string, ID>(); // Ledger txn id → spread category id
  for (const x of data.once) {
    const end = addMonths(x.month, x.months - 1);
    if (end < month) continue;
    const name = cleanName(x.name, own) || 'Spread purchase';
    const key = foldName(name);
    const here = planned.get(key) ?? byFold.get(key);
    if (here) {
      // Already here (brought over before, or yours): kept as it is.
      lines.push({ ledgerName: x.name, name, group: 'everyday', budget: 0, existing: here });
      for (const id of x.tx) spreadOf.set(id, here.id);
      continue;
    }
    const from = x.month > month ? x.month : month;
    const ids = new Set(x.tx);
    let paid = 0;
    data.txns.forEach((t, i) => {
      if (ids.has(t.id) && classified[i].kind === 'spend' && monthOf(t.d) < from) paid += -toCents(classified[i].flow);
    });
    const left = Math.max(0, toCents(x.amt) - paid);
    const n = diffMonths(from, end) + 1;
    const c: Category = { id: randomId(), name, group: 'everyday', monthlyBudget: n <= 1 ? left : Math.ceil(left / n), startMonth: x.month, endMonth: end };
    lines.push({ ledgerName: x.name, name, group: 'everyday', budget: c.monthlyBudget });
    if (!o.categories) continue;
    create.push(c);
    planned.set(key, c);
    for (const id of ids) spreadOf.set(id, c.id);
  }

  // Budget changes saved for months after this one are not carried over.
  let future = 0;
  for (const [m, row] of data.budgets) {
    if (m <= month) continue;
    for (const [cat, v] of row) if (v !== ledgerBudgetOf(data, addMonths(m, -1), cat)) future++;
  }
  if (future) staysBehind.push({ what: `Budget changes saved for future months (${future})`, why: "only this month's budgets come over" });
  if (data.extras.rollover) staysBehind.push({ what: 'Budget rollover', why: "budgets here start fresh each month" });

  // ---- rules
  const rules = planRules(s, data, classified, catId, own, o.rules !== false);

  // ---- goals and pay-backs
  const goals = planGoals(s, data, month, own, !!o.goals, o.paybacks ?? !!o.goals);

  // ---- accounts and transactions
  const defaults = defaultAccountTargets(s, data, own);
  const counts = new Map<string, number>();
  for (const t of data.txns) counts.set(t.a, (counts.get(t.a) ?? 0) + 1);
  const accLines: LedgerAccountLine[] = [];
  const accCreate: Account[] = [];
  const idFor = new Map<string, ID>();
  for (const a of data.accounts) {
    const n = counts.get(a.key) ?? 0;
    let target = o.accountMap?.[a.key] ?? defaults.get(a.key)!;
    if (target !== 'new' && !s.accounts[target]) target = 'new';
    accLines.push({ key: a.key, name: cleanAccountName(a, own), kind: KIND_OF[a.type], txns: n, target });
    if (!n) continue;
    if (target === 'new') {
      // A stable id per file and account, so planning again gives the same keys.
      const id = cached(data, `acct:${a.key}`, randomId);
      const bal = latestBalance(data, a);
      accCreate.push({ id, name: cleanAccountName(a, own), kind: KIND_OF[a.type], openingBalance: bal?.cents ?? 0, balanceDate: bal?.date ?? o.today });
      idFor.set(a.key, id);
    } else idFor.set(a.key, target);
  }

  const ownKey = (own ?? []).join('\u0000');
  const payees = cached(data, `payees:${ownKey}`, () => data.txns.map((t, i) => scrubDescription(rowText(t), own, toCents(classified[i].flow))));
  const all: Txn[] = [];
  for (const a of data.accounts) {
    const accountId = idFor.get(a.key);
    if (!accountId) continue;
    const idx: number[] = [];
    data.txns.forEach((t, i) => t.a === a.key && idx.push(i));
    const rows: ImportRow[] = idx.map((i) => ({ date: data.txns[i].d, amount: toCents(classified[i].flow), payee: payees[i] }));
    const base = await cached(data, `txns:${ownKey}:${a.key}:${accountId}`, () => toTxns(rows, accountId));
    base.forEach((t, k) => {
      const i = idx[k];
      const c = classified[i];
      const lt = data.txns[i];
      const categoryId = spreadOf.get(lt.id) ?? (c.kind === 'spend' && c.cat === UNCATEGORIZED ? null : catId.get(c.cat) ?? null);
      const note = c.note ? guardText(guardTyped(c.note, own)).slice(0, 200) : '';
      // The import key is already built from the same text a CSV gives; the stored payee loses
      // anything that still looks like an id.
      const payee = looksIdentifying(t.payee) ? guardText(t.payee.replace(/@/g, ' ').replace(/[*xX•]{4,}/g, ' ')) || 'Bank transaction' : t.payee;
      all.push({ ...t, payee, categoryId, reviewed: !c.flagged, ...(c.one ? { oneOff: true } : {}), ...(note ? { note } : {}) });
    });
  }
  const sorted = data.txns.map((t) => t.d).sort();
  const txPlan = planImport(s, all);
  const waiting = new Set<string>();
  for (const t of Object.values(s.txns)) if (t.importKey && !t.deleted && !t.reviewed && !t.splits?.length) waiting.add(t.importKey);
  const sortable = [...txPlan.duplicates, ...txPlan.matched.map((m) => m.incoming)].filter((d) => d.reviewed && d.categoryId && d.importKey && waiting.has(d.importKey));
  const fill = sortable.filter((d) => !!s.categories[d.categoryId!]).length;
  const fillNew = sortable.length - fill;
  if (data.unreadable) staysBehind.push({ what: `${data.unreadable} ${data.unreadable === 1 ? 'transaction' : 'transactions'} with no readable date or amount`, why: 'skipped' });

  const pay = ledgerPay(data);

  // Rules that can't come across, one line per reason.
  const byWhy = new Map<string, string[]>();
  for (const d of rules.dropped) byWhy.set(d.why, [...(byWhy.get(d.why) ?? []), d.what]);
  staysBehind.push(
    ...[...byWhy].map(([why, whats]) => ({ what: `${whats.length === 1 ? 'Rule' : 'Rules'} ${whats.join(', ')}`, why })),
    ...goals.dropped,
    { what: 'Goal progress Ledger worked out from transfers', why: 'starting amounts come over; check them in Savings' },
  );
  if (o.transactions) {
    for (const a of data.accounts) {
      if (a.type === 'credit' && idFor.get(a.key) && !a.balance && accCreate.some((x) => x.id === idFor.get(a.key))) {
        staysBehind.push({ what: `What you owe on ${cleanAccountName(a, own)}`, why: 'Ledger had no balance for it; set it in Settings' });
      }
    }
  }

  return {
    opts: o,
    month,
    categories: { lines, create, kept: lines.filter((l) => l.existing).length, differ },
    rules: { create: rules.create, dropped: rules.dropped, already: rules.already },
    goals: { create: goals.create, skipped: goals.skipped, borrowed: goals.borrowed },
    accounts: { lines: accLines, create: accCreate },
    txns: { count: data.txns.length, accounts: [...counts.keys()].length, from: sorted[0] ?? null, to: sorted[sorted.length - 1] ?? null, plan: txPlan, fill, fillNew },
    pay,
    staysBehind,
  };
}

interface Candidate { match: string; norm: string; cat: string; catId: ID; limited: boolean; order: number; kind: LedgerKind }

/** Most "|" alternatives read from one Ledger rule, and from all rules together. */
const MAX_ALTS_PER_RULE = 20;
const MAX_RULE_TEXTS = 500;
const ruleAlts = (text: string) => text.toLowerCase().split('|').map((x) => x.trim()).filter(Boolean).slice(0, MAX_ALTS_PER_RULE);

/** Built-in rules already handle card payments, moves between accounts and payroll here. */
const builtinCovers = (text: string) => BUILTIN_RULES.some((b) => b.test(text));

function planRules(
  s: State,
  data: LedgerData,
  classified: Classified[],
  catId: Map<string, ID>,
  own: readonly string[] | undefined,
  on: boolean,
): { create: Rule[]; dropped: LedgerDrop[]; already: number } {
  const dropped: LedgerDrop[] = [];
  const listed = new Set<string>();
  // Each rule text is listed once; transfer and pay rules the built-in rules cover aren't listed.
  const drop = (what: string, why: string, kind: LedgerKind = 'spend') => {
    if (listed.has(what) || (kind !== 'spend' && builtinCovers(what))) return;
    listed.add(what);
    dropped.push({ what: `"${what}"`, why });
  };
  const effective = (r: LedgerRule) =>
    r.kind === 'spend' ? (data.cats.some((c) => c.name === r.cat) ? r.cat : UNCATEGORIZED)
    : r.kind === 'income' ? (INCOME_CATS.includes(r.cat) ? r.cat : 'Other money in')
    : XFER_CATS.includes(r.cat) ? r.cat : 'Savings transfer';

  // 1. Split on "|" and drop what can't work here.
  const raw: Candidate[] = [];
  let order = 0;
  let tooMany = 0;
  for (const r of data.rules) {
    const cat = effective(r);
    const all = r.text.toLowerCase().split('|').map((x) => x.trim()).filter(Boolean);
    const alts = ruleAlts(r.text);
    tooMany += all.length - alts.length;
    const no = (alt: string, why: string) => drop(alt, why, r.kind);
    for (const alt of alts) {
      if (order >= MAX_RULE_TEXTS) { tooMany++; continue; }
      order++;
      if (cat === UNCATEGORIZED) { no(alt, 'it leaves payments uncategorized'); continue; }
      if (r.limited) { no(alt, 'it only works for some amounts or days'); continue; }
      if (/[\p{Nd}@]/u.test(alt)) { no(alt, 'numbers and @ are taken out of descriptions here'); continue; }
      const match = guardTyped(alt, own).slice(0, 60);
      if (match !== alt) { no(alt, 'it has your own words in it'); continue; }
      // Never store a name, e-transfer contact or code that a bank description would lose.
      if (Object.keys(scrubDetailed(alt, { ownerWords: own }).removed).length) { no(alt, 'it has a name or code in it'); continue; }
      if (match.length < 3) { no(alt, 'too short to be safe'); continue; }
      raw.push({ match, norm: normalizePayee(match), cat, catId: '', limited: r.acct !== 'any' || r.dir !== 'any', order, kind: r.kind });
    }
  }
  if (tooMany) dropped.push({ what: `${tooMany} more rule ${tooMany === 1 ? 'text' : 'texts'}`, why: 'too many to check' });
  // 2. The same text twice: the first wins, as in Ledger. Later copies go quietly.
  const seen = new Set<string>();
  const live: Candidate[] = [];
  for (const c of raw) {
    if (seen.has(c.match)) continue;
    seen.add(c.match);
    const id = catId.get(c.cat);
    if (!id) { drop(c.match, "its category isn't coming over", c.kind); continue; }
    live.push({ ...c, catId: id });
  }

  // 3. History check against Ledger's own transactions, as this app would match them (cleaned
  // description, longest rule wins). A rule that would put any past payment somewhere Ledger
  // didn't is dropped, and so is one that matches no past payment (one limited to an account or
  // direction must win at least one). Payments Ledger left in Uncategorized say nothing either way.
  const groups = new Map<string, { lower: string; norm: string; cat: string }>();
  const payees = cached(data, 'payees:', () => data.txns.map((t, i) => scrubDescription(rowText(t), undefined, toCents(classified[i].flow))));
  data.txns.forEach((_, i) => {
    const c = classified[i];
    if (c.kind === 'spend' && c.cat === UNCATEGORIZED) return;
    const k = `${payees[i]}\u0000${c.cat}`;
    if (!groups.has(k)) groups.set(k, { lower: payees[i].toLowerCase(), norm: normalizePayee(payees[i]), cat: c.cat });
  });
  const hits = [...groups.values()].map((g) => ({
    cat: g.cat,
    cands: live.filter((c) => ruleTextMatches(c.match, g.lower, g.norm, c.norm)).sort((a, b) => b.match.length - a.match.length || a.order - b.order),
  })).filter((h) => h.cands.length);
  const out = new Set<Candidate>();
  const matched = new Set<Candidate>();
  const anyHit = new Set<Candidate>(hits.flatMap((h) => h.cands));
  for (let pass = 0; pass < 50; pass++) {
    let changed = false;
    for (const h of hits) {
      const w = h.cands.find((c) => !out.has(c));
      if (!w) continue;
      matched.add(w);
      if (w.cat !== h.cat) { out.add(w); changed = true; }
    }
    if (!changed) break;
  }
  const kept: Candidate[] = [];
  for (const c of live) {
    if (out.has(c)) drop(c.match, 'Ledger put some of its payments somewhere else', c.kind);
    else if (!(c.limited ? matched : anyHit).has(c)) drop(c.match, 'no past payment matches it', c.kind);
    else kept.push(c);
  }

  // 4. Rules with the same text as one of yours are skipped.
  const yours = new Set(Object.values(s.rules).map((r) => r.match.trim().toLowerCase()));
  let already = 0;
  const create: Rule[] = [];
  for (const c of kept) {
    if (yours.has(c.match)) { already++; continue; }
    if (on) create.push({ id: randomId(), match: c.match, categoryId: c.catId });
  }
  return { create, dropped, already };
}

function planGoals(
  s: State,
  data: LedgerData,
  month: YearMonth,
  own: readonly string[] | undefined,
  on: boolean,
  paybacksOn: boolean,
): { create: Goal[]; skipped: string[]; borrowed: { goalId: ID; borrowed: NonNullable<Goal['borrowed']> }[]; dropped: LedgerDrop[] } {
  const create: Goal[] = [];
  const skipped: string[] = [];
  const dropped: LedgerDrop[] = [];
  const borrowed: { goalId: ID; borrowed: NonNullable<Goal['borrowed']> }[] = [];
  const yours = new Map<string, Goal>();
  for (const g of Object.values(s.goals)) if (!g.archived) yours.set(foldName(g.name), g);
  const running = (l: LedgerSaveLine) => !(l.end && l.end <= month);
  const amtAt = (l: LedgerSaveLine) => {
    let best: YearMonth | null = null;
    for (const m of l.amts.keys()) if (m <= month && (!best || m > best)) best = m;
    return best ? l.amts.get(best)! : 0;
  };
  /** Ledger destination → the goal here a pay-back goes onto. */
  const byDest = new Map<string, Goal>();
  const names = new Set<string>();
  for (const l of data.saveLines) {
    if (l.kind !== 'save' || !running(l)) continue;
    const name = cleanName(l.name, own) || 'Savings goal';
    const key = foldName(name);
    if (names.has(key)) continue;
    names.add(key);
    const mine = yours.get(key);
    if (mine) {
      skipped.push(name);
      if (!byDest.has(l.dest)) byDest.set(l.dest, mine);
      continue;
    }
    const target = toCents(l.target);
    if (target <= 0) {
      dropped.push({ what: name, why: 'Ledger goal with no target amount; add one in Savings' });
      continue;
    }
    const saved = Math.min(target, toCents(l.base));
    const targetMonth = l.by ? (l.by < month ? month : l.by) : addMonths(month, 12);
    const auto = !!(l.target > 0 && l.by && !l.fixed);
    const monthly = auto ? Math.ceil(Math.max(0, target - saved) / (diffMonths(month, targetMonth) + 1)) : toCents(amtAt(l));
    const g: Goal = { id: randomId(), name, target, saved, targetMonth, monthly };
    if (!byDest.has(l.dest)) byDest.set(l.dest, g);
    if (on) create.push(g);
  }
  if (paybacksOn) {
    const taken = new Set<ID>();
    for (const l of data.saveLines) {
      if (l.kind !== 'payback' || !running(l)) continue;
      const reason = cleanName(l.name, own) || 'Borrowed';
      const amount = Math.max(0, toCents(l.target) - toCents(l.base));
      if (amount <= 0) continue;
      const g = byDest.get(l.dest);
      const usable = !!g && (create.includes(g) || s.goals[g.id] === g);
      if (!g || !usable || taken.has(g.id) || g.borrowed) {
        dropped.push({ what: `Pay-back "${reason}"`, why: g && usable ? 'that goal already has a pay-back' : 'no goal for that account to put it on' });
        continue;
      }
      const start = l.start ?? month;
      const n = l.by && l.by >= start ? diffMonths(start, l.by) + 1 : 0;
      const monthly = n ? Math.ceil(amount / n) : toCents(amtAt(l));
      if (monthly <= 0) {
        dropped.push({ what: `Pay-back "${reason}"`, why: 'no monthly amount set' });
        continue;
      }
      taken.add(g.id);
      borrowed.push({ goalId: g.id, borrowed: { amount, monthly, reason, start } });
    }
  }
  return { create, skipped, borrowed, dropped };
}

// ------------------------------------------------------------------ commit

export interface LedgerResult {
  categories: number; budgets: number; rules: number; goals: number; accounts: number; txns: number; matched: number; pay: boolean;
  /** Transactions already here, still to check, that took Ledger's category. */
  filled: number;
  /** Transactions still to check that a rule now gives a category guess. */
  guessed: number;
}

/**
 * Save a plan in one batch. Rows already saved are skipped, so committing the same plan twice
 * (or a fresh plan of the same file) changes nothing.
 */
export async function commitLedgerImport(store: Store, plan: LedgerPlan): Promise<LedgerResult> {
  const o = plan.opts;
  const res: LedgerResult = { categories: 0, budgets: 0, rules: 0, goals: 0, accounts: 0, txns: 0, matched: 0, pay: false, filled: 0, guessed: 0 };
  await store.batch(async () => {
    const s = store.state();
    const catIds = new Set(Object.keys(s.categories));
    if (o.categories) {
      for (const c of plan.categories.create) {
        if (catIds.has(c.id)) continue;
        await store.put('categories', { ...c });
        catIds.add(c.id);
        res.categories++;
      }
      if (o.useLedgerBudgets) {
        for (const d of plan.categories.differ) {
          if (!s.categories[d.id] || s.categories[d.id].monthlyBudget === d.ledger) continue;
          await store.patch('categories', d.id, { monthlyBudget: d.ledger });
          res.budgets++;
        }
      }
    }
    if (o.rules) {
      const have = new Set(Object.values(s.rules).map((r) => r.match.trim().toLowerCase()));
      for (const r of plan.rules.create) {
        if (have.has(r.match) || !catIds.has(r.categoryId)) continue;
        await store.put('rules', { ...r });
        have.add(r.match);
        res.rules++;
      }
    }
    if (o.goals) {
      for (const g of plan.goals.create) {
        if (s.goals[g.id]) continue;
        await store.put('goals', { ...g });
        res.goals++;
      }
    }
    if (o.paybacks ?? o.goals) {
      for (const b of plan.goals.borrowed) {
        const g = store.state().goals[b.goalId];
        if (!g || g.borrowed) continue;
        await store.patch('goals', b.goalId, { borrowed: b.borrowed });
      }
    }
    if (o.transactions) {
      for (const a of plan.accounts.create) {
        if (s.accounts[a.id]) continue;
        await store.put('accounts', { ...a });
        res.accounts++;
      }
      for (const t of plan.txns.plan.fresh) {
        if (s.txns[t.id]) continue;
        const row: Record<string, unknown> & { id: ID } = { ...t };
        if (row.categoryId && !catIds.has(row.categoryId as ID)) row.categoryId = null;
        await store.put('txns', row);
        res.txns++;
      }
      for (const m of plan.txns.plan.matched) {
        if (store.state().txns[m.existing.id]?.importKey === m.merged.importKey) continue;
        await store.patch('txns', m.existing.id, { importKey: m.merged.importKey });
        res.matched++;
      }
      // The same bank rows imported here before (from a bank file) and still waiting in Review:
      // Ledger already sorted them, so take its category. Anything you checked yourself stays.
      const byKey = new Map<string, Txn>();
      for (const t of Object.values(store.state().txns)) if (t.importKey && !t.deleted) byKey.set(t.importKey, t);
      const ledgerRows = [...plan.txns.plan.duplicates, ...plan.txns.plan.matched.map((m) => m.incoming)];
      for (const d of ledgerRows) {
        const here = d.importKey ? byKey.get(d.importKey) : undefined;
        if (!here || here.reviewed || here.splits?.length || !d.reviewed || !d.categoryId || !catIds.has(d.categoryId)) continue;
        await store.patch('txns', here.id, { categoryId: d.categoryId, reviewed: true, ...(d.oneOff ? { oneOff: true } : {}) });
        res.filled++;
      }
    }
    // Rules that just came over also guess for transactions already waiting in Review.
    if (o.rules) {
      const now = store.state();
      for (const t of Object.values(now.txns)) {
        if (t.reviewed || t.deleted || t.categoryId || t.splits?.length) continue;
        const r = matchingRule(now, t.payee);
        if (!r) continue;
        await store.patch('txns', t.id, { categoryId: r.categoryId });
        res.guessed++;
      }
    }
    if (o.pay && plan.pay) {
      const cur = store.state().plan;
      const same = cur.monthlyPay === plan.pay.monthlyPay && JSON.stringify(cur.schedule ?? null) === JSON.stringify(plan.pay.schedule);
      if (!same) {
        await store.setPlan(plan.pay.patch);
        res.pay = true;
      }
    }
  });
  return res;
}

// ------------------------------------------------------------------ setup answers

export interface LedgerSetup {
  pay: { monthlyPay: Cents; payDays: number[]; schedule: PaySchedule; paycheck?: Cents } | null;
  bills: { name: string; amount: Cents; due: number }[];
  everyday: { name: string; amount: Cents }[];
  goals: { name: string; target: Cents; saved: Cents; month: YearMonth; monthly: Cents }[];
  accounts: { name: string; kind: AccountKind; balance: Cents; owed: boolean }[];
}

/**
 * Answers for the setup steps (pay, bills, everyday, goals, accounts) from a Ledger backup,
 * so the person checks each step instead of typing it. Uses the same plan as the Import
 * screen, against an empty budget.
 */
export async function ledgerSetup(empty: State, data: LedgerData, today: ISODate, ownerWords?: readonly string[]): Promise<LedgerSetup> {
  const plan = await planLedgerImport(empty, data, { today, ownerWords, categories: true, goals: true, rules: false });
  const p = plan.pay;
  const oneoffNames = new Set(data.cats.filter((c) => c.oneoff).map((c) => foldName(cleanName(c.name, ownerWords))));
  const oneoff = new Set(plan.categories.create.filter((c) => oneoffNames.has(foldName(c.name))).map((c) => c.id));
  return {
    pay: p ? { monthlyPay: p.monthlyPay, payDays: p.schedule.kind === 'monthlyDays' ? p.schedule.days : [15, 31], schedule: p.schedule, ...(p.patch.paycheck ? { paycheck: p.paycheck } : {}) } : null,
    bills: plan.categories.create.filter((c) => c.group === 'bills' && !c.endMonth).map((c) => ({ name: c.name, amount: c.monthlyBudget, due: c.dueDay ?? 1 })),
    // Only categories with a budget that aren't one-off; the rest come over after setup at $0.
    everyday: plan.categories.create
      .filter((c) => c.group === 'everyday' && !c.endMonth && c.monthlyBudget > 0 && !oneoff.has(c.id))
      .map((c) => ({ name: c.name, amount: c.monthlyBudget })),
    goals: plan.goals.create.map((g) => ({ name: g.name, target: g.target, saved: g.saved, month: g.targetMonth, monthly: g.monthly })),
    accounts: data.accounts.map((a) => {
      const bal = latestBalance(data, a);
      const kind = KIND_OF[a.type];
      return { name: cleanAccountName(a, ownerWords), kind, balance: Math.abs(bal?.cents ?? 0), owed: kind === 'credit' || (bal?.cents ?? 0) < 0 };
    }),
  };
}
