// Quick logging helpers shared by the add sheet and "Can I afford it?" → "Log it".
// Pure: they read State and return plain values, so both screens pre-fill the same way.
import { accountBalances } from './money';
import { guessCategory } from './rules';
import type { Cents, ID, ISODate, State, Txn } from './types';

/** Default account to log spending against: the one used most recently for spending, else the first. */
export function defaultSpendAccount(s: State): ID | null {
  const active = accountBalances(s).map((a) => a.account);
  const ok = new Set(active.map((a) => a.id));
  let best: Txn | null = null;
  for (const t of Object.values(s.txns)) {
    if (t.deleted || t.amount >= 0 || !ok.has(t.accountId)) continue;
    if (!best || t.date > best.date) best = t;
  }
  return best?.accountId ?? active[0]?.id ?? null;
}

/** Recent payees for one direction of money, most recent first, case-insensitively unique. */
export function recentPayees(s: State, kind: 'spent' | 'got', max = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const list = Object.values(s.txns)
    .filter((t) => !t.deleted && (kind === 'spent' ? t.amount < 0 : t.amount > 0) && t.payee?.trim())
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  for (const t of list) {
    const k = t.payee.trim().toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t.payee.trim());
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The spending transaction "Log it" records after a "Can I afford it?" check: money out today,
 * on the default account, with the category guessed from the payee. Without a guess it stays
 * unreviewed so it shows up in Review to pick one. Returns null when it can't be logged.
 * `payee` must already be privacy-guarded by the caller.
 */
export function purchaseTxn(
  s: State,
  p: { id: ID; amount: Cents; payee: string; today: ISODate; accountId?: ID | null },
): Txn | null {
  const amount = Math.round(Math.abs(p.amount));
  const given = p.accountId ? s.accounts[p.accountId] : undefined;
  const accountId = given && !given.archived ? given.id : defaultSpendAccount(s);
  if (!amount || !accountId) return null;
  const payee = p.payee.trim();
  const categoryId = payee ? (guessCategory(s, payee, accountId, -amount).categoryId ?? null) : null;
  return {
    id: p.id,
    date: p.today,
    amount: -amount,
    payee: payee || 'Spending',
    accountId,
    categoryId,
    reviewed: categoryId !== null,
  };
}
