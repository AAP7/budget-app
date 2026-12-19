// Security regression tests: PIN limit, key handling, sync races and forgeries, backup contents,
// and static checks on the app shell (CSP, service worker, no third-party URLs).
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  WrongSecret,
  decryptJSON,
  encryptBlob,
  encryptJSON,
  generateDataKey,
  newRecoveryCode,
  toSessionKey,
  unwrapWithRecovery,
} from '../src/core/crypto';
import { openStore } from '../src/core/store';
import { FakeTransport, TransportConflict } from '../src/core/sync/transport';
import { SyncAlarm, setupSync, syncOnce, type SyncLocalState } from '../src/core/sync/engine';
import { createVault, loadVault, saveVault, setNewPin, unlockWithPin, MAX_PIN_TRIES } from '../src/ui/lib/vault';
import { makeBackup } from '../src/ui/lib/backup';
import { SyncService, type SyncTransport } from '../src/ui/lib/sync.svelte';
import { kvGet, kvSet } from '../src/ui/lib/kv';
import { GitHubError } from '../src/core/sync/github';
import { SimDevice } from './sync-helpers';

const te = new TextEncoder();
// Source files as text (Vite raw imports: no Node APIs needed).
const SOURCES = import.meta.glob(['../src/**/*.{ts,svelte,js,css}', '../index.html', '../public/sw.js'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;
const source = (p: string) => {
  const t = SOURCES[p];
  if (t === undefined) throw new Error(`missing ${p}`);
  return t;
};

function fakeRepo() {
  const t = new FakeTransport() as FakeTransport & SyncTransport;
  t.checkAccess = async () => ({ ok: true, canWrite: true, isPrivate: true });
  return t;
}

describe('PIN limit', () => {
  it('counts an attempt before the slow check, so a reload mid-check cannot dodge it', async () => {
    await createVault('123456');
    let settled = false;
    const p = unlockWithPin('000000').then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let i = 0; i < 400 && (await loadVault())!.failed === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect((await loadVault())!.failed).toBe(1);
    expect(settled).toBe(false); // the count was saved while the PIN was still being checked
    await p;
    expect((await loadVault())!.failed).toBe(1);
  });

  it('parallel guesses cannot exceed the limit, and the right PIN is refused afterwards', async () => {
    const { key } = await createVault('123456');
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => unlockWithPin(String(100000 + i))));
    const reasons = results.map((r) => (r.status === 'rejected' ? (r.reason as Error) : null));
    expect(reasons.filter((e) => e instanceof WrongSecret)).toHaveLength(MAX_PIN_TRIES);
    expect(reasons.filter((e) => e && /Too many/.test(e.message))).toHaveLength(8 - MAX_PIN_TRIES);
    expect((await loadVault())!.failed).toBe(MAX_PIN_TRIES);
    await expect(unlockWithPin('123456')).rejects.toThrow(/Too many/);
    // Recovery Kit path: a new PIN resets the count.
    await setNewPin(key, '654321');
    expect((await unlockWithPin('654321')).key).toBeTruthy();
    expect((await loadVault())!.failed).toBe(0);
  });

  it('treats a damaged failure count as locked, not as zero', async () => {
    await createVault('123456');
    const v = (await loadVault())!;
    await saveVault({ ...v, failed: -3 });
    await expect(unlockWithPin('123456')).rejects.toThrow(/Too many/);
    await saveVault({ ...v, failed: 'x' as unknown as number });
    await expect(unlockWithPin('123456')).rejects.toThrow(/Too many/);
  });
});

