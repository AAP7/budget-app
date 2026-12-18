import { describe, expect, it } from 'vitest';
import { fromBase64, generateDataKey, newRecoveryCode, sameKey, sha256Hex, toBase64 } from '../src/core/crypto';
import { GitHubError, GitHubTransport } from '../src/core/sync/github';
import { joinSync, setupSync } from '../src/core/sync/engine';
import { SimDevice } from './sync-helpers';

/** A small in-memory imitation of the GitHub Git Data API. */
class FakeGitHub {
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>(); // tree sha -> path -> blob sha
  commits = new Map<string, { tree: string; parents: string[] }>();
  ref: string | null = null;
  calls: { method: string; path: string; status: number; headers: Record<string, string> }[] = [];
  /** Respond with this status to the next matching request. */
  failWith: { match: RegExp; status: number; headers?: Record<string, string>; times?: number } | null = null;
  offline = false;
  beforePatch: (() => Promise<void>) | null = null;
  isPrivate = true;
  canWrite = true;
  /** Report this size in tree listings instead of the real one (simulate a huge file cheaply). */
  fakeSize = new Map<string, number>();
  /** Every URL fetched, and the init it was fetched with. */
  urls: { url: string; init?: RequestInit }[] = [];
  n = 0;

  private async sha(kind: string, data: string): Promise<string> {
    return (await sha256Hex(new TextEncoder().encode(kind + (this.n++) + data))).slice(0, 40);
  }

  async commitFiles(files: Record<string, Uint8Array>): Promise<string> {
    const base = this.ref ? new Map(this.trees.get(this.commits.get(this.ref)!.tree)!) : new Map<string, string>();
    for (const [p, bytes] of Object.entries(files)) {
      const s = await this.sha('blob', p);
      this.blobs.set(s, bytes);
      base.set(p, s);
    }
    const t = await this.sha('tree', '');
    this.trees.set(t, base);
    const c = await this.sha('commit', '');
    this.commits.set(c, { tree: t, parents: this.ref ? [this.ref] : [] });
    this.ref = c;
    return c;
  }

  private isAncestor(anc: string, c: string): boolean {
    const seen = [c];
    while (seen.length) {
      const x = seen.pop()!;
      if (x === anc) return true;
      seen.push(...(this.commits.get(x)?.parents ?? []));
    }
    return false;
  }

  fetch: typeof fetch = async (input, init) => {
    this.urls.push({ url: String(input), init });
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const path = url.pathname.replace('/repos/me/budget', '');
    const res = await this.handle(method, path + url.search, headers, init?.body ? JSON.parse(String(init.body)) : undefined);
    this.calls.push({ method, path, status: res.status, headers });
    return res;
  };

