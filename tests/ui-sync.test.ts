// UI sync service glue: settings sealed in IndexedDB, rounds between two devices, alarms.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { openStore } from '../src/core/store';
import { generateDataKey, newRecoveryCode } from '../src/core/crypto';
import { FakeTransport } from '../src/core/sync/transport';
import { SyncService, joinWithRepo, type SyncTransport } from '../src/ui/lib/sync.svelte';
import { kvGet } from '../src/ui/lib/kv';
import { createVault } from '../src/ui/lib/vault';
import { SyncSetupError } from '../src/core/sync/engine';

function fakeRepo() {
  const t = new FakeTransport() as FakeTransport & SyncTransport;
  t.checkAccess = async () => ({ ok: true, canWrite: true, isPrivate: true });
  return t;
}

describe('SyncService', () => {
  it('sets up, syncs two devices both ways, and keeps the token sealed', async () => {
    const repo = fakeRepo();
    const key = await generateDataKey();
    const code = newRecoveryCode();

    const storeA = await openStore({ dbName: 'ui-sync-a', deviceId: 'devA', key });
    const a = new SyncService();
    a.makeTransport = () => repo;
    await a.attach(storeA, key);
    await storeA.put('txns', { id: 't1', date: '2026-12-18', amount: -685, payee: 'Tim Hortons', accountId: 'x', categoryId: null, reviewed: true });
    await a.setup('me', 'budget-data', 'github_pat_SECRET_0123456789abcdefghij', code);
    expect(a.configured).toBe(true);
    expect(a.error).toBeNull();
    expect([...repo.files.keys()].some((p) => p.startsWith('devices/devA/'))).toBe(true);

    // The token is never stored in the clear.
    const sealed = await kvGet<unknown>('sync');
    expect(JSON.stringify(sealed)).not.toContain('SECRET');

    // Second device joins with the Recovery Kit code and gets the same key.
    const keyB = await joinWithRepo('me', 'budget-data', 'github_pat_SECRET_0123456789abcdefghij', code, () => repo);
    const storeB = await openStore({ dbName: 'ui-sync-b', deviceId: 'devB', key: keyB });
    const b = new SyncService();
    b.makeTransport = () => repo;
    await b.attach(storeB, keyB);
    await b.saveConfig({ owner: 'me', repo: 'budget-data', token: 'tok', deviceName: 'Home PC' });
    expect(await b.syncNow()).toBe(true);
    expect(storeB.state().txns.t1?.payee).toBe('Tim Hortons');

    await storeB.patch('txns', 't1', { note: 'from B' });
    expect(await b.syncNow()).toBe(true);
    expect(await a.syncNow()).toBe(true);
    expect(storeA.state().txns.t1?.note).toBe('from B');
    expect(a.devices.map((d) => d.id).sort()).toEqual(['devA', 'devB']);

    // Tampering raises an alarm and merges nothing.
    const bFile = [...repo.files.keys()].find((p) => p.startsWith('devices/devB/'))!;
    await storeB.patch('txns', 't1', { note: 'second' });
    expect(await b.syncNow()).toBe(true);
    const latest = [...repo.files.keys()].filter((p) => p.startsWith('devices/devB/')).sort().at(-1)!;
    expect(latest).not.toBe(bFile);
    repo.tamper(latest);
    expect(await a.syncNow()).toBe(false);
    expect(a.alarm).toMatch(/Nothing was merged/);
    expect(storeA.state().txns.t1?.note).toBe('from B');

    a.detach();
    b.detach();
    storeA.close();
    storeB.close();
  });

  it('tells a second device with its own budget that the repo holds another one, with either Recovery Kit', async () => {
    const repo = fakeRepo();
    const keyA = await generateDataKey();
    const codeA = newRecoveryCode();
    const storeA = await openStore({ dbName: 'ui-sync-own-a', deviceId: 'devA', key: keyA });
    const a = new SyncService();
    a.makeTransport = () => repo;
    await a.attach(storeA, keyA);
    await a.setup('me', 'budget-data', 'github_pat_SECRET_0123456789abcdefghij', codeA);

    // The phone: its own budget, its own vault and Recovery Kit.
    const { key: keyB, code: codeB } = await createVault('12345678');
    const storeB = await openStore({ dbName: 'ui-sync-own-b', deviceId: 'devB', key: keyB });
    const b = new SyncService();
    b.makeTransport = () => repo;
    await b.attach(storeB, keyB);
    for (const code of [codeA, codeB]) {
      const err = await b.setup('me', 'budget-data', 'github_pat_SECRET_0123456789abcdefghij', code).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(SyncSetupError);
      expect((err as SyncSetupError).otherBudget).toBe(true);
    }
    expect(b.configured).toBe(false);
    // A code that opens neither is still just a wrong code.
    await expect(b.setup('me', 'budget-data', 'github_pat_SECRET_0123456789abcdefghij', newRecoveryCode())).rejects.not.toBeInstanceOf(SyncSetupError);
    a.detach();
    b.detach();
    storeA.close();
    storeB.close();
  });

  it('refuses setup when the repo cannot be written', async () => {
    const repo = fakeRepo();
    repo.checkAccess = async () => ({ ok: false, canWrite: false, message: 'No access to that repo.' });
    const key = await generateDataKey();
    const store = await openStore({ dbName: 'ui-sync-c', deviceId: 'devC', key });
    const s = new SyncService();
    s.makeTransport = () => repo;
    await s.attach(store, key);
    await expect(s.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', newRecoveryCode())).rejects.toThrow('No access to that repo.');
    expect(s.configured).toBe(false);
    s.detach();
    store.close();
  });
});
