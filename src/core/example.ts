// Example data matching the design mockups: Friday Dec 18, 2026.
// monthSummary(exampleState, EXAMPLE_TODAY): safe to spend $508, everyday spent $1,182 (Fun $371),
// $2,996 of $3,600 spent (Hydro unpaid, due tomorrow), $200 over pace, 8 to review.
// Pay split $1,910 / $1,690 / $800 / $360 not planned. Dec 15 paycheck receipt: $955 / $845 /
// $400 (Emergency fund $200 · Lisbon $100 · Laptop $100) / $180, suggestion: $17 to New laptop.
import { formatHlc } from './hlc';
import type { Store } from './store';
import type { Account, Category, Goal, Op, Plan, Rule, Settings, Txn } from './types';

export const EXAMPLE_TODAY = '2026-12-18';

const $ = (dollars: number) => Math.round(dollars * 100);

const accounts: Account[] = [
  { id: 'ex-chq', name: 'Chequing', kind: 'chequing', openingBalance: $(2140), balanceDate: '2026-12-17', last4: '4821' },
  { id: 'ex-hisa', name: 'Savings (HISA)', kind: 'savings', openingBalance: $(3000), balanceDate: '2026-12-17' },
  { id: 'ex-tfsa', name: 'TFSA', kind: 'savings', openingBalance: $(2100), balanceDate: '2026-12-17' },
  { id: 'ex-visa', name: 'Visa', kind: 'credit', openingBalance: $(-612), balanceDate: '2026-12-17', last4: '9034' },
];

const cat = (id: string, name: string, group: Category['group'], budget: number, dueDay?: number): Category =>
  dueDay ? { id, name, group, monthlyBudget: $(budget), dueDay } : { id, name, group, monthlyBudget: $(budget) };

const categories: Category[] = [
  cat('ex-rent', 'Rent', 'bills', 1450, 1),
  cat('ex-insurance', 'Insurance', 'bills', 140, 3),
  cat('ex-phone', 'Phone', 'bills', 65, 5),
  cat('ex-internet', 'Internet', 'bills', 109, 10),
  cat('ex-subs', 'Subscriptions', 'bills', 50, 12),
  cat('ex-hydro', 'Hydro', 'bills', 96, 19),
  cat('ex-groceries', 'Groceries', 'everyday', 550),
  cat('ex-eating', 'Eating out', 'everyday', 220),
  cat('ex-transport', 'Transport', 'everyday', 180),
  cat('ex-shopping', 'Shopping', 'everyday', 150),
  cat('ex-health', 'Health', 'everyday', 90),
  cat('ex-fun', 'Fun', 'everyday', 500),
  cat('ex-pay', 'Paycheque', 'income', 0),
  cat('ex-tosavings', 'To savings', 'savings', 0),
  cat('ex-transfer', 'Transfers', 'transfer', 0),
];

const goals: Goal[] = [
  {
    id: 'ex-goal-emergency',
    name: 'Emergency fund',
    target: $(9000),
    saved: $(4200),
    targetMonth: '2027-12',
    // $400 a month goes in: $240 of new savings + the $160 tire pay-back (done in April).
    monthly: $(240),
    borrowed: { amount: $(640), monthly: $(160), reason: 'Car tires' },
  },
  { id: 'ex-goal-lisbon', name: 'Trip to Lisbon', target: $(2500), saved: $(900), targetMonth: '2027-08', monthly: $(200) },
  { id: 'ex-goal-laptop', name: 'New laptop', target: $(1400), saved: 0, targetMonth: '2027-06', monthly: $(200) },
];

const rules: Rule[] = [{ id: 'ex-rule-netflix', match: 'netflix', categoryId: 'ex-subs' }];

const plan: Plan = { monthlyPay: $(4760), payDays: [15, 31] };
const settings: Settings = { currency: 'CAD', locale: 'en-CA', weekStart: 1, onboarded: true };

