// Transport over a private GitHub repo, using the Git Data API.
// Reads:  GET git/ref/heads/<branch> (ETag; 304s are free), git/commits/<sha>, git/trees/<sha>?recursive=1, git/blobs/<sha>.
// Writes: POST git/blobs, POST git/trees (base_tree), POST git/commits, PATCH git/refs/heads/<branch>
//         (fast-forward only; on 422 re-read the branch and retry once).
// Empty repo: the first file is created with PUT /contents/<path>, then the normal path continues.
//
// Only ciphertext ever goes to GitHub. The token is sent only to https://api.github.com.

import { MAX_BLOB_BYTES, fromBase64, toBase64 } from '../crypto';
import type { Transport } from './transport';

export type GitHubErrorCode =
  | 'bad_token'
  | 'no_access'
  | 'not_found'
  | 'rate_limited'
  | 'offline'
  | 'conflict'
  | 'too_large'
  | 'server'
  | 'unknown';

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  readonly status?: number;
  /** For rate_limited: when GitHub will accept requests again. */
  readonly resetAt?: Date;
  constructor(code: GitHubErrorCode, message: string, status?: number, resetAt?: Date) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.status = status;
    this.resetAt = resetAt;
  }
}

export interface GitHubOptions {
  owner: string;
  repo: string;
  token: string;
  branch?: string;
  fetchImpl?: typeof fetch;
  /** Commit author shown on GitHub. Fixed so commits reveal nothing. */
  author?: { name: string; email: string };
}

export interface AccessCheck {
  ok: boolean;
  canWrite: boolean;
  /** When the token stops working, if GitHub tells us (not always readable from a browser). */
  expiresAt?: Date;
  /** false = the repo is public. Files are still encrypted, but a private repo is strongly advised. */
  isPrivate?: boolean;
  /** Plain-language problem, when ok is false or something needs attention. */
  message?: string;
  error?: GitHubError;
}

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  mode?: string;
  size?: number;
}

const API = 'https://api.github.com';
const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^(?!.*\.\.)[A-Za-z0-9._-][A-Za-z0-9._/-]{0,99}$/;
/** Visible ASCII only: a token can never smuggle a header line break or odd bytes. */
const TOKEN_RE = /^[\x21-\x7e]{1,500}$/;
/** Largest file we will download: a real sync file is never bigger than this. */
const MAX_FILE_BYTES = MAX_BLOB_BYTES + 0x10000;
/** Keep at most this many bytes of downloaded files in memory. */
const BLOB_CACHE_BYTES = 8 * 1024 * 1024;

function fmtTime(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Parse GitHub's "github-authentication-token-expiration" header ("2027-12-01 12:00:00 UTC"). */
function parseExpiry(v: string | null): Date | undefined {
  if (!v) return undefined;
  const m = v.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{4}|Z)?$/);
  if (!m) return undefined;
  const tz = !m[3] || m[3] === 'UTC' || m[3] === 'Z' ? 'Z' : `${m[3].slice(0, 3)}:${m[3].slice(3)}`;
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return isNaN(d.getTime()) ? undefined : d;
}

export class GitHubTransport implements Transport {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  private token: string;
  private f: typeof fetch;
  private author: { name: string; email: string };

  // caches
  private refEtag: string | null = null;
  private head: string | null = null; // commit sha of the branch, null = empty / no branch
  private treeOf = new Map<string, string>(); // commit sha -> tree sha
  private entriesOf = new Map<string, TreeEntry[]>(); // commit sha -> blob entries
  private blobs = new Map<string, Uint8Array>(); // blob sha -> bytes (immutable)
  /** Last token expiry seen in a response header. */
  tokenExpiresAt?: Date;

  constructor(opts: GitHubOptions) {
    if (!NAME_RE.test(opts.owner) || !NAME_RE.test(opts.repo) || opts.owner === '..' || opts.repo === '..' || opts.owner === '.' || opts.repo === '.') {
      throw new GitHubError('not_found', 'The repo name does not look right. Use the form owner/repo.');
    }
    const branch = opts.branch ?? 'main';
    if (!BRANCH_RE.test(branch)) throw new GitHubError('not_found', 'The branch name does not look right.');
    const token = String(opts.token ?? '').trim();
    if (!TOKEN_RE.test(token)) {
      throw new GitHubError('bad_token', 'That sync key (token) does not look right. Copy it again from GitHub, with no spaces.');
    }
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.branch = branch;
    this.token = token;
    this.f = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.author = opts.author ?? { name: 'sync', email: 'sync@example.invalid' };
  }

