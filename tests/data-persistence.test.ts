// Your data survives app updates: new releases, reloads, service worker updates and rollbacks.
// Proves: IndexedDB upgrades never delete or clear anything; records written by older versions
// (missing newer fields) still load, and unknown fields are kept; the PIN lock carries its own
// settings; a reload never sends someone with data back to setup; the service worker only ever
// touches its own cached app files.
import 'fake-indexeddb/auto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openDB } from '../src/core/db';
import { openStore, ENTITIES } from '../src/core/store';
import { generateDataKey, newRecoveryCode, wrapWithPin, wrapWithRecovery } from '../src/core/crypto';
import { createClock } from '../src/core/hlc';
import type { Op } from '../src/core/types';

// Minimal browser globals for session.svelte.ts (vitest runs in node).
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
vi.stubGlobal('document', doc);
vi.stubGlobal('location', { hash: '#/' });
afterAll(() => vi.unstubAllGlobals());

// Read source files from disk (no @types/node here), as ui-theme.test.ts does.
// @ts-ignore
const { readFileSync: readUrl } = (await import('node:fs')) as { readFileSync: (u: URL, e: string) => string };
const readFileSync = (path: string, enc: string) => readUrl(new URL(`../${path}`, import.meta.url), enc);

const name = () => `persist-${Math.random()}`;

/** A budget with something in every table. */
async function fillEverything(dbName: string, key?: CryptoKey) {
  const s = await openStore({ dbName, key, deviceId: 'phone' });
  await s.batch(async () => {
    await s.put('accounts', { id: 'chq', name: 'Chequing', kind: 'chequing', openingBalance: 123456, balanceDate: '2026-12-01' });
    await s.put('categories', { id: 'gro', name: 'Groceries', group: 'everyday', monthlyBudget: 45000 });
    await s.put('categories', { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 150000, dueDay: 1 });
    await s.put('txns', { id: 't1', date: '2026-12-05', amount: -6215, payee: 'Corner grocer', accountId: 'chq', categoryId: 'gro', reviewed: true, note: 'weekly shop' });
    await s.put('goals', { id: 'ef', name: 'Emergency fund', target: 500000, saved: 120000, targetMonth: '2027-12', monthly: 29231 });
    await s.put('rules', { id: 'r1', match: 'corner grocer', categoryId: 'gro' });
    await s.setPlan({ monthlyPay: 357500, schedule: { kind: 'biweekly', anchor: '2026-12-26' }, paycheck: 165000 });
    await s.setSettings({ onboarded: true });
  });
  const snap = JSON.stringify(s.state());
  const ops = s.opCount();
  s.close();
  return { snap, ops };
}

/** What a future release's upgrade does: bump the version and only ADD a store. */
function futureUpgrade(dbName: string, version: number, add: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(dbName, version);
    r.onupgradeneeded = () => r.result.createObjectStore(add);
    r.onsuccess = () => { r.result.close(); resolve(); };
    r.onerror = () => reject(r.error);
  });
}

