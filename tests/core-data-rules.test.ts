import { describe, expect, it } from 'vitest';
import { guessCategory, matchingRule, normalizePayee, suggestRuleAfter } from '../src/core/rules';
import { world } from './core-helpers';
import type { Rule, State } from '../src/core/types';

describe('normalizePayee edge cases', () => {
  it.each([
    // store numbers, card numbers, reference codes
    ['TIM HORTONS #2234', 'tim hortons'],
    ['TIM HORTONS 0457 TORONTO ON', 'tim hortons toronto'],
    ['Tim Hortons #0457 Toronto, ON', 'tim hortons toronto'],
    ['VISA ****1234', 'visa'],
    ['PAYMENT - CARD 4520 **** **** 1234', 'payment card'],
    ['AMZN Mktp CA*2K3LZ0', 'amzn mktp'],
    ['AMZN Mktp CA*9X8Y7Z', 'amzn mktp'],
    ['Amazon.com*MK1AB2CD3', 'amazon'],
    // casing and spacing
    ['tim hortons', 'tim hortons'],
    ['TiM   HoRtOnS', 'tim hortons'],
    ['\tLoblaws\n', 'loblaws'],
    // accents and letters NFKD can't split
    ['CAFÉ DÉPANNEUR', 'cafe depanneur'],
    ['Crème Brûlée Co.', 'creme brulee'],
    ['Straße Bäckerei', 'strasse backerei'],
    ['Œuf Ølstue', 'oeuf olstue'],
    ['Ｓｔａｒｂｕｃｋｓ', 'starbucks'], // full-width
    // apostrophes and ampersands
    ["McDonald's #4410", 'mcdonalds'],
    ['McDonald’s', 'mcdonalds'],
    ['A & W', 'a&w'],
    ['A&W #123', 'a&w'],
    // processor prefixes
    ['SQ *BLUE BOTTLE', 'blue bottle'],
    ['TST* The Keg', 'the keg'],
    ['PAYPAL *NETFLIX', 'netflix'],
    ['POS PURCHASE LOBLAWS 1001', 'loblaws'],
    ['PayPal', 'paypal'], // a prefix alone is the name
    ['SQ', 'sq'],
    // numbers that are part of a name
    ['7-ELEVEN #33', 'eleven'],
    // other scripts survive instead of collapsing to ""
    ['东方超市 123', '东方超市'],
    // nothing left
    ['#1234 ****', ''],
    ['', ''],
    // province only stripped when there's still a name + city left
    ['Shell ON', 'shell on'],
    // suffixes
    ['Rogers Communications Inc.', 'rogers communications'],
    ['Metro Ltée', 'metro'],
  ])('%j → %j', (raw, out) => expect(normalizePayee(raw)).toBe(out));

  it('same merchant, different store / card / code → same key', () => {
    const variants = ['TIM HORTONS #1234', 'Tim Hortons 99', 'TIM HORTONS*5521', 'tim hortons'];
    expect(new Set(variants.map(normalizePayee))).toEqual(new Set(['tim hortons']));
  });
});

const cats = [
  { id: 'eat', name: 'Eating out' },
  { id: 'groc', name: 'Groceries' },
  { id: 'subs', name: 'Subscriptions', group: 'bills' as const },
  { id: 'hidden', name: 'Hidden', archived: true },
];

describe('rules matching', () => {
  it('rule words match normalized payees on word boundaries', () => {
    const s = world({ categories: cats });
    s.rules.r = { id: 'r', match: 'Tim Hortons', categoryId: 'eat' };
    s.rules.u = { id: 'u', match: 'uber', categoryId: 'groc' };
    expect(guessCategory(s, 'TIM HORTONS #4401 TORONTO ON').categoryId).toBe('eat');
    expect(guessCategory(s, 'TIM  HORTONS').categoryId).toBe('eat'); // via normalized words
    expect(guessCategory(s, 'Uber Eats').categoryId).toBe('groc');
  });

  it('rules into hidden (archived) categories are skipped; history into them too', () => {
    const s = world({ categories: cats, txns: [{ payee: 'Zellers', categoryId: 'hidden' }, { payee: 'Zellers', categoryId: 'hidden' }] });
    s.rules.h = { id: 'h', match: 'zellers', categoryId: 'hidden' };
    expect(guessCategory(s, 'ZELLERS #9')).toEqual({ categoryId: null, reason: 'Pick one', source: 'none' });
  });

  it('ties are broken the same way on every device', () => {
    const s = world({ categories: cats });
    s.rules.b = { id: 'b', match: 'shop', categoryId: 'groc' };
    s.rules.a = { id: 'a', match: 'shop', categoryId: 'eat' };
    expect(matchingRule(s, 'The Shop')!.id).toBe('a');
  });

  it('history reflects a new txns table (no stale cache)', () => {
    const s = world({ categories: cats, txns: [{ id: 't1', payee: 'Bean Bar', categoryId: 'eat' }] });
    expect(guessCategory(s, 'BEAN BAR #2').categoryId).toBe('eat');
    const next: State = { ...s, txns: { ...s.txns, t2: { ...s.txns.t1, id: 't2', categoryId: 'groc' }, t3: { ...s.txns.t1, id: 't3', categoryId: 'groc' } } };
    expect(guessCategory(next, 'BEAN BAR #2')).toMatchObject({ categoryId: 'groc', reason: 'Same as your last 2 visits' });
  });
});