  private url(p: string, owner = this.owner, repo = this.repo): string {
    // The token is only ever sent to this one origin, in a header (never in a URL).
    return `${API}/repos/${owner}/${repo}${p}`;
  }

  private blobCacheBytes = 0;
  private cacheBlob(sha: string, bytes: Uint8Array): void {
    if (bytes.length > BLOB_CACHE_BYTES) return;
    if (this.blobCacheBytes + bytes.length > BLOB_CACHE_BYTES) {
      this.blobs.clear();
      this.blobCacheBytes = 0;
    }
    this.blobs.set(sha, bytes);
    this.blobCacheBytes += bytes.length;
  }

  private async raw(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
    target?: { owner: string; repo: string },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.f(this.url(path, target?.owner, target?.repo), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // Our own ETag handling; never let the browser serve a stale branch head.
        cache: 'no-store',
        // No cookies, no Referer: GitHub learns nothing about where the app is hosted.
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      throw new GitHubError('offline', 'Could not reach GitHub. Check your internet connection and try again.');
    }
    const exp = parseExpiry(res.headers.get('github-authentication-token-expiration'));
    if (exp) this.tokenExpiresAt = exp;
    return res;
  }

  /** Turn a failed response into a GitHubError with a plain message. */
  private async fail(res: Response, what: 'repo' | 'write' | 'read' = 'read'): Promise<GitHubError> {
    const s = res.status;
    let msg = '';
    try {
      msg = String(((await res.json()) as { message?: string }).message ?? '');
    } catch {
      /* ignore */
    }
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = res.headers.get('x-ratelimit-reset');
    const retryAfter = res.headers.get('retry-after');
    if (s === 429 || (s === 403 && (remaining === '0' || /rate limit/i.test(msg)))) {
      const at = reset
        ? new Date(Number(reset) * 1000)
        : retryAfter
          ? new Date(Date.now() + Number(retryAfter) * 1000)
          : undefined;
      return new GitHubError(
        'rate_limited',
        at ? `GitHub asked us to slow down. Sync will work again after ${fmtTime(at)}.` : 'GitHub asked us to slow down. Try again in a few minutes.',
        s,
        at,
      );
    }
    if (s === 401) {
      return new GitHubError('bad_token', 'GitHub did not accept the sync key (token). It may be mistyped or expired. Make a new one and paste it in.', s);
    }
    if (s === 403) {
      return new GitHubError(
        'no_access',
        what === 'write'
          ? 'The sync key (token) can read this repo but not save to it. Give it "Contents: Read and write" access.'
          : 'The sync key (token) is not allowed to use this repo. Make sure it has access to this repo with "Contents: Read and write".',
        s,
      );
    }
    if (s === 404) {
      return new GitHubError(
        'not_found',
        `Could not find the repo ${this.owner}/${this.repo}. Check the name, and that the sync key (token) was given access to it.`,
        s,
      );
    }
    if (s === 409 || s === 422) return new GitHubError('conflict', 'Another device saved at the same moment. Try syncing again.', s);
    if (s >= 500) return new GitHubError('server', 'GitHub is having trouble right now. Try again later.', s);
    return new GitHubError('unknown', `GitHub returned an unexpected answer (${s}).`, s);
  }

  private async json<T>(method: string, path: string, body?: unknown, what: 'read' | 'write' = 'read'): Promise<T> {
    const res = await this.raw(method, path, body);
    if (!res.ok) throw await this.fail(res, what);
    return (await res.json()) as T;
  }

  // ------------------------------------------------------------ reading