describe('app updates never lose data', () => {
  it('every table is still there after closing and reopening (a reload or a new release)', async () => {
    const dbName = name();
    const key = await generateDataKey();
    const { snap, ops } = await fillEverything(dbName, key);
    for (let i = 0; i < 3; i++) {
      const s = await openStore({ dbName, key });
      expect(JSON.stringify(s.state())).toBe(snap);
      expect(s.opCount()).toBe(ops);
      s.close();
    }
  });

  it('a database a newer release upgraded still opens, with everything, in this (older) release', async () => {
    const dbName = name();
    const key = await generateDataKey();
    const { snap, ops } = await fillEverything(dbName, key);
    await futureUpgrade(dbName, 7, 'somethingNew');
    const s = await openStore({ dbName, key });
    expect(JSON.stringify(s.state())).toBe(snap);
    expect(s.opCount()).toBe(ops);
    // And it keeps working: new changes are saved and survive the next reopen.
    await s.patch('goals', 'ef', { saved: 130000 });
    s.close();
    const again = await openStore({ dbName, key });
    expect(again.state().goals.ef.saved).toBe(130000);
    expect(Object.keys(again.state().txns)).toEqual(['t1']);
    again.close();
  });

  it('opening never clears a store: the op log, settings and unlocked notes all stay', async () => {
    const dbName = name();
    const db = await openDB(dbName);
    await db.addOps([{ op: { hlc: createClock(() => 1).tick(), device: 'd', entity: 'rules', id: 'r', value: { match: 'abc', categoryId: 'x' } }, own: true }]);
    await db.set('deviceId', 'd');
    await db.setPlain('note', 1);
    db.close();
    await futureUpgrade(dbName, 2, 'other');
    const re = await openDB(dbName);
    expect(await re.allOps()).toHaveLength(1);
    expect(await re.get('deviceId')).toBe('d');
    expect(await re.getPlain('note')).toBe(1);
    re.close();
  });

  it('the upgrade code only adds stores: nothing in it deletes or clears', () => {
    for (const file of ['src/core/db.ts', 'src/ui/lib/kv.ts']) {
      const src = readFileSync(file, 'utf8');
      const upgrade = src.slice(src.indexOf('onupgradeneeded'), src.indexOf('onsuccess', src.indexOf('onupgradeneeded')));
      expect(upgrade).toMatch(/createObjectStore/);
      expect(upgrade).not.toMatch(/deleteObjectStore|\.clear\(|deleteDatabase|\.delete\(/);
    }
  });
});

describe('records from older versions', () => {
  it('load with defaults for missing fields, and unknown fields are kept through backup and restore', async () => {
    const dbName = name();
    const clock = createClock(() => 1_700_000_000_000);
    const op = (entity: Op['entity'], id: string, value: Record<string, unknown>): Op => ({ hlc: clock.tick(), device: 'old', entity, id, value });
    // Shapes an older release wrote: no schedule or paycheck on the plan, no onboarded flag,
    // no budget on a category, no payee/reviewed on a txn, no monthly on a goal, no balance date.
    const old: Op[] = [
      op('plan', 'singleton', { monthlyPay: 300000, payDays: [15, 31] }),
      op('settings', 'singleton', { currency: 'CAD' }),
      op('accounts', 'a', { name: 'Chequing', futureSetting: { colour: 'teal' } }),
      op('categories', 'c', { name: 'Food', group: 'everyday', laterField: 'kept' }),
      op('txns', 't', { date: '2026-01-02', amount: -500, accountId: 'a' }),
      op('goals', 'g', { name: 'Trip', targetMonth: '2027-06', target: 100000 }),
      op('rules', 'r', { match: 'food', categoryId: 'c' }),
    ];
    const db = await openDB(dbName);
    await db.addOps(old.map((o) => ({ op: o, own: false })));
    db.close();

    const s = await openStore({ dbName });
    const st = s.state();
    expect(st.plan).toMatchObject({ monthlyPay: 300000, payDays: [15, 31] });
    expect(st.plan.schedule).toBeUndefined();
    expect(st.settings).toMatchObject({ currency: 'CAD', onboarded: false });
    expect(st.accounts.a).toMatchObject({ name: 'Chequing', kind: 'chequing', openingBalance: 0, futureSetting: { colour: 'teal' } });
    expect(st.categories.c).toMatchObject({ name: 'Food', monthlyBudget: 0, laterField: 'kept' });
    expect(st.txns.t).toMatchObject({ amount: -500, payee: '', reviewed: false, categoryId: null });
    expect(st.goals.g).toMatchObject({ saved: 0, monthly: 0, target: 100000 });
    expect(st.rules.r).toMatchObject({ match: 'food' });

    // A change made now keeps the unknown field next to it.
    await s.patch('categories', 'c', { monthlyBudget: 20000 });
    expect(s.state().categories.c).toMatchObject({ monthlyBudget: 20000, laterField: 'kept' });

    // Backup and restore (the whole log) keeps it too.
    const all = await s.exportAll();
    s.close();
    const other = await openStore({ dbName: name() });
    await other.replaceAll(all);
    expect(other.state().categories.c).toMatchObject({ laterField: 'kept', monthlyBudget: 20000 });
    expect(other.state().accounts.a).toMatchObject({ futureSetting: { colour: 'teal' } });
    other.close();
  });

  it('a field an older version never had cannot blank out the rest of the row', async () => {
    const s = await openStore({ dbName: name() });
    await s.put('categories', { id: 'c', name: 'Food', group: 'everyday', monthlyBudget: 1000 });
    // A newer release's field arrives (by sync) with a shape this release doesn't know.
    await s.applyRemote([{ hlc: createClock(() => Date.now() + 60_000).tick(), device: 'new', entity: 'categories', id: 'c', value: { icon: { set: 'x' } } }]);
    expect(s.state().categories.c).toMatchObject({ name: 'Food', group: 'everyday', monthlyBudget: 1000, icon: { set: 'x' } });
    s.close();
  });

  it('every table this release knows is covered above', () => {
    expect([...ENTITIES].sort()).toEqual(['accounts', 'categories', 'goals', 'plan', 'rules', 'settings', 'txns']);
  });
});

describe('the lock and startup after an update', () => {
  const PIN = '24681357';

  /** A device set up by an older release: its PIN lock used fewer rounds, and its data has no onboarded flag. */
  async function olderDevice() {
    const key = await generateDataKey();
    const code = newRecoveryCode();
    const { saveVault } = await import('../src/ui/lib/vault');
    await saveVault({
      v: 1,
      deviceId: 'phone-1',
      pin: await wrapWithPin(key, PIN, 2000),
      recovery: await wrapWithRecovery(key, code),
      failed: 0,
      createdAt: '2025-01-01T00:00:00.000Z',
      // A field a newer release might add: must survive this release saving the vault.
      ...({ laterFlag: true } as object),
    });
    const s = await openStore({ dbName: 'budget', key, deviceId: 'phone-1' });
    await s.put('categories', { id: 'gro', name: 'Groceries', group: 'everyday', monthlyBudget: 45000 });
    await s.put('goals', { id: 'ef', name: 'Emergency fund', target: 500000, saved: 120000, targetMonth: '2027-12', monthly: 0 });
    // Note: no setSettings({ onboarded: true }), as data from before that flag existed.
    s.close();
  }

  it('a reload with data goes to the lock screen (never setup), unlocks with the saved PIN settings, and shows the data', async () => {
    await olderDevice();
    vi.resetModules(); // a fresh page load running new app code
    const { app } = await import('../src/ui/session.svelte');
    const { unlockWithPin, loadVault } = await import('../src/ui/lib/vault');
    await app.init();
    expect(app.phase).toBe('locked');

    // The PIN lock keeps its own rounds and salt, so a release with a different default still opens it.
    const { key, vault } = await unlockWithPin(PIN);
    expect(vault.pin.iter).toBe(2000);
    expect((await loadVault()) as unknown as Record<string, unknown>).toMatchObject({ laterFlag: true, failed: 0 });
    await app.openWith(key, vault.deviceId);
    app.enter();
    expect(app.phase).toBe('ready');
    expect(app.state.settings.onboarded).toBe(false);
    expect(app.state.categories.gro.monthlyBudget).toBe(45000);
    expect(app.state.goals.ef.saved).toBe(120000);

    // Locking and reloading again: still the lock screen, still all there.
    app.lock(false);
    expect(app.phase).toBe('locked');
    vi.resetModules();
    const again = await import('../src/ui/session.svelte');
    await again.app.init();
    expect(again.app.phase).toBe('locked');
    const v2 = await (await import('../src/ui/lib/vault')).unlockWithPin(PIN);
    await again.app.openWith(v2.key, v2.vault.deviceId);
    expect(again.app.state.goals.ef.saved).toBe(120000);
    again.app.lock(false);
  });

  it('the lock still opens after a newer release upgraded its database', async () => {
    await futureUpgrade('budget-ui', 3, 'laterStore');
    vi.resetModules();
    const { app } = await import('../src/ui/session.svelte');
    await app.init();
    expect(app.phase).toBe('locked');
    const { unlockWithPin } = await import('../src/ui/lib/vault');
    const { key, vault } = await unlockWithPin(PIN);
    await app.openWith(key, vault.deviceId);
    expect(app.state.categories.gro.name).toBe('Groceries');
    app.lock(false);
  });

  it('only a missing lock (a brand-new or wiped device) shows setup', async () => {
    vi.resetModules();
    const { kvWipe } = await import('../src/ui/lib/kv');
    await kvWipe();
    const { app } = await import('../src/ui/session.svelte');
    await app.init();
    expect(app.phase).toBe('welcome');
  });
});

describe('service worker updates', () => {
  const sw = readFileSync('public/sw.js', 'utf8');

  it('never touches saved data: no IndexedDB, localStorage or sessionStorage', () => {
    expect(sw).not.toMatch(/indexedDB|localStorage|sessionStorage|deleteDatabase|\bIDB/);
  });

  it('on update only deletes its own older app-file caches', () => {
    const deletes = sw.match(/caches\.delete\([^)]*\)/g) ?? [];
    expect(deletes).toHaveLength(1);
    expect(sw).toMatch(/k\.startsWith\('budget-shell-'\) && k !== VERSION/);
    expect(sw).not.toMatch(/\.clear\(|unregister/);
  });

  it('the page itself never resets data when a new worker takes over', () => {
    const main = readFileSync('src/main.ts', 'utf8');
    expect(main).not.toMatch(/controllerchange|indexedDB|localStorage\.clear|deleteDatabase/);
  });
});
