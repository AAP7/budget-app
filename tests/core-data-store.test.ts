import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { canonicalJSON, emptyState, isValidOp, materialize, openStore, validField } from '../src/core/store';
import { createClock, formatHlc, isHlc } from '../src/core/hlc';
import { openDB } from '../src/core/db';
import type { Entity, Op } from '../src/core/types';

let dbn = 0;
const name = () => `data-${++dbn}-${Math.random()}`;

/** Seeded PRNG (mulberry32) so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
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
const pick = <T>(xs: T[], r: () => number) => xs[Math.floor(r() * xs.length)];

/** Random ops over a small id space: conflicts, deletes, undeletes, importKeys, junk values. */
function randomOps(r: () => number, n: number): Op[] {
  const ops: Op[] = [];
  const devices = ['dev-a', 'dev-b', 'dev-c'];
  for (let i = 0; i < n; i++) {
    const entity = pick<Entity>(['txns', 'txns', 'txns', 'categories', 'goals', 'settings', 'plan'], r);
    const id = entity === 'plan' || entity === 'settings' ? 'singleton' : `${entity}-${Math.floor(r() * 4)}`;
    let value: Record<string, unknown>;
    const roll = r();
    if (entity === 'txns') {
      value =
        roll < 0.15
          ? { deleted: r() < 0.6 }
          : roll < 0.3
            ? { importKey: pick(['k1', 'k2', 'k3', null], r) }
            : roll < 0.35
              ? { amount: pick(['oops', NaN, null, { x: 1 }], r) } // junk / clears
              : { date: `2026-12-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`, amount: -Math.floor(r() * 9000), payee: pick(['Tim', 'Loblaws', 'Café Olé'], r) };
    } else if (entity === 'categories') {
      value = roll < 0.1 ? { deleted: r() < 0.5 } : { name: pick(['Food', 'Phone'], r), group: pick(['everyday', 'bills', 'nope'], r), monthlyBudget: Math.floor(r() * 50000) };
    } else if (entity === 'goals') {
      value = { name: 'Trip', targetMonth: pick(['2027-01', '2027-13', '2027-06'], r), saved: Math.floor(r() * 1000) };
    } else if (entity === 'plan') {
      value = { monthlyPay: pick([100, 200, 'x'], r), payDays: pick([[15, 31], [1], [0], 'no'], r) };
    } else {
      value = { weekStart: pick([0, 1, 9], r), csvMappings: pick([{ a: { date: 0, payee: 1, amount: 2, hasHeader: true } }, 'bad', null], r) };
    }
    ops.push({
      // Many collisions on purpose: same ms, same counter, different devices.
      hlc: formatHlc(1_800_000_000_000 + Math.floor(r() * 20), Math.floor(r() * 3)),
      device: pick(devices, r),
      entity,
      id,
      value,
    });
  }
  return ops;
}

describe('hlc', () => {
  it('same millisecond: strictly increasing via the counter', () => {
    const c = createClock(() => 5000);
    const seen = Array.from({ length: 1000 }, () => c.tick());
    for (let i = 1; i < seen.length; i++) expect(seen[i] > seen[i - 1]).toBe(true);
  });

  it('counter overflow borrows the next millisecond instead of breaking the format', () => {
    const c = createClock(() => 1000);
    c.receive(formatHlc(1000, 999_999));
    const t = c.tick();
    expect(isHlc(t)).toBe(true);
    expect(t).toBe(formatHlc(1001, 0));
    expect(c.tick() > t).toBe(true);
  });

  it('skew: a remote clock far ahead is followed; a broken local clock never goes backwards', () => {
    let wall = 1000;
    const c = createClock(() => wall);
    c.receive(formatHlc(9_000_000, 7));
    const a = c.tick();
    expect(a).toBe(formatHlc(9_000_000, 8));
    wall = NaN;
    const b = c.tick();
    wall = -50;
    const d = c.tick();
    expect(isHlc(b) && isHlc(d)).toBe(true);
    expect(b > a && d > b).toBe(true);
    // Garbage remote timestamps are ignored.
    c.receive('999');
    c.receive(formatHlc(1, 0));
    expect(c.tick() > d).toBe(true);
  });

  it('a store keeps its clock ahead of everything in its log after reopening', async () => {
    const dbName = name();
    const a = await openStore({ dbName, deviceId: 'a', now: () => 50_000 });
    await a.applyRemote([{ hlc: formatHlc(90_000, 3), device: 'b', entity: 'rules', id: 'r', value: { match: 'x', categoryId: 'c' } }]);
    a.close();
    const again = await openStore({ dbName, now: () => 10 }); // clock went way back
    await again.patch('rules', 'r', { match: 'y' });
    expect(again.state().rules.r.match).toBe('y');
    const own = await again.localOpsSince(0);
    expect(own.ops[0].hlc > formatHlc(90_000, 3)).toBe(true);
    again.close();
  });
});