describe('key handling', () => {
  it('the in-memory session key works but cannot be read out', async () => {
    const dek = await generateDataKey();
    const rec = await encryptJSON(dek, { payee: 'Tim Hortons' });
    const s = await toSessionKey(dek);
    expect(s.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', s)).rejects.toThrow();
    expect(await decryptJSON(s, rec)).toEqual({ payee: 'Tim Hortons' });
    expect(await toSessionKey(s)).toBe(s);
  });
});

describe('sync engine', () => {
  it('two tabs of one device pushing at once: no batch is overwritten, nothing is lost, no false alarm', async () => {
    const key = await generateDataKey();
    const repo = new FakeTransport();
    const tabA = new SimDevice('phone', key, repo);
    const tabB = new SimDevice('phone', key, repo);
    tabB.own = tabA.own; // same IndexedDB op log
    const start: SyncLocalState = structuredClone(tabA.sync);
    tabA.edit('t1', 'payee', 'Groceries');

    // Tab B lists the repo before tab A's upload lands, then tries to upload the same batch number.
    const before = await repo.list('devices/');
    tabA.edit('t2', 'payee', 'Rent');
    await tabA.doSync();
    const stale: FakeTransport = Object.assign(Object.create(repo), { list: async () => before });
    await expect(
      syncOnce({
        transport: stale, key, deviceId: 'phone', localState: start,
        getLocalOps: async (since) => ({ seq: tabA.own.length, ops: tabA.own.slice(since) }),
        applyRemote: async () => {},
      }),
    ).rejects.toBeInstanceOf(TransportConflict);

    // Next round tab B adopts tab A's batch and uploads only what is new.
    tabB.sync = start;
    tabA.edit('t3', 'payee', 'Hydro');
    await tabB.doSync();
    const other = new SimDevice('pc', key, repo);
    await other.doSync();
    expect(Object.keys(other.state()).sort()).toEqual(['t1', 't2', 't3']);
    await tabA.doSync();
    await other.doSync();
  });

  it('a batch holding ops that claim another device as author raises an alarm', async () => {
    const key = await generateDataKey();
    const repo = new FakeTransport();
    const forged = await encryptBlob(
      key,
      { device: 'evil', seq: 1, prevHash: '', epoch: 0, at: 0, opSeq: 1 },
      te.encode(JSON.stringify({ ops: [{ hlc: '000000000001', device: 'victim', entity: 'txns', id: 't', value: { payee: 'x' } }] })),
    );
    await repo.putMany([{ path: 'devices/evil/1.bin', bytes: forged }], 'sync');
    const victim = new SimDevice('victim', key, repo);
    const e = await victim.doSync().then(() => null, (x) => x);
    expect(e).toBeInstanceOf(SyncAlarm);
    expect((e as SyncAlarm).kind).toBe('tamper');
    expect(victim.applyCalls).toBe(0);
  });

  it('FakeTransport, like GitHub, never replaces an existing file', async () => {
    const repo = new FakeTransport();
    await repo.putMany([{ path: 'a', bytes: new Uint8Array([1]) }], 'x');
    await expect(repo.putMany([{ path: 'b', bytes: new Uint8Array([2]) }, { path: 'a', bytes: new Uint8Array([3]) }], 'x')).rejects.toBeInstanceOf(TransportConflict);
    expect([...repo.files.keys()]).toEqual(['a']);
    expect(repo.files.get('a')).toEqual(new Uint8Array([1]));
  });

  it('setup refuses a keyring when another device created one a moment earlier with another key', async () => {
    const repo = new FakeTransport();
    const code = newRecoveryCode();
    await setupSync(repo, await generateDataKey(), code);
    const before = repo.files.get('keys/keyring.json');
    await expect(setupSync(repo, await generateDataKey(), code)).rejects.toThrow(/different budget/);
    expect(repo.files.get('keys/keyring.json')).toEqual(before);
  });
});

describe('sync service', () => {
  it('sets up with a non-extractable session key, and only with this budget\'s Recovery Kit', async () => {
    const { key, code } = await createVault('123456');
    const session = await toSessionKey(key);
    const store = await openStore({ dbName: 'sec-setup', deviceId: 'devS', key: session });
    const repo = fakeRepo();
    const s = new SyncService();
    s.makeTransport = () => repo;
    await s.attach(store, session);
    await store.put('txns', { id: 't1', date: '2026-12-18', amount: -685, payee: 'Tim Hortons', accountId: 'x', categoryId: null, reviewed: true });

    await expect(s.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', newRecoveryCode())).rejects.toBeInstanceOf(WrongSecret);
    expect(repo.files.size).toBe(0);
    expect(s.configured).toBe(false);

    await s.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', code);
    expect(s.configured).toBe(true);
    expect(repo.files.has('keys/keyring.json')).toBe(true);
    s.detach();
    store.close();
  });

  it('after an alarm about this device\'s own files, "check again" recovers and re-uploads what went missing', async () => {
    const { key, code } = await createVault('123456');
    const repo = fakeRepo();
    const storeA = await openStore({ dbName: 'sec-own-a', deviceId: 'devA', key });
    const a = new SyncService();
    a.makeTransport = () => repo;
    await a.attach(storeA, key);
    await storeA.put('txns', { id: 't1', date: '2026-12-18', amount: -100, payee: 'One', accountId: 'x', categoryId: null, reviewed: true });
    await a.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', code);
    const snap = repo.snapshot();
    await storeA.put('txns', { id: 't2', date: '2026-12-18', amount: -200, payee: 'Two', accountId: 'x', categoryId: null, reviewed: true });
    expect(await a.syncNow()).toBe(true);

    repo.rollback(snap); // someone winds the repo back
    expect(await a.syncNow()).toBe(false);
    expect(a.alarm).toMatch(/went backwards/);
    await a.resetAfterAlarm();
    expect(await a.syncNow()).toBe(true);
    expect(a.alarm).toBeNull();

    const keyB = await unwrapWithRecovery((await loadVault())!.recovery, code);
    const storeB = await openStore({ dbName: 'sec-own-b', deviceId: 'devB', key: keyB });
    const b = new SyncService();
    b.makeTransport = () => repo;
    await b.attach(storeB, keyB);
    await b.saveConfig({ owner: 'me', repo: 'r', token: 'tok', deviceName: 'PC' });
    expect(await b.syncNow()).toBe(true);
    expect(Object.keys(storeB.state().txns).sort()).toEqual(['t1', 't2']);
    for (const s of [a, b]) s.detach();
    storeA.close();
    storeB.close();
  });

  it('after restoring an older backup, changes from other devices since then come back on the next sync', async () => {
    const { key, code } = await createVault('123456');
    const repo = fakeRepo();
    const storeA = await openStore({ dbName: 'sec-restore-a', deviceId: 'devA', key });
    const a = new SyncService();
    a.makeTransport = () => repo;
    await a.attach(storeA, key);
    await storeA.put('txns', { id: 't1', date: '2026-12-18', amount: -100, payee: 'One', accountId: 'x', categoryId: null, reviewed: true });
    await a.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', code);
    const backup = await storeA.exportAll(); // the backup holds t1 only

    const keyB = await unwrapWithRecovery((await loadVault())!.recovery, code);
    const storeB = await openStore({ dbName: 'sec-restore-b', deviceId: 'devB', key: keyB });
    const b = new SyncService();
    b.makeTransport = () => repo;
    await b.attach(storeB, keyB);
    await b.saveConfig({ owner: 'me', repo: 'r', token: 'tok', deviceName: 'PC' });
    await storeB.put('txns', { id: 't2', date: '2026-12-18', amount: -200, payee: 'Two', accountId: 'x', categoryId: null, reviewed: true });
    expect(await b.syncNow()).toBe(true);
    expect(await a.syncNow()).toBe(true);
    expect(storeA.state().txns.t2).toBeDefined();

    await storeA.replaceAll(backup);
    expect(storeA.state().txns.t2).toBeUndefined();
    await a.resetAfterRestore();
    expect(await a.syncNow()).toBe(true);
    expect(Object.keys(storeA.state().txns).sort()).toEqual(['t1', 't2']);
    for (const s of [a, b]) s.detach();
    storeA.close();
    storeB.close();
  });
});

describe('rate limits', () => {
  it('after GitHub says "slow down", automatic rounds wait until the reset time', async () => {
    const { key, code } = await createVault('123456');
    const repo = fakeRepo();
    const store = await openStore({ dbName: 'sec-rate', deviceId: 'devR', key });
    const s = new SyncService();
    s.makeTransport = () => repo;
    await s.attach(store, key);
    await s.setup('me', 'r', 'github_pat_SECRET_0123456789abcdefghij', code);
    let lists = 0;
    const realList = repo.list.bind(repo);
    repo.list = async () => {
      lists++;
      throw new GitHubError('rate_limited', 'GitHub asked us to slow down.', 403, new Date(Date.now() + 600_000));
    };
    await s.syncNow({ quiet: true });
    expect(s.error).toMatch(/slow down/);
    expect(lists).toBe(1);
    s.lastSyncAt = 0;
    await s.maybeAutoSync();
    expect(lists).toBe(1); // paused: no request sent
    repo.list = realList;
    expect(await s.syncNow()).toBe(true); // a manual round still works
    s.detach();
    store.close();
  });
});

describe('backup file', () => {
  it('holds no readable budget data', async () => {
    const { key, vault } = await createVault('123456');
    const store = await openStore({ dbName: 'sec-backup', deviceId: vault.deviceId, key });
    await store.put('txns', { id: 't1', date: '2026-12-18', amount: -685, payee: 'Tim Hortons', accountId: 'acct-chequing', categoryId: null, reviewed: true, note: 'birthday' });
    await store.setSettings({ currency: 'CAD' } as never);
    const { blob } = await makeBackup(store, await toSessionKey(key));
    const text = await blob.text();
    // Short words can turn up by chance inside random base64 ("CAD", "txns"), so those are checked
    // as they would appear in plaintext JSON: quoted. Base64 never holds a quote, space or "-".
    for (const bad of ['Tim Hortons', 'birthday', 'acct-chequing', '"payee"', '"amount"', '"txns"', '"CAD"', '"currency"', vault.deviceId]) {
      expect(text).not.toContain(bad);
    }
    // Every string value besides the envelope's own labels is base64, so no plaintext can hide in it.
    const strings: string[] = [];
    JSON.parse(text, (k, v) => (typeof v === 'string' && !['format', 'createdAt', 'kdf'].includes(k) && strings.push(v), v));
    for (const v of strings) expect(v).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['createdAt', 'data', 'format', 'recovery', 'v']);
    store.close();
  });
});

describe('app shell', () => {
  const csp = (() => {
    const html = source('../index.html');
    const m = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    if (!m) throw new Error('no CSP');
    return Object.fromEntries(
      m[1].split(';').map((d: string) => d.trim()).filter(Boolean).map((d: string) => { const [k, ...v] = d.split(/\s+/); return [k, v]; }),
    ) as Record<string, string[]>;
  })();

  it('has a strict CSP: own scripts only, no eval, network only to GitHub\'s API', () => {
    expect(csp['default-src']).toEqual(["'self'"]);
    expect(csp['script-src']).toEqual(["'self'"]);
    expect(csp['connect-src']).toEqual(['https://api.github.com']);
    expect(csp['object-src']).toEqual(["'none'"]);
    expect(csp['base-uri']).toEqual(["'none'"]);
    expect(csp['form-action']).toEqual(["'none'"]);
    expect(csp['frame-src']).toEqual(["'none'"]);
    const all = Object.values(csp).flat();
    expect(all).not.toContain("'unsafe-eval'");
    expect(all.filter((v) => /^https?:/.test(v))).toEqual(['https://api.github.com']);
    expect(all.some((v) => v === '*' || v === 'https:' || v === 'http:')).toBe(false);
  });

  it('service worker only caches same-origin GETs (never GitHub API responses)', () => {
    const sw = source('../public/sw.js');
    expect(sw).toMatch(/req\.method !== 'GET'\) return/);
    expect(sw).toMatch(/url\.origin !== self\.location\.origin\) return/);
    expect(sw).not.toMatch(/https?:\/\//);
  });

  it('source code contacts no third party and logs nothing', () => {
    const files = Object.keys(SOURCES);
    expect(files.length).toBeGreaterThan(30);
    const allowed = new Set(['https://api.github.com', 'https://github.com/settings/personal-access-tokens/new']);
    for (const f of files) {
      const text = source(f);
      for (const u of (text.match(/https?:\/\/[^\s'"`)<>]+/g) ?? []).map((x: string) => x.replace(/[.,;:]+$/, ''))) {
        // Links the person clicks (GitHub help) are fine; anything loaded or fetched must be api.github.com.
        if (!allowed.has(u) && !u.startsWith('https://github.com/') && !u.startsWith('https://docs.github.com/') && u !== 'http://www.w3.org/2000/svg') {
          throw new Error(`${f}: unexpected URL ${u}`);
        }
      }
      expect(text, f).not.toMatch(/console\.(log|debug|info|warn|error)\(/);
      expect(text, f).not.toMatch(/\beval\(|new Function\(/);
      expect(text, f).not.toMatch(/\{@html|innerHTML\s*=/);
    }
  });
});

describe('wipe', () => {
  it('the UI database lets go when another tab deletes it, so a wipe is not left blocked', async () => {
    await kvSet('probe', 1);
    expect(await kvGet('probe')).toBe(1);
    const outcome = await new Promise<string>((resolve) => {
      const r = indexedDB.deleteDatabase('budget-ui');
      r.onsuccess = () => resolve('deleted');
      r.onblocked = () => resolve('blocked');
      r.onerror = () => resolve('error');
    });
    expect(outcome).toBe('deleted');
    expect(await kvGet('probe')).toBeUndefined();
  });
});