describe('suggestRuleAfter: no rule loops', () => {
  /** Simulate accepting a suggested rule the way Review does (put by id). */
  const accept = (s: State, r: NonNullable<ReturnType<typeof suggestRuleAfter>>) => ({ ...s, rules: { ...s.rules, [r.id]: r } });

  it('an existing rule with the same match is updated, not shadowed by a second rule', () => {
    const s = world({ categories: cats, txns: [{ payee: 'UBER EATS 1', categoryId: 'eat' }, { payee: 'Uber Eats 2', categoryId: 'eat' }] });
    s.rules.old = { id: 'old', match: 'uber eats', categoryId: 'groc' };
    const sug = suggestRuleAfter(s, 'Uber Eats 2', 'eat')!;
    expect(sug).toEqual({ id: 'old', match: 'uber eats', categoryId: 'eat' });
    const after = accept(s, sug);
    expect(guessCategory(after, 'UBER EATS 3').categoryId).toBe('eat');
    expect(suggestRuleAfter(after, 'Uber Eats 2', 'eat')).toBeNull();
  });

  it('a longer existing rule that would still win is updated', () => {
    const s = world({ categories: cats, txns: [{ payee: 'Uber Eats', categoryId: 'eat' }, { payee: 'Uber Eats', categoryId: 'eat' }] });
    s.rules.long = { id: 'long', match: 'uber eats toronto', categoryId: 'groc' };
    // "uber eats toronto" doesn't match "Uber Eats" — so a new rule is right here.
    expect(suggestRuleAfter(s, 'Uber Eats', 'eat')).toMatchObject({ match: 'uber eats', categoryId: 'eat' });
    const s2 = world({ categories: cats, txns: [{ payee: 'UBER* EATS PENDING', categoryId: 'eat' }, { payee: 'UBER* EATS PENDING', categoryId: 'eat' }] });
    s2.rules.long = { id: 'long', match: 'UBER* EATS PENDING', categoryId: 'groc' };
    const sug = suggestRuleAfter(s2, 'UBER* EATS PENDING', 'eat')!;
    expect(sug.id).toBe('long');
    expect(guessCategory(accept(s2, sug), 'UBER* EATS PENDING').categoryId).toBe('eat');
  });

  it('a broader existing rule is outranked by the new, longer one (others keep the broad rule)', () => {
    const s = world({ categories: cats, txns: [{ payee: 'Amazon Prime', categoryId: 'subs' }, { payee: 'AMAZON PRIME*X1', categoryId: 'subs' }] });
    s.rules.broad = { id: 'broad', match: 'amazon', categoryId: 'groc' };
    const sug = suggestRuleAfter(s, 'AMAZON PRIME*X1', 'subs')!;
    expect(sug.id).not.toBe('broad');
    expect(sug.match).toBe('amazon prime');
    const after = accept(s, sug);
    expect(guessCategory(after, 'AMAZON PRIME*Z9').categoryId).toBe('subs');
    expect(guessCategory(after, 'Amazon.ca').categoryId).toBe('groc');
    expect(suggestRuleAfter(after, 'AMAZON PRIME*X1', 'subs')).toBeNull();
  });

  it('property: accepting any suggestion makes the guess stick and stops further suggestions', () => {
    const payees = ['TIM HORTONS #1', 'Tim Hortons 22', 'UBER EATS', 'Uber', 'AMAZON.CA*AB1', 'Amazon Prime'];
    const ruleSets: Record<string, Rule>[] = [
      {},
      { a: { id: 'a', match: 'tim', categoryId: 'groc' } },
      { a: { id: 'a', match: 'tim hortons', categoryId: 'groc' } },
      { a: { id: 'a', match: 'uber', categoryId: 'subs' }, b: { id: 'b', match: 'uber eats', categoryId: 'groc' } },
      { a: { id: 'a', match: 'amazon', categoryId: 'groc' }, z: { id: 'z', match: 'amazon', categoryId: 'subs' } },
    ];
    for (const payee of payees) {
      for (const rules of ruleSets) {
        for (const target of ['eat', 'groc', 'subs']) {
          const s = world({ categories: cats, txns: [{ payee, categoryId: target }, { payee, categoryId: target }] });
          s.rules = { ...rules };
          const sug = suggestRuleAfter(s, payee, target);
          if (!sug) {
            expect(guessCategory(s, payee).categoryId).toBe(target);
            continue;
          }
          const after = accept(s, sug);
          expect(guessCategory(after, payee).categoryId).toBe(target);
          expect(suggestRuleAfter(after, payee, target)).toBeNull();
        }
      }
    }
  });

  it('never suggests a rule into a hidden or missing category', () => {
    const s = world({ categories: cats, txns: [{ payee: 'Zellers', categoryId: 'hidden' }, { payee: 'Zellers', categoryId: 'hidden' }] });
    expect(suggestRuleAfter(s, 'Zellers', 'hidden')).toBeNull();
    expect(suggestRuleAfter(s, 'Zellers', 'nope')).toBeNull();
    expect(suggestRuleAfter(s, '#1234', 'eat')).toBeNull();
  });
});