describe('materialize: order-independent and idempotent (seeded random permutations)', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i', (seed) => {
    const r = rng(seed);
    const ops = randomOps(r, 300);
    const expected = canonicalJSON(materialize(ops));
    for (let k = 0; k < 20; k++) {
      const dupes = ops.filter(() => r() < 0.3);
      expect(canonicalJSON(materialize(shuffle([...ops, ...dupes], r)))).toBe(expected);
    }
    // Idempotent: applying the log twice changes nothing.
    expect(canonicalJSON(materialize([...ops, ...ops]))).toBe(expected);
  });

  it('the store, fed the same ops in random chunks and order, ends at the same state', async () => {
    for (const seed of [11, 12, 13]) {
      const r = rng(seed);
      const ops = randomOps(r, 200);
      const expected = canonicalJSON(materialize(ops));
      const st = await openStore({ dbName: name(), deviceId: 'local' });
      const mixed = shuffle([...ops, ...ops.filter(() => r() < 0.2)], r);
      while (mixed.length) await st.applyRemote(mixed.splice(0, 1 + Math.floor(r() * 30)));
      expect(canonicalJSON(st.state())).toBe(expected);
      st.close();
    }
  });

  it('two ops with the same (hlc, device, id) but different values resolve the same in any order', async () => {
    const x: Op = { hlc: formatHlc(5, 0), device: 'd', entity: 'rules', id: 'r', value: { match: 'aaa', categoryId: 'c' } };
    const y: Op = { ...x, value: { match: 'zzz', categoryId: 'c' } };
    expect(materialize([x, y]).rules.r.match).toBe(materialize([y, x]).rules.r.match);
    const s1 = await openStore({ dbName: name() });
    const s2 = await openStore({ dbName: name() });
    await s1.applyRemote([x]);
    await s1.applyRemote([y]);
    await s2.applyRemote([y]);
    await s2.applyRemote([x]);
    expect(s1.state().rules.r).toEqual(s2.state().rules.r);
    s1.close();
    s2.close();
  });
});

