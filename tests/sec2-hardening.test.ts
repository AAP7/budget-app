// Second security pass: token scope, public repos, app-repo takeover, idle lock, backup parsing,
// service worker shell, clickjacking and the CI pipeline.
import 'fake-indexeddb/auto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { generateDataKey, newRecoveryCode } from '../src/core/crypto';
import { FakeTransport } from '../src/core/sync/transport';
import { GitHubTransport } from '../src/core/sync/github';
import { openStore } from '../src/core/store';

const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
vi.stubGlobal('document', doc);
vi.stubGlobal('location', { hash: '#/', href: 'https://example.invalid/', hostname: 'localhost', pathname: '/' });
afterAll(() => vi.unstubAllGlobals());

const { SyncService, joinWithRepo, checkSyncTarget, hostingRepo, builtFromRepo } = await import('../src/ui/lib/sync.svelte');
const { parseBackup } = await import('../src/ui/lib/backup');
const { app, IDLE_LOCK_MS } = await import('../src/ui/session.svelte');
const { createVault } = await import('../src/ui/lib/vault');

const GOOD = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop';
const SOURCES = import.meta.glob(['../public/sw.js', '../src/main.ts', '../.github/**/*.yml', '../package.json'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

type T = FakeTransport & {
  checkAccess(): Promise<{ ok: boolean; canWrite: boolean; isPrivate?: boolean; message?: string }>;
  canWriteRepo?(o: string, r: string): Promise<boolean>;
};
function repo(opts: { isPrivate?: boolean; writesApp?: boolean } = {}): T {
  const t = new FakeTransport() as T;
  t.checkAccess = async () => ({ ok: true, canWrite: true, isPrivate: opts.isPrivate ?? true });
  t.canWriteRepo = async () => !!opts.writesApp;
  return t;
}
const HOST = { owner: 'AAP7', repo: 'budget-app' };

describe('sync target checks', () => {
  it('finds the repo serving the app on GitHub Pages', () => {
    expect(hostingRepo({ hostname: 'aap7.github.io', pathname: '/budget-app/' })).toEqual({ owner: 'aap7', repo: 'budget-app' });
    expect(hostingRepo({ hostname: 'aap7.github.io', pathname: '/' })).toEqual({ owner: 'aap7', repo: 'aap7.github.io' });
    expect(hostingRepo({ hostname: 'localhost', pathname: '/' })).toBeNull();
  });

  it('on a custom domain, falls back to the repo the app was built from', () => {
    expect(builtFromRepo('AAP7/budget-app')).toEqual({ owner: 'AAP7', repo: 'budget-app' });
    expect(builtFromRepo(undefined)).toBeNull();
    expect(builtFromRepo('not a repo')).toBeNull();
    expect(SOURCES['../.github/workflows/deploy.yml']).toContain('VITE_APP_REPO: ${{ github.repository }}');
  });

  it('refuses classic or malformed tokens (they can reach every repo)', async () => {
    for (const tok of ['ghp_' + 'a'.repeat(36), 'gho_abc', 'tok', 'github_pat_short']) {
      await expect(checkSyncTarget(repo(), 'me', 'data', tok, HOST)).rejects.toThrow(/fine-grained/);
    }
    await expect(checkSyncTarget(repo(), 'me', 'data', GOOD, HOST)).resolves.toBeUndefined();
  });

  it('refuses a public repo', async () => {
    await expect(checkSyncTarget(repo({ isPrivate: false }), 'me', 'data', GOOD, HOST)).rejects.toThrow(/public/);
  });

  it("refuses the app's own code repo as the sync repo", async () => {
    await expect(checkSyncTarget(repo(), 'aap7', 'BUDGET-APP', GOOD, HOST)).rejects.toThrow(/code lives/);
  });

  it("refuses a token that can also push to the app's code repo", async () => {
    await expect(checkSyncTarget(repo({ writesApp: true }), 'me', 'data', GOOD, HOST)).rejects.toThrow(/AAP7\/budget-app/);
  });

  it('setup and join enforce the checks', async () => {
    const key = await generateDataKey();
    const code = newRecoveryCode();
    const { key: vkey } = await createVault('123456', { key, code });
    const store = await openStore({ dbName: 'sec2-a', deviceId: 'devA', key: vkey });
    const s = new SyncService();
    s.makeTransport = () => repo({ isPrivate: false });
    await s.attach(store, vkey);
    await expect(s.setup('me', 'data', GOOD, code)).rejects.toThrow(/public/);
    expect(s.configured).toBe(false);
    await expect(joinWithRepo('me', 'data', 'ghp_x', code, () => repo())).rejects.toThrow(/fine-grained/);
    s.detach();
    store.close();
  });

  it('pauses sync if the repo is made public later', async () => {
    const key = await generateDataKey();
    const r = repo();
    const store = await openStore({ dbName: 'sec2-b', deviceId: 'devB', key });
    const s = new SyncService();
    s.makeTransport = () => r;
    await s.attach(store, key);
    await s.saveConfig({ owner: 'me', repo: 'data', token: GOOD, deviceName: 'PC' });
    r.checkAccess = async () => ({ ok: true, canWrite: true, isPrivate: false });
    await store.put('txns', { id: 't', date: '2026-12-18', amount: -100 });
    expect(await s.syncNow()).toBe(false);
    expect(s.error).toMatch(/public/);
    expect([...r.files.keys()].some((p) => p.startsWith('devices/'))).toBe(false);
    s.detach();
    store.close();
  });

  it('GitHubTransport.canWriteRepo probes only api.github.com, token in a header', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return new Response('{}', { status: url.includes('/repos/AAP7/budget-app/') ? 201 : 404 });
    }) as unknown as typeof fetch;
    const t = new GitHubTransport({ owner: 'me', repo: 'data', token: GOOD, fetchImpl });
    expect(await t.canWriteRepo('AAP7', 'budget-app')).toBe(true);
    expect(await t.canWriteRepo('other', 'x')).toBe(false);
    expect(await t.canWriteRepo('..', 'x')).toBe(false);
    for (const c of seen) {
      expect(c.url.startsWith('https://api.github.com/repos/')).toBe(true);
      expect(c.url).not.toContain(GOOD);
      expect(c.init?.credentials).toBe('omit');
    }
    expect(seen).toHaveLength(2);
  });
});

