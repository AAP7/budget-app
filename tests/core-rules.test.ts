import { describe, expect, it } from 'vitest';
import { guessCategory, normalizePayee, suggestRuleAfter } from '../src/core/rules';
import { world } from './core-helpers';

describe('normalizePayee', () => {
  it.each([
    ['TIM HORTONS #1234', 'tim hortons'],
    ['Amazon.ca', 'amazon'],
    ['AMAZON.COM*AB12', 'amazon com ab'],
    ['Shoppers Drug Mart 0822', 'shoppers drug mart'],
    ['Acme Widgets Inc.', 'acme widgets'],
    ['  Café   Olé  ', 'cafe ole'],
    ['SQ *BLUE BOTTLE', 'sq blue bottle'],
    ['1234', ''],
  ])('%s → %s', (raw, out) => expect(normalizePayee(raw)).toBe(out));
});

const cats = [
  { id: 'eat', name: 'Eating out' },
  { id: 'groc', name: 'Groceries' },
  { id: 'subs', name: 'Subscriptions', group: 'bills' as const },
  { id: 'old', name: 'Old', mergedInto: 'eat' },
];

describe('guessCategory', () => {
  it('rule first, then history, else Pick one', () => {
    const s = world({
      categories: cats,
      txns: [
        { payee: 'TIM HORTONS #12', categoryId: 'eat' },
        { payee: 'Tim Hortons 99', categoryId: 'eat' },
        { payee: 'Tim Hortons', categoryId: 'groc' },
        { payee: 'Tim Hortons', categoryId: 'groc', reviewed: false }, // unreviewed doesn't teach
        { payee: 'Tim Hortons', categoryId: 'groc', oneOff: true }, // one-off doesn't teach
        { payee: 'Corner Store', categoryId: 'old' }, // merged category resolves
      ],
    });
    s.rules.r1 = { id: 'r1', match: 'Netflix', categoryId: 'subs' };
    expect(guessCategory(s, 'NETFLIX.COM 866')).toEqual({ categoryId: 'subs', reason: 'Your rule', source: 'rule' });
    expect(guessCategory(s, 'Tim Hortons #4401')).toEqual({ categoryId: 'eat', reason: 'Same as your last 2 visits', source: 'history' });
    expect(guessCategory(s, 'Corner Store')).toMatchObject({ categoryId: 'eat', reason: 'Same as your last visit' });
    expect(guessCategory(s, 'Somewhere new')).toEqual({ categoryId: null, reason: 'Pick one', source: 'none' });
  });

  it('longest rule wins; rules to deleted categories are ignored', () => {
    const s = world({ categories: cats });
    s.rules.a = { id: 'a', match: 'amazon', categoryId: 'groc' };
    s.rules.b = { id: 'b', match: 'amazon prime', categoryId: 'subs' };
    s.rules.c = { id: 'c', match: 'uber', categoryId: 'gone' };
    expect(guessCategory(s, 'AMAZON PRIME*X1').categoryId).toBe('subs');
    expect(guessCategory(s, 'Amazon.ca').categoryId).toBe('groc');
    expect(guessCategory(s, 'Uber Eats').categoryId).toBeNull();
  });
});

describe('suggestRuleAfter', () => {
  it('offers a rule after 2 picks of the same category, not before, not when a rule covers it', () => {
    const one = world({ categories: cats, txns: [{ payee: 'Uber Eats 1', categoryId: 'eat' }] });
    expect(suggestRuleAfter(one, 'Uber Eats 1', 'eat')).toBeNull();
    const two = world({ categories: cats, txns: [{ payee: 'Uber Eats 1', categoryId: 'eat' }, { payee: 'UBER EATS 2', categoryId: 'eat' }] });
    expect(suggestRuleAfter(two, 'UBER EATS 2', 'eat')).toMatchObject({ match: 'uber eats', categoryId: 'eat' });
    two.rules.x = { id: 'x', match: 'uber eats', categoryId: 'eat' };
    expect(suggestRuleAfter(two, 'UBER EATS 2', 'eat')).toBeNull();
  });
});
