// Auto-categorise: your rules first, then what you picked for the same payee before.
import { resolveCategory } from './money';
import { randomId } from './ids';
import type { ID, Rule, State } from './types';

const SUFFIXES = new Set(['inc', 'ltd', 'ca', 'com', 'co', 'corp', 'llc', 'limited', 'ltee']);
/** Card-processor / point-of-sale prefixes banks put before the real merchant name. */
const PREFIXES = new Set(['sq', 'tst', 'sp', 'pos', 'ipos', 'opos', 'pp', 'paypal', 'purchase']);
/** Canadian province / territory codes banks append after the city. */
const PROVINCES = new Set(['on', 'qc', 'bc', 'ab', 'mb', 'sk', 'ns', 'nb', 'nl', 'pe', 'yt', 'nt', 'nu']);
/** Letters NFKD doesn't split into a base letter + accent. */
const FOLD: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

const cache = new Map<string, string>();

/**
 * "TIM HORTONS #1234 TORONTO ON" → "tim hortons toronto", "Amazon.ca" → "amazon",
 * "SQ *BLUE BOTTLE" → "blue bottle", "VISA ****1234" → "visa".
 * Lowercase, fold accents, drop any word containing a digit (store numbers, card numbers,
 * reference codes), keep letters of any script, join apostrophes ("McDonald’s" → "mcdonalds"),
 * drop processor prefixes (sq, tst, pos …), a trailing province code and company suffixes
 * (inc, ltd, ca, com …). Used for matching only; import keys use import.ts `keyPayee`.
 */
export function normalizePayee(payee: string): string {
  const hit = cache.get(payee);
  if (hit !== undefined) return hit;
  const words = payee
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '') // accents
    .replace(/[ßæœøłđðþı]/g, (c) => FOLD[c])
    .replace(/['’‘`´]/g, '') // apostrophes join: mcdonald's → mcdonalds
    .replace(/\s*&\s*/g, '&') // "A & W" = "A&W"
    .split(/[^\p{L}\p{N}&]+/u) // any other punctuation separates words: amazon.ca, 7-eleven
    .filter((w) => w && !/\p{N}/u.test(w) && /\p{L}/u.test(w));
  while (words.length > 1 && PREFIXES.has(words[0])) words.shift();
  if (words.length > 2 && PROVINCES.has(words[words.length - 1])) words.pop();
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  const out = words.join(' ');
  if (cache.size > 5000) cache.clear();
  cache.set(payee, out);
  return out;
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
  if (payee.toLowerCase().includes(m)) return true;
  // Also match on normalized words, so "Tim Hortons" catches "TIM HORTONS #1234".
  const nm = normalizePayee(m);
  return !!nm && ` ${norm} `.includes(` ${nm} `);
}

/** A category that can receive new transactions: exists, not merged away, not hidden. */
function usableCategory(s: State, id: ID | null | undefined) {
  const c = resolveCategory(s, id);
  return c && !c.archived ? c : null;
}

/** Order rules: longest match first, then id (stable and the same on every device). */
const ruleOrder = (a: Rule, b: Rule) => b.match.trim().length - a.match.trim().length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The rule that applies to a payee (longest match wins), or null. Rules into hidden categories are skipped. */
export function matchingRule(s: State, payee: string): Rule | null {
  const norm = normalizePayee(payee);
  const live = Object.values(s.rules)
    .filter((r) => usableCategory(s, r.categoryId) && ruleMatches(r, payee, norm))
    .sort(ruleOrder);
  return live[0] ?? null;
}

interface PayeeVisit {
  categoryId: ID | null;
  date: string;
}

/** normalized payee → reviewed visits, built once per txns table (tables are replaced, never mutated). */
const historyIndex = new WeakMap<State['txns'], Map<string, PayeeVisit[]>>();

function payeeHistory(s: State): Map<string, PayeeVisit[]> {
  let idx = historyIndex.get(s.txns);
  if (!idx) {
    idx = new Map();
    for (const t of Object.values(s.txns)) {
      if (!t.reviewed || t.oneOff || t.deleted || t.splits?.length) continue;
      const norm = normalizePayee(t.payee);
      if (!norm) continue;
      let list = idx.get(norm);
      if (!list) idx.set(norm, (list = []));
      list.push({ categoryId: t.categoryId, date: t.date });
    }
    historyIndex.set(s.txns, idx);
  }
  return idx;
}

export function guessCategory(s: State, payee: string): CategoryGuess {
  const rule = matchingRule(s, payee);
  if (rule) return { categoryId: usableCategory(s, rule.categoryId)!.id, reason: 'Your rule', source: 'rule' };

  const norm = normalizePayee(payee);
  if (norm) {
    const counts = new Map<ID, { n: number; last: string }>();
    for (const v of payeeHistory(s).get(norm) ?? []) {
      const c = usableCategory(s, v.categoryId);
      if (!c) continue;
      const cur = counts.get(c.id) ?? { n: 0, last: '' };
      counts.set(c.id, { n: cur.n + 1, last: v.date > cur.last ? v.date : cur.last });
    }
    const best = [...counts.entries()].sort(
      (a, b) => b[1].n - a[1].n || (a[1].last < b[1].last ? 1 : a[1].last > b[1].last ? -1 : a[0] < b[0] ? -1 : 1),
    )[0];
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
  const target = usableCategory(s, categoryId)?.id;
  if (!target) return null;
  const existing = matchingRule(s, payee);
  if (existing && usableCategory(s, existing.categoryId)?.id === target) return null;
  let n = 0;
  for (const v of payeeHistory(s).get(norm) ?? []) if (resolveCategory(s, v.categoryId)?.id === target) n++;
  if (n < 2) return null;
  const fresh: Rule = { id: randomId(), match: norm, categoryId: target };
  // No loops: if the existing rule would still win over the new one (same or longer match),
  // saving a second rule would change nothing and we'd offer it again next time. Offer to
  // update the existing rule instead (same id), which is guaranteed to take effect.
  if (existing && existing.match.trim().length >= fresh.match.length) return { ...existing, categoryId: target };
  return fresh;
}