describe('invalid input is rejected, never crashes', () => {
  const H = (n: number) => formatHlc(n, 0);

  it('isValidOp rejects junk shapes', () => {
    for (const bad of [null, 1, 'x', [], {}, { hlc: H(1), device: '', entity: 'txns', id: 't', value: {} }, { hlc: H(1), device: 'd', entity: 'txns', id: '', value: {} }, { hlc: H(1), device: 'd', entity: 'txns', id: 't', value: [] }, { hlc: H(1), device: 'd', entity: 'txns', id: 't', value: null }]) {
      expect(isValidOp(bad)).toBe(false);
    }
    expect(() => materialize([null, 3, 'x', { value: 1 }] as unknown as Op[])).not.toThrow();
  });

  it('wrongly typed fields are ignored and the previous good value stays', () => {
    const s = materialize([
      { hlc: H(1), device: 'a', entity: 'txns', id: 't', value: { date: '2026-12-01', amount: -500, payee: 'Tim', accountId: 'a', reviewed: true } },
      { hlc: H(2), device: 'a', entity: 'txns', id: 't', value: { amount: 'lots', date: 'yesterday', reviewed: 'yes', splits: [{ categoryId: 1 }] } },
      { hlc: H(3), device: 'a', entity: 'txns', id: 't', value: { deleted: 'true' } },
      { hlc: H(1), device: 'a', entity: 'plan', id: 'singleton', value: { monthlyPay: Infinity, payDays: [15, 'x'] } },
      { hlc: H(1), device: 'a', entity: 'settings', id: 'singleton', value: { weekStart: 42, onboarded: 1, csvMappings: 'no' } },
    ]);
    expect(s.txns.t).toEqual({ id: 't', date: '2026-12-01', amount: -500, payee: 'Tim', accountId: 'a', reviewed: true, categoryId: null });
    expect(s.plan).toEqual({ monthlyPay: 0, payDays: [15, 31] });
    expect(s.settings).toEqual(emptyState().settings);
  });

  it('rows missing required fields stay hidden until they arrive; defaults fill the rest', () => {
    const half: Op = { hlc: H(2), device: 'b', entity: 'txns', id: 't', value: { note: 'patched first' } };
    expect(materialize([half]).txns.t).toBeUndefined();
    expect(materialize([{ hlc: H(1), device: 'a', entity: 'txns', id: 'e', value: {} }]).txns.e).toBeUndefined();
    const s = materialize([half, { hlc: H(1), device: 'a', entity: 'txns', id: 't', value: { date: '2026-12-02', amount: -1 } }]);
    expect(s.txns.t).toEqual({ id: 't', date: '2026-12-02', amount: -1, note: 'patched first', payee: '', accountId: '', reviewed: false, categoryId: null });
    const g = materialize([{ hlc: H(1), device: 'a', entity: 'goals', id: 'g', value: { name: 'Trip', targetMonth: '2027-05' } }]).goals.g;
    expect(g).toMatchObject({ target: 0, saved: 0, monthly: 0 });
  });

  it('unknown fields pass through (a newer app version keeps its data)', () => {
    const s = materialize([{ hlc: H(1), device: 'a', entity: 'rules', id: 'r', value: { match: 'x', categoryId: 'c', futureFlag: 7 } }]);
    expect((s.rules.r as unknown as Record<string, unknown>).futureFlag).toBe(7);
  });

  it('local writes with bad values are refused loudly and store nothing', async () => {
    const st = await openStore({ dbName: name() });
    await expect(st.put('txns', { id: 't', date: '2026-12-01', amount: NaN })).rejects.toThrow(/txns\.amount/);
    await expect(st.patch('categories', 'c', { group: 'fun' })).rejects.toThrow(TypeError);
    await expect(st.setPlan({ payDays: [0] })).rejects.toThrow(TypeError);
    await expect(st.put('nope' as Entity, { id: 'x', a: 1 })).rejects.toThrow(TypeError);
    await expect(st.put('rules', { id: '', match: 'x', categoryId: 'c' })).rejects.toThrow(TypeError);
    expect(st.opCount()).toBe(0);
    // undefined still means "clear"; dueDay/endMonth validated.
    expect(validField('categories', 'dueDay', 32)).toBe(false);
    expect(validField('categories', 'endMonth', '2027-02')).toBe(true);
    expect(validField('categories', 'endMonth', '2027-2')).toBe(false);
    expect(validField('txns', '__proto__', 1)).toBe(false);
    st.close();
  });
});

