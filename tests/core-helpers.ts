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
