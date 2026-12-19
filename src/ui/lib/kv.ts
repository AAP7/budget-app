// Small IndexedDB key/value store for UI-owned data (vault wrap records, sync settings).
// Separate database from the core op log so wiping or migrating either stays simple.
const DB_NAME = 'budget-ui';
const STORE = 'kv';

let dbp: Promise<IDBDatabase> | null = null;

const VERSION = 1;

/** Upgrades only add what is missing (never delete or clear), and a database a newer release
 *  already upgraded still opens in an older copy of the app (see core/db.ts). */
function openAt(version: number | undefined): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab is wiping (or upgrading) the database: let go at once so the wipe is not blocked.
      db.onversionchange = () => { db.close(); dbp = null; };
      resolve(db);
    };
    req.onerror = () => {
      if (version !== undefined && req.error?.name === 'VersionError') openAt(undefined).then(resolve, reject);
      else reject(req.error);
    };
  });
}

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = openAt(VERSION);
  dbp.catch(() => { dbp = null; });
  return dbp;
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const r = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(r.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export function kvGet<T>(key: string): Promise<T | undefined> {
  return tx('readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
}
export function kvSet(key: string, value: unknown): Promise<void> {
  return tx('readwrite', (s) => s.put(value, key)).then(() => undefined);
}
export function kvDel(key: string): Promise<void> {
  return tx('readwrite', (s) => s.delete(key)).then(() => undefined);
}

/** Close our handle and delete the whole UI database (wipe this device). */
export async function kvWipe(): Promise<void> {
  if (dbp) { (await dbp).close(); dbp = null; }
  await new Promise<void>((resolve) => {
    const r = indexedDB.deleteDatabase(DB_NAME);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}
