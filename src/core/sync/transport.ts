// Where sync files live. The engine only needs list / get / putMany.
// Every file is already encrypted before it reaches a Transport.

import { sha256Hex } from '../crypto';

export interface Transport {
  /** Every file whose path starts with `prefix`. `sha` changes whenever the content does. */
  list(prefix: string): Promise<{ path: string; sha: string }[]>;
  /** File bytes, or null if there is no such file. */
  get(path: string): Promise<Uint8Array | null>;
  /** Create several new files as one atomic change. Files are never replaced: if any of the
   *  paths already exists (e.g. another tab or device got there first), nothing is written and a
   *  TransportConflict is thrown. Sync files are append-only, so this keeps a race from silently
   *  overwriting a batch. */
  putMany(files: { path: string; bytes: Uint8Array }[], message: string): Promise<void>;
}

/** putMany refused because a path already exists. Safe to retry after the next pull. */
export class TransportConflict extends Error {
  readonly code = 'conflict';
  constructor(message = 'Another device or tab saved at the same moment. Try syncing again.') {
    super(message);
    this.name = 'TransportConflict';
  }
}

/** In-memory Transport for tests, with helpers to simulate an attacker or a broken server. */
export class FakeTransport implements Transport {
  files = new Map<string, Uint8Array>();
  /** Number of putMany calls (commits). */
  commits = 0;
  /** Set to make the next call(s) fail, e.g. to simulate being offline. */
  failNext: Error | null = null;

  private check(): void {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
  }

  async list(prefix: string): Promise<{ path: string; sha: string }[]> {
    this.check();
    const out: { path: string; sha: string }[] = [];
    for (const [path, bytes] of this.files) {
      if (path.startsWith(prefix)) out.push({ path, sha: await sha256Hex(bytes) });
    }
    return out.sort((a, c) => (a.path < c.path ? -1 : a.path > c.path ? 1 : 0));
  }

  async get(path: string): Promise<Uint8Array | null> {
    this.check();
    const v = this.files.get(path);
    return v ? v.slice() : null;
  }

  async putMany(files: { path: string; bytes: Uint8Array }[], _message: string): Promise<void> {
    this.check();
    if (files.some((f) => this.files.has(f.path))) throw new TransportConflict();
    for (const f of files) this.files.set(f.path, f.bytes.slice());
    this.commits++;
  }

  // ---- test helpers

  deleteFile(path: string): void {
    this.files.delete(path);
  }

  /** Flip one byte (default: the last one) of a stored file. */
  tamper(path: string, index?: number): void {
    const v = this.files.get(path);
    if (!v) throw new Error(`no file ${path}`);
    const i = index ?? v.length - 1;
    v[i] ^= 0x01;
  }

  /** Replace a file's bytes outright (e.g. copy another device's file in). */
  overwrite(path: string, bytes: Uint8Array): void {
    this.files.set(path, bytes.slice());
  }

  /** Copy of all files, for a later rollback(). */
  snapshot(): Map<string, Uint8Array> {
    return new Map([...this.files].map(([k, v]) => [k, v.slice()]));
  }

  /** Put the store back to an earlier snapshot (simulates a server serving old data). */
  rollback(snap: Map<string, Uint8Array>): void {
    this.files = new Map([...snap].map(([k, v]) => [k, v.slice()]));
  }
}
