import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { emptyState, materialize, openStore } from '../src/core/store';
import { exampleOps } from '../src/core/example';
import { createClock, formatHlc } from '../src/core/hlc';
import type { Op } from '../src/core/types';

let dbn = 0;
const name = () => `test-${++dbn}-${Math.random()}`;

/** Seeded PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}
function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

describe('hlc', () => {
  it('is monotonic even when the wall clock goes backwards', () => {
    let t = 1000;
    const c = createClock(() => t);
    const a = c.tick();
    t = 500;
    const b = c.tick();
    expect(b > a).toBe(true);
    c.receive(formatHlc(9000, 3));
    expect(c.tick()).toBe(formatHlc(9000, 4));
    t = 10000;
    expect(c.tick()).toBe(formatHlc(10000, 0));
  });
});

describe('materialize', () => {
  it('empty', () => {
    expect(materialize([])).toEqual(emptyState());
  });

  it('field-level last writer wins, ties by device', () => {
    const ops: Op[] = [
      { hlc: formatHlc(1, 0), device: 'a', entity: 'goals', id: 'g', value: { name: 'Trip', saved: 100, target: 500, targetMonth: '2027-08' } },
      { hlc: formatHlc(2, 0), device: 'a', entity: 'goals', id: 'g', value: { saved: 200 } },
      { hlc: formatHlc(2, 0), device: 'b', entity: 'goals', id: 'g', value: { saved: 300 } },
      { hlc: formatHlc(1, 5), device: 'b', entity: 'goals', id: 'g', value: { name: 'Lisbon' } },
    ];
    expect(materialize(ops).goals.g).toEqual({ id: 'g', name: 'Lisbon', saved: 300, target: 500, targetMonth: '2027-08', monthly: 0 });
  });

  it('deletes drop rows; later undelete brings them back', () => {
    const ops: Op[] = [
      { hlc: formatHlc(1, 0), device: 'a', entity: 'rules', id: 'r', value: { match: 'x', categoryId: 'c' } },
      { hlc: formatHlc(2, 0), device: 'a', entity: 'rules', id: 'r', value: { deleted: true } },
    ];
    expect(materialize(ops).rules.r).toBeUndefined();
    ops.push({ hlc: formatHlc(3, 0), device: 'b', entity: 'rules', id: 'r', value: { deleted: false } });
    expect(materialize(ops).rules.r).toEqual({ id: 'r', match: 'x', categoryId: 'c' });
  });

  it('plan/settings merge onto defaults; null clears a field; txn categoryId stays null', () => {
    const s = materialize([
      { hlc: formatHlc(1, 0), device: 'a', entity: 'plan', id: 'singleton', value: { monthlyPay: 100 } },
      { hlc: formatHlc(1, 0), device: 'a', entity: 'goals', id: 'g', value: { name: 'x', targetMonth: '2027-01', borrowed: { amount: 1, monthly: 1, reason: '' } } },
      { hlc: formatHlc(2, 0), device: 'a', entity: 'goals', id: 'g', value: { borrowed: null } },
      { hlc: formatHlc(1, 0), device: 'a', entity: 'txns', id: 't', value: { amount: -5, date: '2026-12-01', categoryId: null } },
    ]);
    expect(s.plan).toEqual({ monthlyPay: 100, payDays: [15, 31] });
    expect(s.settings.locale).toBe('en-CA');
    expect('borrowed' in s.goals.g).toBe(false);
    expect(s.txns.t.categoryId).toBeNull();
  });

  it('ignores invalid ops and prototype keys', () => {
    const s = materialize([
      { hlc: 'nope', device: 'a', entity: 'goals', id: 'g', value: { name: 'x' } },
      { hlc: formatHlc(1, 0), device: 'a', entity: 'hax' as never, id: 'g', value: {} },
      JSON.parse(`{"hlc":"${formatHlc(1, 0)}","device":"a","entity":"goals","id":"h","value":{"__proto__":{"polluted":1},"name":"ok","targetMonth":"2027-01"}}`),
    ]);
    expect(Object.keys(s.goals)).toEqual(['h']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(s.goals.h)).toBe(Object.prototype);
  });

  it('property: shuffled + duplicated ops give the same state', () => {
    // Example world plus conflicting edits from two devices.
    const ops = [...exampleOps('dev-a')];
    const r = rng(42);
    const ids = ['ex-t045', 'ex-t046', 'ex-goal-laptop', 'ex-eating'];
    for (let i = 0; i < 200; i++) {
      const id = ids[Math.floor(r() * ids.length)];
      const entity = id.startsWith('ex-t') ? 'txns' : id.startsWith('ex-goal') ? 'goals' : 'categories';
      const value =
        entity === 'txns'
          ? r() < 0.1
            ? { deleted: r() < 0.5 }
            : { reviewed: r() < 0.5, note: `n${i}` }
          : entity === 'goals'
            ? { saved: Math.floor(r() * 1000) }
            : { monthlyBudget: Math.floor(r() * 50000) };
      ops.push({ hlc: formatHlc(Date.UTC(2026, 11, 18) + Math.floor(r() * 50), Math.floor(r() * 3)), device: r() < 0.5 ? 'dev-a' : 'dev-b', entity, id, value });
    }
    // Canonical JSON (sorted keys): key order is not meaningful, values are.
    const canon = (v: unknown): string =>
      JSON.stringify(v, (_k, x) =>
        x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
      );
    const expected = canon(materialize(ops));
    for (let k = 0; k < 25; k++) {
      const dupes = ops.filter(() => r() < 0.3);
      const mixed = shuffle([...ops, ...dupes], r);
      expect(canon(materialize(mixed))).toBe(expected);
    }
  });
});

describe('store', () => {
  it('writes, persists and reopens', async () => {
    const dbName = name();
    const a = await openStore({ dbName, deviceId: 'dev-a' });
    let calls = 0;
    a.subscribe(() => calls++);
    expect(calls).toBe(1);
    await a.put('goals', { id: 'g1', name: 'Trip', target: 1000, saved: 0, targetMonth: '2027-08', monthly: 100 });
    await a.patch('goals', 'g1', { saved: 50 });
    await a.setPlan({ monthlyPay: 476000 });
    expect(a.state().goals.g1.saved).toBe(50);
    expect(calls).toBe(4);
    a.close();
    const b = await openStore({ dbName, deviceId: 'ignored' });
    expect(b.deviceId).toBe('dev-a');
    expect(b.state().goals.g1).toMatchObject({ name: 'Trip', saved: 50 });
    expect(b.state().plan.monthlyPay).toBe(476000);
    expect(b.opCount()).toBe(3);
    b.close();
  });

  it('new state object on change, untouched tables keep identity', async () => {
    const st = await openStore({ dbName: name() });
    const s0 = st.state();
    await st.put('rules', { id: 'r', match: 'x', categoryId: 'c' });
    const s1 = st.state();
    expect(s1).not.toBe(s0);
    expect(s1.rules).not.toBe(s0.rules);
    expect(s1.goals).toBe(s0.goals);
    await st.remove('rules', 'r');
    expect(st.state().rules.r).toBeUndefined();
    st.close();
  });

  it('batch notifies once', async () => {
    const st = await openStore({ dbName: name() });
    let calls = 0;
    st.subscribe(() => calls++);
    await st.batch(async () => {
      await st.put('rules', { id: 'a', match: 'a', categoryId: 'c' });
      await st.batch(async () => {
        await st.put('rules', { id: 'b', match: 'b', categoryId: 'c' });
      });
    });
    expect(calls).toBe(2);
    expect(Object.keys(st.state().rules).sort()).toEqual(['a', 'b']);
    st.close();
  });

  it('sync hooks: localOpsSince, applyRemote idempotent, local edits sort after remote', async () => {
    const a = await openStore({ dbName: name(), deviceId: 'dev-a', now: () => 1000 });
    const b = await openStore({ dbName: name(), deviceId: 'dev-b', now: () => 10 });
    await a.put('goals', { id: 'g', name: 'A', saved: 1, targetMonth: '2027-01' });
    const first = await a.localOpsSince(0);
    expect(first.ops).toHaveLength(1);
    await b.applyRemote(first.ops);
    await b.applyRemote(first.ops); // idempotent
    expect(b.opCount()).toBe(1);
    // b's wall clock is behind, but its next edit must still win (HLC received a's time).
    await b.patch('goals', 'g', { name: 'B' });
    const fromB = await b.localOpsSince(0);
    expect(fromB.ops.map((o) => o.device)).toEqual(['dev-b']); // only own ops
    await a.applyRemote(fromB.ops);
    expect(a.state().goals.g.name).toBe('B');
    expect((await a.localOpsSince(first.seq)).ops).toHaveLength(0);
    await a.patch('goals', 'g', { saved: 2 });
    const next = await a.localOpsSince(first.seq);
    expect(next.ops).toHaveLength(1);
    expect(next.seq).toBeGreaterThan(first.seq);
    a.close();
    b.close();
  });

  it('remote ops that fail to save are applied on a retry, not skipped as already seen', async () => {
    const a = await openStore({ dbName: name(), deviceId: 'dev-a' });
    const ops = exampleOps('dev-x');
    const addOps = a.db.addOps;
    a.db.addOps = async () => {
      throw new Error('QuotaExceededError');
    };
    await expect(a.applyRemote(ops)).rejects.toThrow(/Quota/);
    expect(a.opCount()).toBe(0);
    a.db.addOps = addOps;
    await a.applyRemote(ops);
    expect(a.state()).toEqual(materialize(ops));
    expect(a.opCount()).toBeGreaterThan(0);
    expect((await a.db.allOps()).length).toBe(a.opCount());
    a.close();
  });

  it('exportAll / replaceAll round trip', async () => {
    const a = await openStore({ dbName: name(), deviceId: 'dev-a' });
    await a.applyRemote(exampleOps('dev-x'));
    const all = await a.exportAll();
    const b = await openStore({ dbName: name(), deviceId: 'dev-b' });
    await b.put('rules', { id: 'gone', match: 'q', categoryId: 'c' });
    await b.replaceAll(all);
    expect(b.state()).toEqual(a.state());
    expect(b.state().rules.gone).toBeUndefined();
    a.close();
    b.close();
  });

  it('encrypts everything at rest when given a key', async () => {
    const dbName = name();
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const st = await openStore({ dbName, deviceId: 'dev-secret', key });
    await st.put('txns', { id: 't1', payee: 'Loblaws SECRET', amount: -8640, date: '2026-12-17', accountId: 'a', categoryId: null, reviewed: false });
    st.close();

    // Read raw IndexedDB contents: nothing readable.
    const raw = await new Promise<string>((resolve, reject) => {
      const r = indexedDB.open(dbName);
      r.onsuccess = () => {
        const db = r.result;
        const tx = db.transaction(['ops', 'kv'], 'readonly');
        const out: unknown[] = [];
        const a = tx.objectStore('ops').getAll();
        const b = tx.objectStore('kv').getAll();
        a.onsuccess = () => out.push(a.result);
        b.onsuccess = () => out.push(b.result);
        tx.oncomplete = () => {
          db.close();
          resolve(JSON.stringify(out));
        };
      };
      r.onerror = () => reject(r.error);
    });
    expect(raw).not.toContain('SECRET');
    expect(raw).not.toContain('Loblaws');
    expect(raw).not.toContain('dev-secret');
    expect(raw).toContain('"iv"');

    const again = await openStore({ dbName, key });
    expect(again.state().txns.t1.payee).toBe('Loblaws SECRET');
    again.close();

    const wrong = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await expect(openStore({ dbName, key: wrong })).rejects.toThrow();
  });
});
