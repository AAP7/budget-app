import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { activeInMonth, createSpread, planSpread, stateForMonth } from '../src/core/spread';
import { monthSummary } from '../src/core/money';
import { openStore } from '../src/core/store';
import { world } from './core-helpers';

describe('activeInMonth', () => {
  it('start and end months are inclusive; absent means open-ended', () => {
    const c = { startMonth: '2027-01', endMonth: '2027-03' };
    expect(['2026-12', '2027-01', '2027-02', '2027-03', '2027-04'].map((m) => activeInMonth(c, m))).toEqual([false, true, true, true, false]);
    expect(activeInMonth(c, '2027-03-31')).toBe(true); // a date works too
    expect(activeInMonth({}, '1999-01')).toBe(true);
    expect(activeInMonth({ endMonth: '2026-12' }, '2027-01')).toBe(false);
  });
});

describe('planSpread', () => {
  it('a bill of ceil(total / months) a month, ending after the last payment', () => {
    const p = planSpread({ name: 'New phone', total: 90001, months: 3, startMonth: '2026-12', dueDay: 18 }, 'id1');
    expect(p.category).toEqual({ id: 'id1', name: 'New phone (3 payments)', group: 'bills', monthlyBudget: 30001, dueDay: 18, startMonth: '2026-12', endMonth: '2027-02' });
    expect(p.endMonth).toBe('2027-02');
    expect(planSpread({ name: ' ', total: 100, months: 1, startMonth: '2027-11' }).category).toMatchObject({ name: 'Purchase', endMonth: '2027-11', dueDay: 1 });
    expect(planSpread({ name: 'x', total: 100, months: 3, startMonth: '2027-11' }).endMonth).toBe('2028-01');
  });

  it('takes a rounded monthly amount (e.g. whole dollars from afford) if it covers the total', () => {
    expect(planSpread({ name: 'x', total: 90000, months: 3, startMonth: '2027-01', monthly: 30000 }).category.monthlyBudget).toBe(30000);
    expect(() => planSpread({ name: 'x', total: 90000, months: 3, startMonth: '2027-01', monthly: 29999 })).toThrow(RangeError);
  });

  it.each([
    [{ total: 0 }],
    [{ total: -5 }],
    [{ total: 1.5 }],
    [{ months: 0 }],
    [{ months: 61 }],
    [{ months: 2.5 }],
    [{ startMonth: '2027-13' }],
    [{ startMonth: 'soon' }],
  ])('rejects bad input %o', (bad) => {
    expect(() => planSpread({ name: 'x', total: 100, months: 3, startMonth: '2027-01', ...bad })).toThrow(RangeError);
  });
});

describe('stateForMonth', () => {
  const s = world({
    categories: [
      { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 150000, dueDay: 1 },
      { id: 'phone', name: 'Phone (3 payments)', group: 'bills', monthlyBudget: 30000, dueDay: 5, startMonth: '2027-01', endMonth: '2027-03' },
      { id: 'food', name: 'Food', group: 'everyday', monthlyBudget: 60000 },
    ],
    txns: [{ id: 'p1', date: '2026-12-02', amount: -30000, categoryId: 'phone' }],
  });

  it('returns the same object when nothing is out of range', () => {
    expect(stateForMonth(s, '2027-02')).toBe(s);
  });

  it('marks out-of-range categories archived without touching the original', () => {
    const dec = stateForMonth(s, '2026-12');
    expect(dec).not.toBe(s);
    expect(dec.categories.phone.archived).toBe(true);
    expect(s.categories.phone.archived).toBeUndefined();
    expect(dec.categories.rent).toBe(s.categories.rent);
    expect(dec.txns).toBe(s.txns);
  });

  it('with money.ts: the temporary bill counts in its months only, and its payments still count as bills', () => {
    const inside = monthSummary(stateForMonth(s, '2027-02'), '2027-02-10');
    expect(inside.billsPlanned).toBe(180000);
    const after = monthSummary(stateForMonth(s, '2027-04'), '2027-04-10');
    expect(after.billsPlanned).toBe(150000);
    expect(after.bills.map((b) => b.category.id)).toEqual(['rent']);
    // A payment made before the spread starts is still bill money, never everyday spending.
    const before = monthSummary(stateForMonth(s, '2026-12'), '2026-12-18');
    expect(before.billsPlanned).toBe(150000);
    expect(before.billsPaid).toBe(30000);
    expect(before.everydaySpent).toBe(0);
  });
});

describe('createSpread', () => {
  it('stores the bill (synced like any category) and undo removes it', async () => {
    const store = await openStore({ dbName: `spread-${Math.random()}` });
    const sp = await createSpread(store, { name: 'Headphones', total: 26000, months: 3, startMonth: '2027-01', monthly: 8700, dueDay: 18 });
    const c = store.state().categories[sp.category.id];
    expect(c).toEqual(sp.category);
    expect(c).toMatchObject({ group: 'bills', monthlyBudget: 8700, startMonth: '2027-01', endMonth: '2027-03' });
    await sp.undo();
    expect(store.state().categories[sp.category.id]).toBeUndefined();
    await expect(createSpread(store, { name: 'x', total: 0, months: 3, startMonth: '2027-01' })).rejects.toThrow(RangeError);
    expect(Object.keys(store.state().categories)).toHaveLength(0);
    store.close();
  });
});