// [date, payee, dollars, account, category, reviewed?]
type Row = [string, string, number, string, string | null, boolean?];
const rows: Row[] = [
  // History (reviewed) so guesses have something to go on.
  ['2026-11-15', 'Payroll deposit', 2380, 'ex-chq', 'ex-pay'],
  ['2026-11-30', 'Payroll deposit', 2380, 'ex-chq', 'ex-pay'],
  ['2026-11-04', 'Tim Hortons', -4.95, 'ex-visa', 'ex-eating'],
  ['2026-11-21', 'Tim Hortons', -6.2, 'ex-visa', 'ex-eating'],
  ['2026-11-08', 'Loblaws', -102.33, 'ex-visa', 'ex-groceries'],
  ['2026-11-12', 'Amazon.ca', -29.99, 'ex-visa', 'ex-shopping'],
  ['2026-11-17', 'Netflix', -16.49, 'ex-visa', 'ex-subs'],
  ['2026-11-02', 'Presto', -40, 'ex-chq', 'ex-transport'],
  ['2026-11-19', 'Shoppers Drug Mart', -22.4, 'ex-visa', 'ex-health'],
  ['2026-11-27', 'Cineplex', -31.5, 'ex-visa', 'ex-fun'],
  // Money moved to savings (Jul–Dec): 520, 610, 800, 450, 800, 400.
  ['2026-07-15', 'Transfer to savings', 520, 'ex-hisa', 'ex-tosavings'],
  ['2026-08-15', 'Transfer to savings', 610, 'ex-hisa', 'ex-tosavings'],
  ['2026-09-15', 'Transfer to savings', 800, 'ex-hisa', 'ex-tosavings'],
  ['2026-10-15', 'Transfer to savings', 450, 'ex-hisa', 'ex-tosavings'],
  ['2026-11-16', 'Transfer to savings', 800, 'ex-hisa', 'ex-tosavings'],
  ['2026-12-15', 'Transfer to savings', 400, 'ex-hisa', 'ex-tosavings'],
  // December bills: 1,814 paid (Hydro, $96 due the 19th, not yet).
  ['2026-12-01', 'Rent – Parkview Apartments', -1450, 'ex-chq', 'ex-rent'],
  ['2026-12-03', 'TD Insurance', -140, 'ex-chq', 'ex-insurance'],
  ['2026-12-05', 'Fido', -65, 'ex-visa', 'ex-phone'],
  ['2026-12-10', 'Rogers Internet', -109, 'ex-chq', 'ex-internet'],
  ['2026-12-08', 'Spotify', -11.99, 'ex-visa', 'ex-subs'],
  ['2026-12-12', 'Crave', -21.52, 'ex-visa', 'ex-subs'],
  // December pay
  ['2026-12-15', 'Payroll deposit', 2380, 'ex-chq', 'ex-pay'],
  ['2026-12-11', 'Visa payment', -540, 'ex-chq', 'ex-transfer'],
  ['2026-12-11', 'Payment – thank you', 540, 'ex-visa', 'ex-transfer'],
  // December everyday (reviewed)
  ['2026-12-02', 'No Frills', -112.35, 'ex-visa', 'ex-groceries'],
  ['2026-12-06', 'Loblaws', -94.1, 'ex-visa', 'ex-groceries'],
  ['2026-12-10', 'Farm Boy', -61.88, 'ex-visa', 'ex-groceries'],
  ['2026-12-13', 'No Frills', -55.27, 'ex-visa', 'ex-groceries'],
  ['2026-12-04', 'Pizzeria Libretto', -48.6, 'ex-visa', 'ex-eating'],
  ['2026-12-07', 'Tim Hortons', -5.42, 'ex-visa', 'ex-eating'],
  ['2026-12-09', 'Uber Eats', -37.95, 'ex-visa', 'ex-eating'],
  ['2026-12-12', 'Kinka Izakaya', -62.3, 'ex-visa', 'ex-eating'],
  ['2026-12-14', 'Tim Hortons', -7.1, 'ex-visa', 'ex-eating'],
  ['2026-12-16', 'Burrito Boyz', -34.78, 'ex-visa', 'ex-eating'],
  ['2026-12-01', 'Presto', -40, 'ex-chq', 'ex-transport'],
  ['2026-12-11', 'Petro-Canada', -44, 'ex-visa', 'ex-transport'],
  ['2026-12-08', 'Winners', -21.83, 'ex-visa', 'ex-shopping'],
  ['2026-12-05', 'Rexall', -19.75, 'ex-visa', 'ex-health'],
  ['2026-12-03', 'Ticketmaster', -186, 'ex-visa', 'ex-fun'],
  ['2026-12-09', 'Steam', -54.24, 'ex-visa', 'ex-fun'],
  ['2026-12-15', 'Bar Raval', -46.26, 'ex-visa', 'ex-fun'],
  // Dec 17 import: 8 to review (categories are the app's guesses).
  ['2026-12-17', 'Loblaws', -86.4, 'ex-visa', 'ex-groceries', false],
  ['2026-12-17', 'Tim Hortons', -6.85, 'ex-visa', 'ex-eating', false],
  ['2026-12-17', 'Amazon.ca', -42.17, 'ex-visa', 'ex-shopping', false],
  // Guessed as Fun (Budget mockup: Fun $371 of $500); no history, so Review says it's a fresh guess.
  ['2026-12-17', 'E-transfer to M. Ali', -60, 'ex-chq', 'ex-fun', false],
  ['2026-12-17', 'Netflix', -16.49, 'ex-visa', 'ex-subs', false],
  ['2026-12-17', 'Presto', -12, 'ex-chq', 'ex-transport', false],
  ['2026-12-17', 'Shoppers Drug Mart', -18.25, 'ex-visa', 'ex-health', false],
  ['2026-12-17', 'Cineplex', -24.5, 'ex-visa', 'ex-fun', false],
];

const txns: Txn[] = rows.map(([date, payee, dollars, accountId, categoryId, reviewed = true], i) => {
  const t: Txn = { id: `ex-t${String(i + 1).padStart(3, '0')}`, date, payee, amount: $(dollars), accountId, categoryId, reviewed };
  if (!reviewed) t.importKey = `example-import-${i}`;
  return t;
});

/** Ops that build the example world. Deterministic for a given device id. */
export function exampleOps(deviceId: string): Op[] {
  const base = Date.UTC(2026, 11, 17, 12, 0, 0);
  let n = 0;
  const op = (entity: Op['entity'], id: string, value: Record<string, unknown>): Op => ({
    hlc: formatHlc(base, n++),
    device: deviceId,
    entity,
    id,
    value,
  });
  const rowOp = <T extends { id: string }>(entity: Op['entity'], r: T) => {
    const { id, ...value } = r;
    return op(entity, id, value as Record<string, unknown>);
  };
  return [
    ...accounts.map((a) => rowOp('accounts', a)),
    ...categories.map((c) => rowOp('categories', c)),
    ...goals.map((g) => rowOp('goals', g)),
    ...rules.map((r) => rowOp('rules', r)),
    ...txns.map((t) => rowOp('txns', t)),
    op('plan', 'singleton', { ...plan }),
    op('settings', 'singleton', { ...settings }),
  ];
}

/** Load the example world into a store (as this device's own changes). */
export function loadExample(store: Store): Promise<void> {
  return store.applyRemote(exampleOps(store.deviceId));
}
