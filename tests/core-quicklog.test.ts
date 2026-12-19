import { describe, expect, it } from 'vitest';
import { affordCheck } from '../src/core/afford';
import { defaultSpendAccount, purchaseTxn, recentPayees } from '../src/core/quicklog';
import { world } from './core-helpers';

// Small synthetic world: fake payees and amounts only.
const base = () =>
  world({
    accounts: [
      { id: 'chq', name: 'Everyday', kind: 'chequing', openingBalance: 200000 },
      { id: 'card', name: 'Card', kind: 'credit', openingBalance: 0 },
      { id: 'old', name: 'Old', kind: 'chequing', archived: true },
    ],
    categories: [
      { id: 'food', name: 'Food', group: 'everyday', monthlyBudget: 40000 },
      { id: 'fun', name: 'Fun', group: 'everyday', monthlyBudget: 10000 },
    ],
    txns: [
      { id: 't1', date: '2026-12-02', amount: -1200, payee: 'Corner Cafe', accountId: 'chq', categoryId: 'fun' },
      { id: 't2', date: '2026-12-05', amount: -5400, payee: 'Green Grocer', accountId: 'card', categoryId: 'food' },
      { id: 't3', date: '2026-12-06', amount: -800, payee: 'corner cafe ', accountId: 'card', categoryId: 'fun' },
      { id: 't4', date: '2026-12-07', amount: 150000, payee: 'Acme Payroll', accountId: 'chq', categoryId: null },
      { id: 't5', date: '2026-12-09', amount: -999, payee: 'Gone Shop', accountId: 'chq', categoryId: 'fun', deleted: true },
    ],
    monthlyPay: 300000,
  });

describe('quick logging helpers', () => {
  it('default account is the one used most recently for spending, ignoring deleted and archived', () => {
    expect(defaultSpendAccount(base())).toBe('card');
    const s = base();
    s.txns.t6 = { id: 't6', date: '2026-12-10', amount: -100, payee: 'x', accountId: 'old', categoryId: null, reviewed: true };
    expect(defaultSpendAccount(s)).toBe('card');
    expect(defaultSpendAccount(world({ accounts: [{ id: 'a' }] }))).toBe('a');
    expect(defaultSpendAccount(world({}))).toBeNull();
  });

  it('recent payees: newest first, unique ignoring case, no deleted, per direction', () => {
    expect(recentPayees(base(), 'spent')).toEqual(['corner cafe', 'Green Grocer']);
    expect(recentPayees(base(), 'got')).toEqual(['Acme Payroll']);
    expect(recentPayees(base(), 'spent', 1)).toEqual(['corner cafe']);
  });

  it('builds the purchase from an afford result: money out today, default account, guessed category', () => {
    const s = base();
    const r = affordCheck(s, '2026-12-18', 2500);
    const t = purchaseTxn(s, { id: 'n1', amount: r.amount, payee: '  Corner Cafe ', today: '2026-12-18' });
    expect(t).toEqual({
      id: 'n1', date: '2026-12-18', amount: -2500, payee: 'Corner Cafe', accountId: 'card', categoryId: 'fun', reviewed: true,
    });
  });

  it('without a payee or a guess it is saved as Spending and left for review', () => {
    const t = purchaseTxn(base(), { id: 'n2', amount: 1999, payee: '', today: '2026-12-18' });
    expect(t).toMatchObject({ amount: -1999, payee: 'Spending', categoryId: null, reviewed: false, accountId: 'card' });
    const u = purchaseTxn(base(), { id: 'n3', amount: 1999, payee: 'Brand New Place', today: '2026-12-18' });
    expect(u).toMatchObject({ payee: 'Brand New Place', categoryId: null, reviewed: false });
  });

  it('respects a chosen account unless it is archived or unknown; amounts are positive whole cents', () => {
    const s = base();
    expect(purchaseTxn(s, { id: 'a', amount: 1000, payee: '', today: '2026-12-18', accountId: 'chq' })?.accountId).toBe('chq');
    expect(purchaseTxn(s, { id: 'b', amount: 1000, payee: '', today: '2026-12-18', accountId: 'old' })?.accountId).toBe('card');
    expect(purchaseTxn(s, { id: 'c', amount: 1000, payee: '', today: '2026-12-18', accountId: 'nope' })?.accountId).toBe('card');
    expect(purchaseTxn(s, { id: 'd', amount: -1234.4, payee: '', today: '2026-12-18' })?.amount).toBe(-1234);
  });

  it('returns null when there is nothing to log or no account', () => {
    expect(purchaseTxn(base(), { id: 'z', amount: 0, payee: 'x', today: '2026-12-18' })).toBeNull();
    expect(purchaseTxn(world({}), { id: 'z', amount: 500, payee: 'x', today: '2026-12-18' })).toBeNull();
  });
});
