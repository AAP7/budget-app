// Auto-categorise: your rules first, then what you picked for the same payee before.
import { resolveCategory } from './money';
import { randomId } from './ids';
import { guardTyped, scrubDetailed } from './privacy';
import type { ID, Rule, State, Txn } from './types';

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
  source: 'rule' | 'history' | 'builtin' | 'none';
}

const SHORT_WORD = /^[\p{L}\p{N}]{1,4}$/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;
/** Two characters join into one word: letter next to letter, or digit next to digit. */
const joins = (a: string, b: string) => (LETTER.test(a) && LETTER.test(b)) || (DIGIT.test(a) && DIGIT.test(b));

/**
 * Does rule text `match` (trimmed, lowercase) catch a payee? A substring of the payee, or whole
 * normalized words, so "Tim Hortons" catches "TIM HORTONS #1234". A short word (4 letters or
 * digits or fewer) only matches a whole word: "bus" catches "Metro Bus" but not "Business", and
 * a store number glued on doesn't count, so "esso" still catches "ESSO1234".
 */
export function ruleTextMatches(match: string, payeeLower: string, norm: string, matchNorm?: string): boolean {
  if (!match) return false;
  if (SHORT_WORD.test(match)) {
    for (let i = payeeLower.indexOf(match); i >= 0; i = payeeLower.indexOf(match, i + 1)) {
      if (!joins(payeeLower[i - 1] ?? '', match[0]) && !joins(payeeLower[i + match.length] ?? '', match[match.length - 1])) return true;
    }
  } else if (payeeLower.includes(match)) return true;
  const nm = matchNorm ?? normalizePayee(match);
  return !!nm && ` ${norm} `.includes(` ${nm} `);
}