  private r(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
    return new Response(status === 304 || body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'github-authentication-token-expiration': '2027-12-01 12:00:00 UTC', ...headers },
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handle(method: string, path: string, headers: Record<string, string>, body: any): Promise<Response> {
    if (this.offline) throw new TypeError('Failed to fetch');
    if (headers.Authorization !== 'Bearer good-token') return this.r(401, { message: 'Bad credentials' });
    if (headers['X-GitHub-Api-Version'] !== '2022-11-28') return this.r(400, { message: 'version' });
    if (this.failWith && this.failWith.match.test(`${method} ${path}`)) {
      const f = this.failWith;
      if (!f.times || --f.times <= 0) this.failWith = null;
      return this.r(f.status, { message: 'nope' }, f.headers);
    }
    let m: RegExpMatchArray | null;
    if (method === 'GET' && path === '') return this.r(200, { private: this.isPrivate, permissions: { push: true } });
    if (method === 'GET' && path === '/git/ref/heads/main') {
      if (!this.ref) return this.r(409, { message: 'Git Repository is empty.' });
      const etag = `"${this.ref}"`;
      if (headers['If-None-Match'] === etag) return this.r(304);
      return this.r(200, { object: { sha: this.ref } }, { etag });
    }
    if (method === 'GET' && (m = path.match(/^\/git\/commits\/(\w+)$/))) {
      const c = this.commits.get(m[1]);
      return c ? this.r(200, { tree: { sha: c.tree } }) : this.r(404, {});
    }
    if (method === 'GET' && (m = path.match(/^\/git\/trees\/(\w+)\?recursive=1$/))) {
      const t = this.trees.get(m[1]);
      if (!t) return this.r(404, {});
      const dirs = new Set([...t.keys()].flatMap((p) => p.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
      return this.r(200, {
        truncated: false,
        tree: [
          ...[...dirs].map((d) => ({ path: d, type: 'tree', sha: 'x', mode: '040000' })),
          ...[...t].map(([p, s]) => ({ path: p, type: 'blob', sha: s, mode: '100644', size: this.fakeSize.get(p) ?? this.blobs.get(s)?.length })),
        ],
      });
    }
    if (method === 'GET' && (m = path.match(/^\/git\/blobs\/(\w+)$/))) {
      const b = this.blobs.get(m[1]);
      if (!b) return this.r(404, {});
      return this.r(200, { encoding: 'base64', content: toBase64(b).replace(/(.{60})/g, '$1\n') });
    }
    if (!this.canWrite && method !== 'GET') return this.r(403, { message: 'Resource not accessible by personal access token' });
    if (method === 'PUT' && (m = path.match(/^\/contents\/(.+)$/))) {
      if (this.ref) return this.r(422, { message: 'sha required' });
      await this.commitFiles({ [decodeURIComponent(m[1])]: fromBase64(body.content) });
      return this.r(201, {});
    }
    if (method === 'POST' && path === '/git/blobs') {
      if (!this.ref) return this.r(409, { message: 'Git Repository is empty.' });
      const s = await this.sha('blob', '');
      this.blobs.set(s, body.encoding === 'base64' ? fromBase64(body.content) : new TextEncoder().encode(body.content));
      return this.r(201, { sha: s });
    }
    if (method === 'POST' && path === '/git/trees') {
      const base = new Map(this.trees.get(body.base_tree) ?? []);
      for (const e of body.tree) base.set(e.path, e.sha);
      const s = await this.sha('tree', '');
      this.trees.set(s, base);
      return this.r(201, { sha: s });
    }
    if (method === 'POST' && path === '/git/commits') {
      const s = await this.sha('commit', '');
      this.commits.set(s, { tree: body.tree, parents: body.parents });
      return this.r(201, { sha: s });
    }
    if (method === 'PATCH' && path === '/git/refs/heads/main') {
      if (this.beforePatch) {
        const f = this.beforePatch;
        this.beforePatch = null;
        await f();
      }
      if (this.ref && !this.isAncestor(this.ref, body.sha)) return this.r(422, { message: 'Update is not a fast forward' });
      this.ref = body.sha;
      return this.r(200, { object: { sha: body.sha } });
    }
    return this.r(404, { message: 'Not Found' });
  }

  filesAtHead(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    if (!this.ref) return out;
    for (const [p, s] of this.trees.get(this.commits.get(this.ref)!.tree)!) out.set(p, this.blobs.get(s)!);
    return out;
  }
}

const mk = (gh: FakeGitHub, token = 'good-token') =>
  new GitHubTransport({ owner: 'me', repo: 'budget', token, fetchImpl: gh.fetch });

describe('GitHubTransport', () => {
  it('bootstraps an empty repo, then reads and writes with one commit per putMany', async () => {
    const gh = new FakeGitHub();
    const t = mk(gh);
    expect(await t.list('')).toEqual([]);
    expect(await t.get('a.txt')).toBeNull();
    const enc = new TextEncoder();
    await t.putMany([{ path: 'keys/keyring.json', bytes: enc.encode('k') }, { path: 'devices/a/1.bin', bytes: new Uint8Array([0, 255, 7]) }], 'sync');
    expect(gh.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect([...gh.filesAtHead().keys()].sort()).toEqual(['devices/a/1.bin', 'keys/keyring.json']);

    const commitsBefore = gh.commits.size;
    await t.putMany([{ path: 'devices/a/2.bin', bytes: new Uint8Array([1]) }, { path: 'devices/a/3.bin', bytes: new Uint8Array([2]) }], 'sync');
    expect(gh.commits.size).toBe(commitsBefore + 1);

    const fresh = mk(gh);
    const listed = await fresh.list('devices/');
    expect(listed.map((x) => x.path)).toEqual(['devices/a/1.bin', 'devices/a/2.bin', 'devices/a/3.bin']);
    expect(await fresh.get('devices/a/1.bin')).toEqual(new Uint8Array([0, 255, 7]));
    expect(await fresh.get('devices/zzz')).toBeNull();
  });

  it('uses ETag: an unchanged branch costs one 304 and no tree fetch', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'devices/a/1.bin': new Uint8Array([1]) });
    const t = mk(gh);
    await t.list('devices/');
    gh.calls = [];
    expect((await t.list('devices/')).length).toBe(1);
    expect(gh.calls.map((c) => `${c.status} ${c.method} ${c.path}`)).toEqual(['304 GET /git/ref/heads/main']);
    await gh.commitFiles({ 'devices/b/1.bin': new Uint8Array([2]) });
    expect((await t.list('devices/')).length).toBe(2);
  });

  it('retries once when another device moved the branch (422)', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'keys/keyring.json': new Uint8Array([1]) });
    const t = mk(gh);
    gh.beforePatch = async () => {
      await gh.commitFiles({ 'devices/other/1.bin': new Uint8Array([9]) });
    };
    await t.putMany([{ path: 'devices/me/1.bin', bytes: new Uint8Array([5]) }], 'sync');
    expect([...gh.filesAtHead().keys()].sort()).toEqual(['devices/me/1.bin', 'devices/other/1.bin', 'keys/keyring.json']);
  });

  it('maps errors to plain messages', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'x': new Uint8Array([1]) });
    const err = (p: Promise<unknown>) => p.then(() => null, (e) => e as GitHubError);

    let e = await err(mk(gh, 'bad').list(''));
    expect(e).toBeInstanceOf(GitHubError);
    expect(e!.code).toBe('bad_token');
    expect(e!.message).toMatch(/expired/);

    gh.offline = true;
    e = await err(mk(gh).list(''));
    expect(e!.code).toBe('offline');
    gh.offline = false;

    const reset = Math.floor(Date.now() / 1000) + 600;
    gh.failWith = { match: /ref\/heads/, status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } };
    e = await err(mk(gh).list(''));
    expect(e!.code).toBe('rate_limited');
    expect(e!.resetAt?.getTime()).toBe(reset * 1000);
    expect(e!.message).toMatch(/slow down/);

    gh.failWith = { match: /^GET (\/git\/ref\/heads\/main)?$/, status: 404, times: 2 };
    e = await err(mk(gh).list(''));
    expect(e!.code).toBe('not_found');
    expect(e!.message).toContain('me/budget');

    gh.failWith = { match: /ref\/heads/, status: 403 };
    e = await err(mk(gh).list(''));
    expect(e!.code).toBe('no_access');

    gh.failWith = { match: /ref\/heads/, status: 502 };
    expect((await err(mk(gh).list('')))!.code).toBe('server');

    gh.canWrite = false;
    e = await err(mk(gh).putMany([{ path: 'y', bytes: new Uint8Array([1]) }], 'sync'));
    expect(e!.code).toBe('no_access');
    expect(e!.message).toMatch(/Read and write/);
  });

  it('checkAccess reports write access, privacy and token expiry', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'x': new Uint8Array([1]) });
    const ok = await mk(gh).checkAccess();
    expect(ok).toMatchObject({ ok: true, canWrite: true, isPrivate: true });
    expect(ok.expiresAt?.toISOString()).toBe('2027-12-01T12:00:00.000Z');

    gh.canWrite = false;
    expect(await mk(gh).checkAccess()).toMatchObject({ ok: false, canWrite: false });
    gh.canWrite = true;
    gh.isPrivate = false;
    expect((await mk(gh).checkAccess()).message).toMatch(/public/);
    const bad = await mk(gh, 'nope').checkAccess();
    expect(bad).toMatchObject({ ok: false, canWrite: false });
    expect(bad.error?.code).toBe('bad_token');
  });

  it('runs the full sync engine end to end', async () => {
    const gh = new FakeGitHub();
    const dek = await generateDataKey();
    const code = newRecoveryCode();
    const ta = mk(gh);
    await setupSync(ta, dek, code);
    const tb = mk(gh);
    const dekB = await joinSync(tb, code);
    expect(await sameKey(dek, dekB)).toBe(true);

    const a = new SimDevice('phone', dek, ta, 'Phone');
    const b = new SimDevice('pc', dekB, tb, 'PC');
    a.edit('t1', 'payee', 'Groceries');
    await a.doSync();
    b.edit('t2', 'payee', 'Rent');
    await b.doSync();
    await a.doSync();
    expect(a.state()).toEqual(b.state());
    expect(Object.keys(a.state()).sort()).toEqual(['t1', 't2']);
    // Nothing readable reaches GitHub.
    for (const [p, bytes] of gh.filesAtHead()) {
      if (p.startsWith('devices/')) expect(new TextDecoder().decode(bytes)).not.toMatch(/Groceries|Rent|Phone/);
    }
  });
});