describe('replaceAll is safe', () => {
  it('refuses an empty or junk backup and keeps the current data', async () => {
    const st = await openStore({ dbName: name(), deviceId: 'a' });
    await st.put('rules', { id: 'keep', match: 'x', categoryId: 'c' });
    await expect(st.replaceAll([])).rejects.toThrow(/nothing was replaced/);
    await expect(st.replaceAll([{ junk: true }] as unknown as Op[])).rejects.toThrow();
    await expect(st.replaceAll('nope' as unknown as Op[])).rejects.toThrow();
    expect(st.state().rules.keep).toBeDefined();
    expect(st.opCount()).toBe(1);
    st.close();
  });

  it('swaps the log atomically, notifies once, survives reopen and keeps own/remote for sync', async () => {
    const dbName = name();
    const st = await openStore({ dbName, deviceId: 'a', now: () => 1000 });
    await st.put('rules', { id: 'old', match: 'x', categoryId: 'c' });
    const backup: Op[] = [
      { hlc: formatHlc(10, 0), device: 'a', entity: 'rules', id: 'mine', value: { match: 'm', categoryId: 'c' } },
      { hlc: formatHlc(11, 0), device: 'b', entity: 'rules', id: 'theirs', value: { match: 't', categoryId: 'c' } },
      { hlc: formatHlc(11, 0), device: 'b', entity: 'rules', id: 'theirs', value: { match: 't', categoryId: 'c' } }, // dup
    ];
    let calls = 0;
    st.subscribe(() => calls++);
    calls = 0;
    await st.replaceAll(backup);
    expect(calls).toBe(1);
    expect(Object.keys(st.state().rules).sort()).toEqual(['mine', 'theirs']);
    expect(st.opCount()).toBe(2);
    expect((await st.localOpsSince(0)).ops.map((o) => o.id)).toEqual(['mine']);
    // Applying the same ops again is a no-op (dedupe set rebuilt).
    await st.applyRemote(backup);
    expect(st.opCount()).toBe(2);
    st.close();
    const again = await openStore({ dbName });
    expect(Object.keys(again.state().rules).sort()).toEqual(['mine', 'theirs']);
    again.close();
  });
});

describe('encrypted db', () => {
  const key = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

  it('kv values are bound to their key name (a swapped record fails to open)', async () => {
    const dbName = name();
    const k = await key();
    const db = await openDB(dbName, k);
    await db.set('a', { secret: 1 });
    await db.set('b', { secret: 2 });
    expect(await db.get('a')).toEqual({ secret: 1 });
    db.close();
    // Copy record 'a' over 'b' at the raw IndexedDB level.
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open(dbName);
      r.onsuccess = () => {
        const idb = r.result;
        const tx = idb.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        const g = store.get('a');
        g.onsuccess = () => store.put(g.result, 'b');
        tx.oncomplete = () => {
          idb.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
    const again = await openDB(dbName, k);
    expect(await again.get('a')).toEqual({ secret: 1 });
    await expect(again.get('b')).rejects.toThrow();
    again.close();
  });

  it('the own/remote flag of an op record is authenticated', async () => {
    const dbName = name();
    const k = await key();
    const st = await openStore({ dbName, deviceId: 'a', key: k });
    await st.put('rules', { id: 'r', match: 'x', categoryId: 'c' });
    st.close();
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open(dbName);
      r.onsuccess = () => {
        const idb = r.result;
        const tx = idb.transaction('ops', 'readwrite');
        const store = tx.objectStore('ops');
        const c = store.openCursor();
        c.onsuccess = () => {
          if (c.result) c.result.update({ ...c.result.value, own: false });
        };
        tx.oncomplete = () => {
          idb.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
    await expect(openStore({ dbName, key: k })).rejects.toThrow();
  });

  it('records sealed with the older plain "op" AAD still open', async () => {
    const { encryptJSON } = await import('../src/core/crypto');
    const dbName = name();
    const k = await key();
    (await openDB(dbName, k)).close();
    const op: Op = { hlc: formatHlc(1, 0), device: 'z', entity: 'rules', id: 'legacy', value: { match: 'l', categoryId: 'c' } };
    const data = await encryptJSON(k, op, 'op');
    await new Promise<void>((resolve) => {
      const r = indexedDB.open(dbName);
      r.onsuccess = () => {
        const idb = r.result;
        const tx = idb.transaction('ops', 'readwrite');
        tx.objectStore('ops').add({ own: false, data });
        tx.oncomplete = () => {
          idb.close();
          resolve();
        };
      };
    });
    const st = await openStore({ dbName, key: k });
    expect(st.state().rules.legacy.match).toBe('l');
    st.close();
  });
});
