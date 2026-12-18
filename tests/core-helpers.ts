// Small builders for hand-made States in core tests (not a test file itself).
import { emptyState } from '../src/core/store';
import type { Account, Category, Goal, State, Txn } from '../src/core/types';

export function world(parts: {
  categories?: Partial<Category>[];
  txns?: Partial<Txn>[];
  goals?: Partial<Goal>[];
  accounts?: Partial<Account>[];
  monthlyPay?: number;
  payDays?: number[];
}): State {
  const s = emptyState();
  s.plan = { monthlyPay: parts.monthlyPay ?? 0, payDays: parts.payDays ?? [15, 31] };
  parts.categories?.forEach((c, i) => {
    const id = c.id ?? `c${i}`;
    s.categories[id] = { id, name: id, group: 'everyday', monthlyBudget: 0, ...c } as Category;
  });
  parts.txns?.forEach((t, i) => {
    const id = t.id ?? `t${i}`;
    s.txns[id] = { id, date: '2026-12-01', amount: 0, payee: 'x', accountId: 'chq', categoryId: null, reviewed: true, ...t } as Txn;
  });
  parts.goals?.forEach((g, i) => {
    const id = g.id ?? `g${i}`;
    s.goals[id] = { id, name: id, target: 0, saved: 0, targetMonth: '2027-12', monthly: 0, ...g } as Goal;
  });
  parts.accounts?.forEach((a, i) => {
    const id = a.id ?? `a${i}`;
    s.accounts[id] = { id, name: id, kind: 'chequing', openingBalance: 0, balanceDate: '2026-12-01', ...a } as Account;
  });
  return s;
}

/** Small deterministic PRNG (mulberry32) so property tests are reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)];
  return { next, int, pick };
}

/**
 * A random but well-formed world around `today`'s month: bills, everyday categories,
 * goals (some with pay-backs), a chequing account and a mix of txns (refunds, splits,
 * uncategorised, transfers, income, other months, deleted).
 */
export function randomWorld(seed: number, today: string): State {
  const r = rng(seed);
  const ym = today.slice(0, 7);
  const dim = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
  const day = () => `${ym}-${String(r.int(1, dim)).padStart(2, '0')}`;
  const categories: Partial<Category>[] = [];
  const nb = r.int(0, 5);
  for (let i = 0; i < nb; i++) categories.push({ id: `b${i}`, group: 'bills', monthlyBudget: r.int(0, 200000), dueDay: r.int(1, 31) });
  const ne = r.int(0, 6);
  for (let i = 0; i < ne; i++) categories.push({ id: `e${i}`, group: 'everyday', monthlyBudget: r.int(0, 80000) });
  categories.push({ id: 'inc', group: 'income' }, { id: 'xfer', group: 'transfer' }, { id: 'sav', group: 'savings' });
  const spendable = categories.filter((c) => c.group === 'bills' || c.group === 'everyday').map((c) => c.id as string);
  const txns: Partial<Txn>[] = [];
  const nt = r.int(0, 40);
  for (let i = 0; i < nt; i++) {
    const kind = r.int(0, 9);
    const amount = -r.int(1, 30000);
    if (kind <= 5 && spendable.length) txns.push({ date: day(), amount, categoryId: r.pick(spendable) });
    else if (kind === 6) txns.push({ date: day(), amount: r.int(1, 5000), categoryId: spendable.length ? r.pick(spendable) : null }); // refund
    else if (kind === 7) txns.push({ date: day(), amount, categoryId: null, reviewed: false });
    else if (kind === 8) txns.push({ date: day(), amount: r.int(1, 300000), categoryId: r.pick(['inc', 'xfer', 'sav']) });
    else txns.push({ date: r.pick([`${ym}-01`, '1999-01-01']), amount, categoryId: spendable[0] ?? null, deleted: r.next() < 0.5 });
  }
  const goals: Partial<Goal>[] = [];
  const ng = r.int(0, 4);
  for (let i = 0; i < ng; i++) {
    const borrowed = r.next() < 0.3 ? { amount: r.int(0, 100000), monthly: r.int(0, 20000), reason: 'x' } : undefined;
    goals.push({ name: r.pick(['Emergency fund', 'Trip', 'Car', 'Laptop']) + i, target: r.int(0, 1000000), saved: r.int(0, 500000), monthly: r.int(0, 50000), targetMonth: `${2026 + r.int(0, 3)}-${String(r.int(1, 12)).padStart(2, '0')}`, borrowed });
  }
  const payDays = r.pick([[15, 31], [1], [1, 15], [14, 28], [10, 20, 30], [30, 31]]);
  return world({
    categories,
    txns,
    goals,
    accounts: [{ id: 'chq', openingBalance: r.int(-50000, 500000), balanceDate: `${ym}-01` }],
    monthlyPay: r.pick([0, r.int(100000, 900000)]),
    payDays,
  });
}