function ruleMatches(rule: Rule, payee: string, norm: string): boolean {
  return ruleTextMatches(rule.match.trim().toLowerCase(), payee.toLowerCase(), norm);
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

/**
 * Built-in rules (from the owner's earlier Ledger app, Scotiabank wording), matched on the cleaned
 * description. They stop money moving between your own accounts being counted twice: a card
 * payment leaves chequing AND arrives on the card, but the spending already happened on the card.
 * Each needs the account it came from; `side` limits it to bank accounts or to cards.
 */
interface BuiltinRule { test: (d: string) => boolean; side: 'bank' | 'card' | 'any'; group: 'transfer' | 'income'; dir?: 'in' | 'out'; reason: string }
const has = (...xs: string[]) => (d: string) => xs.some((x) => d.includes(x));
const CARD_PAYMENT = 'Looks like a credit card payment';
const MOVE = 'Looks like a move between your accounts';
export const BUILTIN_RULES: readonly BuiltinRule[] = [
  // Chequing side of a card payment.
  { test: has('card bill payment', 'credit card/loc pay', 'credit card payment', 'visa payment', 'mastercard payment', 'amex payment', 'mb-cash advance'), side: 'bank', group: 'transfer', reason: CARD_PAYMENT },
  { test: (d) => /^pc to\b/.test(d), side: 'bank', group: 'transfer', reason: CARD_PAYMENT },
  // Card side of the same payment (the bank's "payment from" is cleaned to "Payment received").
  { test: has('payment from', 'payment received', 'payment - thank you', 'payment thank you', 'paiement - merci', 'paiement merci', 'scotiabank transit', 'cash advance to chequing'), side: 'card', group: 'transfer', reason: CARD_PAYMENT },
  // Between your own bank accounts, and investments.
  { test: (d) => /^(transfer|transfer in|transfer out|customer transfer|mb-transfer)\b/.test(d), side: 'bank', group: 'transfer', reason: MOVE },
  { test: has('wealthsimple'), side: 'any', group: 'transfer', reason: 'Looks like money moved to investments' },
  // Pay.
  { test: has('payroll'), side: 'bank', group: 'income', dir: 'in', reason: 'Looks like your pay' },
];

/** The built-in rule for this description, or null. Needs the account to know bank vs card. */
export function builtinGuess(s: State, payee: string, accountId?: ID, amount?: number): CategoryGuess | null {
  const acct = accountId ? s.accounts[accountId] : undefined;
  if (!acct) return null;
  const side = acct.kind === 'credit' ? 'card' : 'bank';
  const d = String(payee ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!d) return null;
  for (const r of BUILTIN_RULES) {
    if (r.side !== 'any' && r.side !== side) continue;
    if (r.dir === 'in' && !(Number(amount) > 0)) continue;
    if (r.dir === 'out' && !(Number(amount) < 0)) continue;
    if (!r.test(d)) continue;
    const cat = Object.values(s.categories)
      .filter((c) => c.group === r.group && !c.archived && !c.mergedInto)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    if (cat) return { categoryId: cat.id, reason: r.reason, source: 'builtin' };
  }
  return null;
}

/**
 * Your rules win, then your history, then the built-in rules (only when the account is known,
 * e.g. on import), then nothing.
 */
export function guessCategory(s: State, payee: string, accountId?: ID, amount?: number): CategoryGuess {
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
  return builtinGuess(s, payee, accountId, amount) ?? { categoryId: null, reason: 'Pick one', source: 'none' };
}

/**
 * Rule text that is safe to store: no digits or @, nothing the typed-text guard or the import
 * scrub would take out (owner words, names, codes, emails), and at least 3 characters. The same
 * checks Ledger rules go through on import.
 */
export function safeRuleText(match: string, ownerWords?: readonly string[]): boolean {
  const m = String(match ?? '').trim();
  if (m.length < 3 || /[\p{Nd}@]/u.test(m)) return false;
  if (guardTyped(m, ownerWords) !== m) return false;
  return Object.keys(scrubDetailed(m, { ownerWords }).removed).length === 0;
}

export interface RuleOfferOptions {
  /** The person's "words to always remove": a rule whose text holds one is never offered. */
  ownerWords?: readonly string[];
  /** How many times this payee must already be in the category (this one included). Default 2. */
  minTimes?: number;
}

/**
 * Call after the person sets a category in Review (or changes one on the edit screen). Once
 * they've put this payee in the same category at least twice (and no rule covers it yet),
 * returns a Rule to offer: "Always put Tim Hortons in Eating out?". Returns null otherwise, and
 * when the rule text would hold a name, a number, an email or one of the person's own words.
 * The rule is not saved.
 */
export function suggestRuleAfter(s: State, payee: string, categoryId: ID, opts: RuleOfferOptions = {}): Rule | null {
  const norm = normalizePayee(payee);
  if (!norm) return null;
  const target = usableCategory(s, categoryId)?.id;
  if (!target) return null;
  const existing = matchingRule(s, payee);
  if (existing && usableCategory(s, existing.categoryId)?.id === target) return null;
  let n = 0;
  for (const v of payeeHistory(s).get(norm) ?? []) if (resolveCategory(s, v.categoryId)?.id === target) n++;
  if (n < Math.max(1, opts.minTimes ?? 2)) return null;
  const fresh: Rule = { id: randomId(), match: norm, categoryId: target };
  // No loops: if the existing rule would still win over the new one (same or longer match),
  // saving a second rule would change nothing and we'd offer it again next time. Offer to
  // update the existing rule instead (same id), which is guaranteed to take effect.
  if (existing && existing.match.trim().length >= fresh.match.length) return { ...existing, categoryId: target };
  return safeRuleText(fresh.match, opts.ownerWords) ? fresh : null;
}

/** What the edit screen saved: the txn before and after. Only the fields the offer looks at. */
type EditedTxn = Pick<Txn, 'payee' | 'categoryId'> & { splits?: Txn['splits'] };

/**
 * After an edit on the Month screen's edit sheet: the "Always do this" rule to offer, or null.
 * Only when the category was changed by hand, the txn is not split (before or after), and the
 * new category is a real one. An edit is a deliberate correction, so one time is enough
 * (`minTimes` 1); everything else, privacy checks included, is the same as Review's offer.
 * Call with the state after the edit was saved.
 */
export function ruleOfferAfterEdit(s: State, before: EditedTxn, after: EditedTxn, ownerWords?: readonly string[]): Rule | null {
  if (before.splits?.length || after.splits?.length || !after.categoryId) return null;
  const was = resolveCategory(s, before.categoryId)?.id ?? null;
  const now = resolveCategory(s, after.categoryId)?.id ?? null;
  if (!now || was === now) return null;
  return suggestRuleAfter(s, after.payee, now, { ownerWords, minTimes: 1 });
}
