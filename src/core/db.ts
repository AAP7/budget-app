// Tiny IndexedDB wrapper: an append-only op log plus a small key-value store.
// When opened with a CryptoKey every stored value is AES-GCM encrypted (crypto.ts), so a
// copied browser profile reveals nothing without the key. Without a key (tests) values are
// stored as plain objects. Record keys are opaque numbers / fixed names, never data.
import { decryptJSON, encryptJSON } from './crypto';
import type { Op } from './types';

const VERSION = 1;
const OPS = 'ops';
const KV = 'kv';
const PLAIN = 'plain';

interface OpRecord {
  /** True when this device wrote the op (used by sync to find what to push). */
  own: boolean;
  /** The op, or its encryption {iv, ct}. */
  data: unknown;
}

export interface StoredOp {
  /** Position in the log (monotonic, never reused). */
  seq: number;
  own: boolean;
  op: Op;
}

export interface DB {
  readonly name: string;
  readonly encrypted: boolean;
  /** Append ops in one transaction. Returns their seqs. */
  addOps(entries: { op: Op; own: boolean }[]): Promise<number[]>;
  allOps(): Promise<StoredOp[]>;
  /** Own ops with seq > after, and the highest seq returned (or `after` if none). */
  ownOpsAfter(after: number): Promise<{ seq: number; ops: Op[] }>;
  clearOps(): Promise<void>;
  /** Clear the log and append `entries` in ONE transaction (all or nothing). Returns new seqs. */
  replaceOps(entries: { op: Op; own: boolean }[]): Promise<number[]>;
  /** Encrypted (when keyed) key-value store. */
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  /** Never-encrypted key-value store, for things needed before unlock (wrapped keys, salts). */
  getPlain<T>(key: string): Promise<T | undefined>;
  setPlain(key: string, value: unknown): Promise<void>;
  delPlain(key: string): Promise<void>;
  close(): void;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

/**
 * Open (or create) the database. Upgrades only ever ADD missing stores: never delete or clear one,
 * so a new release can't lose data. If a newer release already upgraded this database and an older
 * copy of the app is running (a rolled-back deploy, a stale offline copy), the database is opened
 * at whatever version it has instead of failing, since the stores this version needs are all there.
 */
function openRaw(name: string, version: number | null): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = version === null ? indexedDB.open(name) : indexedDB.open(name, version);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(OPS)) db.createObjectStore(OPS, { autoIncrement: true });
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
      if (!db.objectStoreNames.contains(PLAIN)) db.createObjectStore(PLAIN);
    };
    r.onsuccess = () => {
      const db = r.result;
      if (![OPS, KV, PLAIN].every((s) => db.objectStoreNames.contains(s))) {
        db.close();
        reject(new Error('This budget was saved by a different version of the app. Reload to update.'));
        return;
      }
      // Let another tab's upgrade or wipe go ahead instead of blocking it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    r.onerror = () => {
      if (version !== null && r.error?.name === 'VersionError') {
        openRaw(name, null).then(resolve, reject);
        return;
      }
      reject(r.error);
    };
    r.onblocked = () => reject(new Error('The app is open in another tab. Close it and try again.'));
  });
}

/** Delete the whole database (wipe this device). */
export function deleteDB(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
    r.onblocked = () => resolve();
  });
}

export async function openDB(name: string, key?: CryptoKey): Promise<DB> {
  const idb = await openRaw(name, VERSION);

  // All crypto happens outside IDB transactions (an await on WebCrypto would auto-commit them).
  const seal = (value: unknown, aad: string) => (key ? encryptJSON(key, value, aad) : Promise.resolve(value));
  const open = <T>(data: unknown, aad: string): Promise<T> =>
    key ? decryptJSON<T>(key, data as { iv: string; ct: string }, aad) : Promise.resolve(data as T);

  // The `own` flag sits outside the ciphertext, so it is bound in as AAD: flipping it in a
  // copied profile makes the record fail to open instead of changing what sync pushes.
  const opAad = (own: boolean) => (own ? 'op:own' : 'op:remote');
  async function openOp(v: OpRecord): Promise<Op> {
    if (!key) return v.data as Op;
    try {
      return await open<Op>(v.data, opAad(v.own));
    } catch (err) {
      // Records written before `own` was bound used the plain 'op' AAD.
      try {
        return await open<Op>(v.data, 'op');
      } catch {
        throw err;
      }
    }
  }

  async function readOps(range?: IDBKeyRange): Promise<StoredOp[]> {
    const tx = idb.transaction(OPS, 'readonly');
    const store = tx.objectStore(OPS);
    const [keys, values] = await Promise.all([
      req(store.getAllKeys(range)) as Promise<number[]>,
      req(store.getAll(range)) as Promise<OpRecord[]>,
    ]);
    const ops = await Promise.all(values.map((v) => openOp(v)));
    return keys.map((seq, i) => ({ seq, own: values[i].own, op: ops[i] }));
  }

  async function kvGet<T>(storeName: string, k: string, decrypt: boolean): Promise<T | undefined> {
    const tx = idb.transaction(storeName, 'readonly');
    const v = await req(tx.objectStore(storeName).get(k));
    if (v === undefined) return undefined;
    return decrypt ? open<T>(v, `kv:${k}`) : (v as T);
  }

  async function kvPut(storeName: string, k: string, v: unknown): Promise<void> {
    const tx = idb.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(v, k);
    await done(tx);
  }

  async function kvDel(storeName: string, k: string): Promise<void> {
    const tx = idb.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(k);
    await done(tx);
  }

  return {
    name,
    encrypted: !!key,
    async addOps(entries) {
      const sealed = await Promise.all(entries.map((e) => seal(e.op, opAad(e.own))));
      const tx = idb.transaction(OPS, 'readwrite');
      const store = tx.objectStore(OPS);
      const reqs = entries.map((e, i) => req(store.add({ own: e.own, data: sealed[i] } satisfies OpRecord)));
      const [seqs] = await Promise.all([Promise.all(reqs), done(tx)]);
      return seqs as number[];
    },
    allOps: () => readOps(),
    async ownOpsAfter(after) {
      const rows = await readOps(IDBKeyRange.lowerBound(after, true));
      const own = rows.filter((r) => r.own);
      return { seq: own.length ? own[own.length - 1].seq : after, ops: own.map((r) => r.op) };
    },
    async replaceOps(entries) {
      const sealed = await Promise.all(entries.map((e) => seal(e.op, opAad(e.own))));
      const tx = idb.transaction(OPS, 'readwrite');
      const store = tx.objectStore(OPS);
      store.clear(); // keeps the key generator, so seqs are never reused
      const reqs = entries.map((e, i) => req(store.add({ own: e.own, data: sealed[i] } satisfies OpRecord)));
      const [seqs] = await Promise.all([Promise.all(reqs), done(tx)]);
      return seqs as number[];
    },
    async clearOps() {
      const tx = idb.transaction(OPS, 'readwrite');
      tx.objectStore(OPS).clear(); // keeps the key generator, so seqs are never reused
      await done(tx);
    },
    get: (k) => kvGet(KV, k, true),
    async set(k, v) {
      await kvPut(KV, k, await seal(v, `kv:${k}`));
    },
    del: (k) => kvDel(KV, k),
    getPlain: (k) => kvGet(PLAIN, k, false),
    setPlain: (k, v) => kvPut(PLAIN, k, v),
    delPlain: (k) => kvDel(PLAIN, k),
    close: () => idb.close(),
  };
}
