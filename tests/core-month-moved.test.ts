import { describe, expect, it } from 'vitest';
import { EXAMPLE_TODAY, exampleOps } from '../src/core/example';
import { materialize } from '../src/core/store';
import { monthOverview, type MonthOverview } from '../src/core/overview';
import { randomWorld, world } from './core-helpers';

const T = '2026-12-18';
const base = (txns: Parameters<typeof world>[0]['txns']) =>
  world({
    accounts: [
      { id: 'chq', kind: 'chequing' },
      { id: 'sav', kind: 'savings' },
      { id: 'visa', kind: 'credit' },
    ],
    categories: [
      { id: 'food', name: 'Food', group: 'everyday', monthlyBudget: 50000 },
      { id: 'pay', name: 'Pay', group: 'income' },
      { id: 'xfer', name: 'Transfers', group: 'transfer' },
      { id: 'save', name: 'To savings', group: 'savings' },
    ],
    txns,
  });

/** Transfers: money out among the listed txns is the transfers total; every list is newest first, one entry per txn part. */
function expectMovedRows(o: MonthOverview) {
  const out = o.transferTxns.filter((t) => !t.noCategory && t.amount < 0).reduce((n, t) => n - t.amount, 0);
  expect(out).toBe(o.transfers);
  for (const xs of [o.savedTxns, o.transferTxns]) {
    for (let i = 1; i < xs.length; i++) expect(xs[i - 1].date >= xs[i].date).toBe(true);
    expect(new Set(xs.map((t) => `${t.id}|${t.amount}`)).size).toBe(xs.length);
    expect(xs.every((t) => t.date.startsWith(o.month))).toBe(true);
  }
}

describe('monthOverview: saved and transfers rows list their txns', () => {
  it('a card payment recorded on both sides is listed once per side, and counted once', () => {
    const o = monthOverview(
      base([
        { id: 'out', date: '2026-12-10', accountId: 'chq', amount: -50000, categoryId: 'xfer', payee: 'Card bill payment' },
        { id: 'in', date: '2026-12-11', accountId: 'visa', amount: 50000, categoryId: 'xfer', payee: 'Payment received' },
        { id: 'f', date: '2026-12-09', accountId: 'visa', amount: -4000, categoryId: 'food' },
      ]),
      '2026-12',
      T,
    );
    expect(o.transferTxns.map((t) => [t.id, t.amount])).toEqual([
      ['in', 50000],
      ['out', -50000],
    ]);
    expect(o.transfers).toBe(50000);
    expect(o.spent).toBe(4000);
    expect(o.moneyIn).toBe(0);
    expectMovedRows(o);
  });

  it('savings: both sides listed as recorded, saved counts the move once', () => {
    const o = monthOverview(
      base([
        { id: 'a', date: '2026-12-15', accountId: 'chq', amount: -40000, categoryId: 'save' },
        { id: 'b', date: '2026-12-16', accountId: 'sav', amount: 40000, categoryId: 'save' },
        { id: 'c', date: '2026-12-02', accountId: 'chq', amount: -10000, categoryId: 'save' },
      ]),
      '2026-12',
      T,
    );
    expect(o.savedTxns.map((t) => t.id)).toEqual(['b', 'a', 'c']);
    expect(o.saved).toBe(50000);
  });

  it('only one side recorded: the list adds up to saved', () => {
    const o = monthOverview(base([{ id: 'a', accountId: 'sav', amount: 30000, categoryId: 'save' }, { id: 'w', accountId: 'sav', amount: -5000, categoryId: 'save' }]), '2026-12', T);
    expect(o.savedTxns.reduce((n, t) => n + t.amount, 0)).toBe(o.saved);
  });

  it('split parts are listed on their own rows; card money in with no category is listed with transfers, never counted', () => {
    const o = monthOverview(
      base([
        { id: 's', accountId: 'chq', amount: -30000, payee: 'Mixed', splits: [{ categoryId: 'xfer', amount: -20000 }, { categoryId: 'food', amount: -10000 }] },
        { id: 'u', accountId: 'visa', amount: 7000, categoryId: null, payee: 'Payment' },
        { id: 'd', accountId: 'chq', amount: -9000, categoryId: 'xfer', deleted: true },
        { id: 'n', date: '2026-11-30', accountId: 'chq', amount: -9000, categoryId: 'xfer' },
      ]),
      '2026-12',
      T,
    );
    expect(o.transferTxns.map((t) => [t.id, t.amount, t.split, !!t.noCategory]).sort()).toEqual([
      ['s', -20000, true, false],
      ['u', 7000, false, true],
    ]);
    expect(o.transfers).toBe(20000);
    expect(o.spent).toBe(10000);
    expect(o.moneyIn).toBe(0);
    expectMovedRows(o);
  });

  it('adding the lists changes no total (example world and random worlds)', () => {
    const s = materialize(exampleOps('dev-a'));
    for (const m of ['2026-09', '2026-10', '2026-11', '2026-12']) expectMovedRows(monthOverview(s, m, EXAMPLE_TODAY));
    expect(monthOverview(s, '2026-12', EXAMPLE_TODAY).transferTxns.length + monthOverview(s, '2026-12', EXAMPLE_TODAY).savedTxns.length).toBeGreaterThan(0);
    for (let seed = 1; seed <= 60; seed++) expectMovedRows(monthOverview(randomWorld(seed, T), '2026-12', T));
  });

  it('a future month has empty lists', () => {
    expect(monthOverview(base([]), '2027-01', T)).toMatchObject({ savedTxns: [], transferTxns: [] });
  });
});
