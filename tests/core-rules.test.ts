import { describe, expect, it } from 'vitest';
import { guessCategory, normalizePayee, ruleOfferAfterEdit, safeRuleText, suggestRuleAfter } from '../src/core/rules';
import { world } from './core-helpers';

describe('normalizePayee', () => {
  it.each([
    ['TIM HORTONS #1234', 'tim hortons'],
    ['Amazon.ca', 'amazon'],
    ['AMAZON.COM*AB12', 'amazon'],
    ['Shoppers Drug Mart 0822', 'shoppers drug mart'],
    ['Acme Widgets Inc.', 'acme widgets'],
    ['  Café   Olé  ', 'cafe ole'],
    ['SQ *BLUE BOTTLE', 'blue bottle'],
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

describe('"Always do this" on the edit screen (ruleOfferAfterEdit) and its privacy guards', () => {
  const two = (payee: string, cat = 'groc') => world({ categories: cats, txns: [{ payee, categoryId: cat }] });

  it('offers a rule once the category was changed by hand (one time is enough)', () => {
    const s = two('UBER EATS 22');
    expect(ruleOfferAfterEdit(s, { payee: 'UBER EATS 22', categoryId: 'eat' }, { payee: 'UBER EATS 22', categoryId: 'groc' })).toMatchObject({
      match: 'uber eats',
      categoryId: 'groc',
    });
  });

  it('no offer when the category did not change, was cleared, or the txn is split', () => {
    const s = two('Uber Eats');
    expect(ruleOfferAfterEdit(s, { payee: 'Uber Eats', categoryId: 'groc' }, { payee: 'Uber Eats', categoryId: 'groc' })).toBeNull();
    // A merged-away category is the same category.
    const m = two('Uber Eats', 'eat');
    expect(ruleOfferAfterEdit(m, { payee: 'Uber Eats', categoryId: 'old' }, { payee: 'Uber Eats', categoryId: 'eat' })).toBeNull();
    expect(ruleOfferAfterEdit(s, { payee: 'Uber Eats', categoryId: 'eat' }, { payee: 'Uber Eats', categoryId: null })).toBeNull();
    const splits = [{ categoryId: 'groc', amount: -100 }, { categoryId: 'eat', amount: -100 }];
    expect(ruleOfferAfterEdit(s, { payee: 'Uber Eats', categoryId: null, splits }, { payee: 'Uber Eats', categoryId: 'groc' })).toBeNull();
    expect(ruleOfferAfterEdit(s, { payee: 'Uber Eats', categoryId: 'eat' }, { payee: 'Uber Eats', categoryId: null, splits })).toBeNull();
  });

  it('no offer when a rule already does it', () => {
    const s = two('Uber Eats');
    s.rules.r = { id: 'r', match: 'uber eats', categoryId: 'groc' };
    expect(ruleOfferAfterEdit(s, { payee: 'Uber Eats', categoryId: 'eat' }, { payee: 'Uber Eats', categoryId: 'groc' })).toBeNull();
  });

  it('never offers rule text with a name, one of your words, digits or an email', () => {
    const edit = (payee: string, own?: string[]) =>
      ruleOfferAfterEdit(two(payee), { payee, categoryId: 'eat' }, { payee, categoryId: 'groc' }, own);
    expect(edit('E-TRANSFER John Smith')).toBeNull();
    expect(edit('Jane Doe Bakery', ['Jane'])).toBeNull();
    expect(edit('Doe Bakery', ['Jane'])).toMatchObject({ match: 'doe bakery' });
    for (const p of ['Uber Eats', 'Corner shop', 'Netflix']) expect(edit(p)).not.toBeNull();
    expect(safeRuleText('pay jane@example.com')).toBe(false);
    expect(safeRuleText('store 1234')).toBe(false);
    expect(safeRuleText('ab')).toBe(false);
    expect(safeRuleText('tim hortons')).toBe(true);
  });

  it('Review keeps needing two picks, and gets the same guards', () => {
    const s = world({ categories: cats, txns: [{ payee: 'Jane Doe Bakery', categoryId: 'eat' }, { payee: 'Jane Doe Bakery', categoryId: 'eat' }] });
    expect(suggestRuleAfter(s, 'Jane Doe Bakery', 'eat')).toMatchObject({ match: 'jane doe bakery' });
    expect(suggestRuleAfter(s, 'Jane Doe Bakery', 'eat', { ownerWords: ['Jane'] })).toBeNull();
  });
});