describe('backup file parsing', () => {
  const ok = { format: 'budget-backup', v: 1, createdAt: '2026-12-18T10:00:00.000Z', recovery: { v: 1 }, data: { iv: 'a', ct: 'b' } };
  it('accepts a well-formed file and rejects odd fields', () => {
    expect(parseBackup(JSON.stringify(ok)).createdAt).toBe(ok.createdAt);
    for (const bad of [
      { ...ok, createdAt: { toString: 1 } },
      { ...ok, createdAt: '<img src=x onerror=alert(1)>' },
      { ...ok, data: { iv: 1, ct: 'b' } },
      { ...ok, recovery: 'x' },
    ]) {
      expect(() => parseBackup(JSON.stringify(bad))).toThrow(/backup/);
    }
  });
});

describe('idle lock', () => {
  it('locks an unlocked app left open on screen with nobody touching it', async () => {
    const { key, vault } = await createVault('123456');
    await app.init();
    await app.openWith(key, vault.deviceId);
    app.enter();
    app.checkIdle(Date.now() + IDLE_LOCK_MS - 5_000);
    expect(app.phase).toBe('ready');
    app.checkIdle(Date.now() + IDLE_LOCK_MS + 5_000);
    expect(app.phase).toBe('locked');
    expect(app.key).toBeNull();
  });
});

describe('app shell and pipeline', () => {
  const src = (suffix: string) => {
    const k = Object.keys(SOURCES).find((p) => p.endsWith(suffix));
    if (!k) throw new Error(`missing ${suffix}`);
    return SOURCES[k];
  };

  it('service worker: network-first page, only real HTML becomes the shell, only our own caches', () => {
    const sw = src('public/sw.js');
    expect(sw).toMatch(/withTimeout\(fresh/);
    expect(sw).toMatch(/content-type'\) \|\| ''\)\.startsWith\('text\/html'\)/);
    expect(sw).toMatch(/!res\.redirected/);
    expect(sw).toMatch(/k\.startsWith\('budget-shell-'\)/);
    expect(sw).toMatch(/startsWith\(SCOPE\.pathname\)/);
  });

  it('refuses to run inside a frame (clickjacking)', () => {
    expect(src('src/main.ts')).toMatch(/window\.top !== window\.self/);
  });

  it('CI: read-only token, pinned actions, no install scripts, audit gate, no pull_request_target', () => {
    const wf = src('workflows/deploy.yml');
    expect(wf).not.toMatch(/pull_request_target|workflow_run/);
    expect(wf).toMatch(/^permissions:\n {2}contents: read/m);
    expect(wf).toMatch(/npm ci [^\n]*--ignore-scripts/);
    expect(wf).toMatch(/npm audit --audit-level=high/);
    expect(wf).not.toMatch(/secrets\./);
    for (const m of wf.matchAll(/uses:\s*(\S+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
    const dep = src('.github/dependabot.yml');
    expect(dep).not.toMatch(/auto-?merge:\s*true/i);
    expect(dep).toMatch(/cooldown/);
  });

  it('ships no runtime dependencies; dev dependencies are pinned exactly', () => {
    const pkg = JSON.parse(src('/package.json'));
    expect(pkg.dependencies ?? {}).toEqual({});
    for (const v of Object.values(pkg.devDependencies as Record<string, string>)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