  /** Current branch head (commit sha) or null if the repo/branch is empty. Uses ETag. */
  private async readHead(fresh = false): Promise<string | null> {
    const extra: Record<string, string> = {};
    if (!fresh && this.refEtag) extra['If-None-Match'] = this.refEtag;
    const res = await this.raw('GET', `/git/ref/heads/${this.branch}`, undefined, extra);
    if (res.status === 304) return this.head;
    if (res.status === 409) {
      // "Git Repository is empty."
      this.head = null;
      this.refEtag = null;
      return null;
    }
    if (res.status === 404) {
      // Either the branch does not exist yet, or the repo is missing / not visible.
      const repo = await this.raw('GET', '');
      if (!repo.ok) throw await this.fail(repo, 'repo');
      this.head = null;
      this.refEtag = null;
      return null;
    }
    if (!res.ok) throw await this.fail(res);
    const data = (await res.json()) as { object?: { sha?: string } };
    const sha = data.object?.sha;
    if (!sha) throw new GitHubError('unknown', 'GitHub returned an unexpected answer for the branch.');
    this.head = sha;
    this.refEtag = res.headers.get('etag');
    return sha;
  }

  private async treeSha(commit: string): Promise<string> {
    let t = this.treeOf.get(commit);
    if (!t) {
      const c = await this.json<{ tree: { sha: string } }>('GET', `/git/commits/${commit}`);
      t = c.tree.sha;
      this.treeOf.set(commit, t);
    }
    return t;
  }

  private async entries(commit: string): Promise<TreeEntry[]> {
    const cached = this.entriesOf.get(commit);
    if (cached) return cached;
    const tree = await this.treeSha(commit);
    const data = await this.json<{ tree: TreeEntry[]; truncated?: boolean }>('GET', `/git/trees/${tree}?recursive=1`);
    if (data.truncated) throw new GitHubError('unknown', 'The sync repo has too many files for GitHub to list.');
    const blobs = data.tree.filter((e) => e.type === 'blob');
    this.entriesOf.clear(); // keep only the latest
    this.entriesOf.set(commit, blobs);
    return blobs;
  }

  async list(prefix: string): Promise<{ path: string; sha: string }[]> {
    const head = await this.readHead();
    if (!head) return [];
    return (await this.entries(head))
      .filter((e) => e.path.startsWith(prefix))
      .map((e) => ({ path: e.path, sha: e.sha }))
      .sort((a, c) => (a.path < c.path ? -1 : a.path > c.path ? 1 : 0));
  }

  async get(path: string): Promise<Uint8Array | null> {
    const head = this.head ?? (await this.readHead());
    if (!head) return null;
    const e = (await this.entries(head)).find((x) => x.path === path);
    if (!e) return null;
    const hit = this.blobs.get(e.sha);
    if (hit) return hit.slice();
    // A hostile repo could hold a huge file to exhaust memory: refuse before downloading it.
    if (typeof e.size === 'number' && e.size > MAX_FILE_BYTES) {
      throw new GitHubError('too_large', `A file in the sync repo (${path}) is far too big to be a sync file. Sync is paused; check the repo on GitHub.`);
    }
    const data = await this.json<{ content: string; encoding: string }>('GET', `/git/blobs/${e.sha}`);
    if (data.encoding !== 'base64') throw new GitHubError('unknown', 'GitHub returned a file in an unexpected format.');
    if (data.content.length > (MAX_FILE_BYTES / 3) * 4 + 1_000_000) {
      throw new GitHubError('too_large', `A file in the sync repo (${path}) is far too big to be a sync file. Sync is paused; check the repo on GitHub.`);
    }
    const bytes = fromBase64(data.content);
    this.cacheBlob(e.sha, bytes);
    return bytes.slice();
  }

  // ------------------------------------------------------------ writing

  /** Refuse to replace a file that already exists (sync files are append-only). */
  private async assertNew(head: string, paths: string[]): Promise<void> {
    const have = new Set((await this.entries(head)).map((e) => e.path));
    if (paths.some((p) => have.has(p))) {
      throw new GitHubError('conflict', 'Another device or tab saved at the same moment. Try syncing again.');
    }
  }

