// Auto-categorise: your rules first, then what you picked for the same payee before.
import { resolveCategory } from './money';
import { randomId } from './ids';
import type { ID, Rule, State } from './types';

const SUFFIXES = new Set(['inc', 'ltd', 'ca', 'com', 'co', 'corp', 'llc']);

/**
 * "TIM HORTONS #1234" → "tim hortons", "Amazon.ca" → "amazon".
 * Lowercase, strip digits / # / *, punctuation to spaces, collapse spaces, drop trailing
 * company suffixes (inc, ltd, ca, com, …).
 */
export function normalizePayee(payee: string): string {
  const words = payee
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // accents
    .replace(/[0-9#*]/g, ' ')
    .replace(/[^a-z\s&'-]/g, ' ')
    .replace(/['-]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}

export interface CategoryGuess {
  categoryId: ID | null;
  /** "Your rule", "Same as your last 3 visits", "Same as your last visit", or "Pick one". */
  reason: string;
  source: 'rule' | 'history' | 'none';
}

function ruleMatches(rule: Rule, payee: string, norm: string): boolean {
  const m = rule.match.trim().toLowerCase();
  if (!m) return false;
  return payee.toLowerCase().includes(m) || (!!normalizePayee(m) && norm.includes(normalizePayee(m)));
}

/** The rule that applies to a payee (longest match wins), or null. */
export function matchingRule(s: State, payee: string): Rule | null {
  const norm = normalizePayee(payee);
  const live = Object.values(s.rules)
    .filter((r) => resolveCategory(s, r.categoryId) && ruleMatches(r, payee, norm))
    .sort((a, b) => b.match.length - a.match.length || a.id.localeCompare(b.id));
  return live[0] ?? null;
}

export function guessCategory(s: State, payee: string): CategoryGuess {
  const rule = matchingRule(s, payee);
  if (rule) return { categoryId: resolveCategory(s, rule.categoryId)!.id, reason: 'Your rule', source: 'rule' };

  const norm = normalizePayee(payee);
  if (norm) {
    const counts = new Map<ID, { n: number; last: string }>();
    for (const t of Object.values(s.txns)) {
      if (!t.reviewed || t.oneOff || t.deleted || t.splits?.length) continue;
      if (normalizePayee(t.payee) !== norm) continue;
      const c = resolveCategory(s, t.categoryId);
      if (!c) continue;
      const cur = counts.get(c.id) ?? { n: 0, last: '' };
      counts.set(c.id, { n: cur.n + 1, last: t.date > cur.last ? t.date : cur.last });
    }
    const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || (a[1].last < b[1].last ? 1 : -1))[0];
    if (best) {
      const n = best[1].n;
      return {
        categoryId: best[0],
        reason: n === 1 ? 'Same as your last visit' : `Same as your last ${n} visits`,
        source: 'history',
      };
    }
  }
  return { categoryId: null, reason: 'Pick one', source: 'none' };
}

/**
 * Call after the person sets a category in Review. Once they've put this payee in the same
 * category at least twice (and no rule covers it yet), returns a Rule to offer:
 * "Always put Tim Hortons in Eating out?". Returns null otherwise. The rule is not saved.
 */
export function suggestRuleAfter(s: State, payee: string, categoryId: ID): Rule | null {
  const norm = normalizePayee(payee);
  if (!norm) return null;
  const existing = matchingRule(s, payee);
  if (existing && resolveCategory(s, existing.categoryId)?.id === resolveCategory(s, categoryId)?.id) return null;
  const target = resolveCategory(s, categoryId)?.id;
  if (!target) return null;
  let n = 0;
  for (const t of Object.values(s.txns)) {
    if (t.reviewed && !t.deleted && normalizePayee(t.payee) === norm && resolveCategory(s, t.categoryId)?.id === target) n++;
  }
  return n >= 2 ? { id: randomId(), match: norm, categoryId: target } : null;
}