describe('GitHubTransport hardening', () => {
  it('never overwrites a file another tab or device created during the push (422 race)', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'keys/keyring.json': new Uint8Array([1]) });
    const t = mk(gh);
    gh.beforePatch = async () => {
      // Another tab of this same device wins the race for the same batch number.
      await gh.commitFiles({ 'devices/me/1.bin': new Uint8Array([7, 7, 7]) });
    };
    const e = await t.putMany([{ path: 'devices/me/1.bin', bytes: new Uint8Array([5]) }], 'sync').then(() => null, (x) => x as GitHubError);
    expect(e).toBeInstanceOf(GitHubError);
    expect(e!.code).toBe('conflict');
    expect(gh.filesAtHead().get('devices/me/1.bin')).toEqual(new Uint8Array([7, 7, 7]));
  });

  it('refuses to replace an existing file even without a race', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'keys/keyring.json': new Uint8Array([1]) });
    const e = await mk(gh).putMany([{ path: 'keys/keyring.json', bytes: new Uint8Array([2]) }], 'sync').then(() => null, (x) => x as GitHubError);
    expect(e?.code).toBe('conflict');
    expect(gh.filesAtHead().get('keys/keyring.json')).toEqual(new Uint8Array([1]));
  });

  it('refuses a huge file before downloading it', async () => {
    const gh = new FakeGitHub();
    await gh.commitFiles({ 'devices/x/1.bin': new Uint8Array([1]) });
    gh.fakeSize.set('devices/x/1.bin', 500 * 1024 * 1024);
    const t = mk(gh);
    await t.list('devices/');
    gh.calls = [];
    const e = await t.get('devices/x/1.bin').then(() => null, (x) => x as GitHubError);
    expect(e?.code).toBe('too_large');
    expect(gh.calls.some((c) => c.path.startsWith('/git/blobs/'))).toBe(false);
  });

  it('sends the token only to api.github.com, only in a header, without cookies or referrer', async () => {
    const gh = new FakeGitHub();
    const t = new GitHubTransport({ owner: 'me', repo: 'budget', token: 'good-token', fetchImpl: gh.fetch });
    await setupSync(t, await generateDataKey(), newRecoveryCode());
    await t.list('');
    await t.checkAccess();
    expect(gh.urls.length).toBeGreaterThan(3);
    for (const { url, init } of gh.urls) {
      expect(new URL(url).origin).toBe('https://api.github.com');
      expect(url).not.toContain('good-token');
      expect(init?.credentials).toBe('omit');
      expect(init?.referrerPolicy).toBe('no-referrer');
      expect(String(init?.body ?? '')).not.toContain('good-token');
    }
  });

  it('rejects malformed tokens, repo and branch names before any request', async () => {
    const gh = new FakeGitHub();
    const make = (o: Partial<{ owner: string; repo: string; token: string; branch: string }>) => () =>
      new GitHubTransport({ owner: 'me', repo: 'budget', token: 'good-token', fetchImpl: gh.fetch, ...o });
    expect(make({ token: 'abc\r\nX-Evil: 1' })).toThrow(GitHubError);
    expect(make({ token: '' })).toThrow(/token/);
    expect(make({ repo: '..' })).toThrow(GitHubError);
    expect(make({ owner: 'a/b' })).toThrow(GitHubError);
    expect(make({ branch: '../../x' })).toThrow(GitHubError);
    expect(make({ branch: 'main?x=1' })).toThrow(GitHubError);
    expect(gh.urls).toHaveLength(0);
  });
});