  async putMany(files: { path: string; bytes: Uint8Array }[], message: string): Promise<void> {
    if (files.length === 0) return;
    let rest = files;
    let head = await this.readHead(true);
    if (head) await this.assertNew(head, files.map((f) => f.path));
    if (!head) {
      // Empty repo or branch: the Git Data API cannot create the first commit, the contents API can.
      const [first, ...others] = files;
      const res = await this.raw('PUT', `/contents/${first.path.split('/').map(encodeURIComponent).join('/')}`, {
        message,
        content: toBase64(first.bytes),
        branch: this.branch,
        committer: this.author,
        author: this.author,
      });
      if (!res.ok) throw await this.fail(res, 'write');
      rest = others;
      head = await this.readHead(true);
      if (!head) throw new GitHubError('unknown', 'GitHub did not create the first file.');
      if (rest.length === 0) return;
    }

    const blobShas = await Promise.all(
      rest.map((f) =>
        this.json<{ sha: string }>('POST', '/git/blobs', { content: toBase64(f.bytes), encoding: 'base64' }, 'write').then((r) => r.sha),
      ),
    );
    const treeItems = rest.map((f, i) => ({ path: f.path, mode: '100644', type: 'blob', sha: blobShas[i] }));

    for (let attempt = 0; attempt < 2; attempt++) {
      const baseTree = await this.treeSha(head);
      const tree = await this.json<{ sha: string }>('POST', '/git/trees', { base_tree: baseTree, tree: treeItems }, 'write');
      const commit = await this.json<{ sha: string }>(
        'POST',
        '/git/commits',
        { message, tree: tree.sha, parents: [head], author: this.author, committer: this.author },
        'write',
      );
      const res = await this.raw('PATCH', `/git/refs/heads/${this.branch}`, { sha: commit.sha, force: false });
      if (res.ok) {
        this.head = commit.sha;
        this.refEtag = null;
        this.treeOf.set(commit.sha, tree.sha);
        return;
      }
      if (res.status !== 422 || attempt === 1) throw await this.fail(res, 'write');
      // Someone else moved the branch: rebuild on top of the new head (each device writes only its
      // own folder), unless they wrote one of our paths (another tab of this device): then stop.
      const h = await this.readHead(true);
      if (!h) throw new GitHubError('conflict', 'The sync repo changed unexpectedly. Try syncing again.');
      head = h;
      await this.assertNew(head, rest.map((f) => f.path));
    }
  }

  // ------------------------------------------------------------ setup screen

  /**
   * True if this token can write to some *other* repo (e.g. the repo that hosts this app's code).
   * A token that can push to the app's own repo would let a thief publish a booby-trapped app
   * to every device, so setup refuses it. Probes with a harmless, unreferenced empty blob.
   */
  async canWriteRepo(owner: string, repo: string): Promise<boolean> {
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || owner === '..' || repo === '..' || owner === '.' || repo === '.') return false;
    const res = await this.raw('POST', '/git/blobs', { content: '', encoding: 'utf-8' }, {}, { owner, repo });
    // 409 = empty repo: the blob API cannot answer; assume the worst.
    return res.ok || res.status === 409;
  }

  /** Check the token and repo for the setup screen. Never throws for GitHub problems. */
  async checkAccess(): Promise<AccessCheck> {
    try {
      const res = await this.raw('GET', '');
      if (!res.ok) {
        const error = await this.fail(res, 'repo');
        return { ok: false, canWrite: false, message: error.message, error, expiresAt: this.tokenExpiresAt };
      }
      const repo = (await res.json()) as { private?: boolean; permissions?: { push?: boolean } };
      const isPrivate = repo.private !== false;
      // The repo's "permissions" reflect the *user*, not a fine-grained token. Probe a harmless
      // write: an unreferenced empty blob is cleaned up by GitHub and changes nothing visible.
      let canWrite = !!repo.permissions?.push;
      const probe = await this.raw('POST', '/git/blobs', { content: '', encoding: 'utf-8' });
      if (probe.status === 201 || probe.ok) canWrite = true;
      else if (probe.status === 403 || probe.status === 404) canWrite = false;
      // 409 = empty repo: cannot probe, keep the repo permission as the best guess.
      const out: AccessCheck = { ok: canWrite, canWrite, isPrivate, expiresAt: this.tokenExpiresAt };
      if (!canWrite) out.message = 'The sync key (token) can read this repo but not save to it. Give it "Contents: Read and write" access.';
      else if (!isPrivate) out.message = 'This repo is public. Your files are encrypted, but please make the repo private.';
      return out;
    } catch (e) {
      const error = e instanceof GitHubError ? e : new GitHubError('unknown', 'Something went wrong talking to GitHub.');
      return { ok: false, canWrite: false, message: error.message, error };
    }
  }
}

/** Link to GitHub's page for making a fine-grained token (for the setup screen). */
export const NEW_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
