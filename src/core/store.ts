// Op log → materialized State. Field-level last-writer-wins by (hlc, device), so applying the
// same ops in any order, any number of times, gives the same State.
import { openDB, type DB } from './db';
import { createClock, isHlc, type Clock } from './hlc';
import { randomId } from './ids';
import { isPaySchedule } from './dates';
import type { Entity, ID, Op, Plan, Settings, State } from './types';

export const ENTITIES: readonly Entity[] = ['accounts', 'categories', 'txns', 'goals', 'rules', 'plan', 'settings'];
const SINGLETON = 'singleton';
type RowEntity = Exclude<Entity, 'plan' | 'settings'>;
const ROW_ENTITIES: readonly RowEntity[] = ['accounts', 'categories', 'txns', 'goals', 'rules'];
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'id']);

export const DEFAULT_PLAN: Plan = { monthlyPay: 0, payDays: [15, 31] };
export const DEFAULT_SETTINGS: Settings = { currency: 'CAD', locale: 'en-CA', weekStart: 1, onboarded: false };

export interface Store {
  /** Current materialized state. Treat as read-only; a new object is produced on every change. */
  state(): State;
  /** Called immediately with the current state, then after every change. Returns unsubscribe. */
  subscribe(fn: (s: State) => void): () => void;
  /** Write a full or partial row (fields present are set). */
  put<E extends Entity>(entity: E, row: { id: ID } & Record<string, unknown>): Promise<void>;
  patch(entity: Entity, id: ID, value: Record<string, unknown>): Promise<void>;
  /** Writes { deleted: true }; the row disappears from State. */
  remove(entity: Entity, id: ID): Promise<void>;
  setPlan(value: Partial<Plan>): Promise<void>;
  setSettings(value: Partial<Settings>): Promise<void>;
  /** Many changes, one notify. Nested batches are fine. */
  batch(fn: () => Promise<void>): Promise<void>;
  deviceId: string;
  /** This device's own ops stored after `seq`; `seq` in the result is the new cursor. */
  localOpsSince(seq: number): Promise<{ seq: number; ops: Op[] }>;
  /** Idempotent, any order. Invalid ops are ignored. */
  applyRemote(ops: Op[]): Promise<void>;
  exportAll(): Promise<Op[]>;
  replaceAll(ops: Op[]): Promise<void>;
  /** Number of distinct ops in the log (e.g. "Both devices agree on all 1,412 changes"). */
  opCount(): number;
  /** The underlying database (encrypted kv for app metadata such as sync state). */
  db: DB;
  close(): void;
}

export interface OpenStoreOptions {
  /** IndexedDB database name. Default 'budget'. */
  dbName?: string;
  /** Used only the first time; afterwards the stored device id wins. */
  deviceId?: string;
  /** Data key. When given, everything in IndexedDB is encrypted with it. */
  key?: CryptoKey;
  /** Wall clock for the HLC (ms). Default Date.now. */
  now?: () => number;
}

export function emptyState(): State {
  return {
    accounts: {},
    categories: {},
    txns: {},
    goals: {},
    rules: {},
    plan: { ...DEFAULT_PLAN, payDays: [...DEFAULT_PLAN.payDays] },
    settings: { ...DEFAULT_SETTINGS },
    deletedImportKeys: {},
  };
}

// ------------------------------------------------------------------ field schema
// Ops come from other devices and backup files, so every known field is type-checked when it
// is merged. A wrongly typed value is ignored (the previous valid value stays), which keeps
// materialize pure and order-independent. Unknown fields pass through untouched so a newer
// app version's fields survive a round trip through an older one. `null` always means "clear".

type Check = (v: unknown) => boolean;
const str: Check = (v) => typeof v === 'string';
const bool: Check = (v) => typeof v === 'boolean';
const num: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const int: Check = (v) => Number.isSafeInteger(v);
const oneOf =
  (...xs: string[]): Check =>
  (v) =>
    typeof v === 'string' && xs.includes(v);
const isoDate: Check = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const yearMonth: Check = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const dayOfMonth: Check = (v) => int(v) && (v as number) >= 1 && (v as number) <= 31;

const FIELDS: Record<Entity, Record<string, Check>> = {
  accounts: {
    name: str,
    kind: oneOf('chequing', 'savings', 'credit', 'cash'),
    openingBalance: num,
    balanceDate: isoDate,
    last4: str,
    archived: bool,
  },
  categories: {
    name: str,
    group: oneOf('bills', 'everyday', 'income', 'savings', 'transfer'),
    monthlyBudget: num,
    dueDay: dayOfMonth,
    archived: bool,
    mergedInto: str,
    startMonth: yearMonth,
    endMonth: yearMonth,
  },
  txns: {
    date: isoDate,
    amount: num,
    payee: str,
    accountId: str,
    categoryId: str,
    reviewed: bool,
    oneOff: bool,
    note: str,
    importKey: str,
    splits: (v) => Array.isArray(v) && v.every((x) => plainObject(x) && str(x.categoryId) && num(x.amount)),
  },
  goals: {
    name: str,
    target: num,
    saved: num,
    targetMonth: yearMonth,
    monthly: num,
    borrowed: (v) =>
      plainObject(v) && num(v.amount) && num(v.monthly) && str(v.reason) && (v.start === undefined || yearMonth(v.start)),
    archived: bool,
  },
  rules: { match: str, categoryId: str },
  plan: {
    monthlyPay: num,
    payDays: (v) => Array.isArray(v) && v.every(dayOfMonth),
    // Whole schedule as one field, so a merge never mixes two schedules' parts.
    schedule: isPaySchedule,
    paycheck: (v) => num(v) && (v as number) >= 0,
  },
  settings: {
    currency: str,
    locale: str,
    weekStart: (v) => int(v) && (v as number) >= 0 && (v as number) <= 7,
    onboarded: bool,
    csvMappings: (v) => plainObject(v) && Object.values(v).every(plainObject),
  },
};

/** Fields a row needs before it is shown (until they arrive, e.g. mid-sync, the row is hidden). */
const REQUIRED: Partial<Record<Entity, string[]>> = {
  accounts: ['name'],
  categories: ['name', 'group'],
  txns: ['date', 'amount'],
  goals: ['name', 'targetMonth'],
  rules: ['match', 'categoryId'],
};

/** Filled in when missing so selectors never meet undefined numbers. */
const DEFAULTS: Partial<Record<Entity, Record<string, unknown>>> = {
  accounts: { kind: 'chequing', openingBalance: 0 },
  categories: { monthlyBudget: 0 },
  txns: { payee: '', accountId: '', reviewed: false },
  goals: { target: 0, saved: 0, monthly: 0 },
};

/** True if `value` may be stored in `field` of `entity` (null = clear, always allowed). */
export function validField(entity: Entity, field: string, value: unknown): boolean {
  if (BAD_KEYS.has(field)) return false;
  if (value === null) return true;
  if (field === 'deleted') return typeof value === 'boolean';
  const check = FIELDS[entity][field];
  return check ? check(value) : true;
}

/** Structural check for ops from untrusted places (sync, backup files). */
export function isValidOp(op: unknown): op is Op {
  if (!op || typeof op !== 'object') return false;
  const o = op as Record<string, unknown>;
  return (
    isHlc(o.hlc) &&
    typeof o.device === 'string' &&
    o.device.length > 0 &&
    typeof o.entity === 'string' &&
    (ENTITIES as readonly string[]).includes(o.entity) &&
    typeof o.id === 'string' &&
    o.id.length > 0 &&
    !!o.value &&
    typeof o.value === 'object' &&
    !Array.isArray(o.value)
  );
}

/** Canonical JSON (sorted object keys), so equal values always give equal strings. */
export function canonicalJSON(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
}

/**
 * Identity of an op for de-duplication. Includes the value: two different ops that claim the
 * same (hlc, device, entity, id) — only possible with corrupt or hostile input — are both kept
 * and resolved by `beats`, so the result never depends on which one arrived first.
 */
export const opKey = (op: Op) => `${op.hlc}|${op.device}|${op.entity}|${op.id}|${canonicalJSON(op.value)}`;

interface Winner {
  hlc: string;
  device: string;
  value: unknown;
}

/** Total order on writes: hlc, then device, then the value itself (only for corrupt duplicates). */
function beats(a: Winner, b: Winner): boolean {
  if (a.hlc !== b.hlc) return a.hlc > b.hlc;
  if (a.device !== b.device) return a.device > b.device;
  return canonicalJSON(a.value) > canonicalJSON(b.value);
}

/** Holds the winning value of every field; turns them into rows. */
class Merger {
  private rows = new Map<string, Map<string, Winner>>();
  /** txn id → the importKey it is listed under in State.deletedImportKeys. */
  readonly tombstones = new Map<ID, string>();

  /** Returns true if any field changed. */
  apply(op: Op): boolean {
    const rk = `${op.entity}\u0000${op.id}`;
    let fields = this.rows.get(rk);
    if (!fields) this.rows.set(rk, (fields = new Map()));
    let changed = false;
    for (const [f, raw] of Object.entries(op.value)) {
      const value = raw === undefined ? null : raw;
      if (!validField(op.entity, f, value)) continue;
      const w: Winner = { hlc: op.hlc, device: op.device, value };
      const cur = fields.get(f);
      if (!cur || beats(w, cur)) {
        fields.set(f, w);
        changed = true;
      }
    }
    return changed;
  }

  /** The winning value of one field (undefined when never set or cleared). */
  field(entity: Entity, id: ID, f: string): unknown {
    const v = this.rows.get(`${entity}\u0000${id}`)?.get(f)?.value;
    return v === null ? undefined : v;
  }

  /**
   * Row object, or null when deleted, unknown or still missing a required field.
   * Null-valued fields are omitted (cleared).
   */
  row(entity: Entity, id: ID): Record<string, unknown> | null {
    const fields = this.rows.get(`${entity}\u0000${id}`);
    if (!fields || !fields.size) return null;
    const out: Record<string, unknown> = entity === 'plan' || entity === 'settings' ? {} : { id };
    for (const [f, w] of fields) if (w.value !== null) out[f] = w.value;
    if (out.deleted === true) return null;
    delete out.deleted;
    if (REQUIRED[entity]?.some((f) => out[f] === undefined)) return null;
    for (const [f, v] of Object.entries(DEFAULTS[entity] ?? {})) if (out[f] === undefined) out[f] = v;
    if (entity === 'txns') out.categoryId = (out.categoryId as ID | undefined) ?? null;
    return out;
  }
}

/**
 * Keep `s.deletedImportKeys` in step with txn `id`: a deleted txn that came from a bank file
 * keeps its importKey here, so re-importing the file never brings it back.
 */
function trackDeletedImport(m: Merger, s: State, id: ID): void {
  const keys = s.deletedImportKeys!;
  const old = m.tombstones.get(id);
  if (old !== undefined && keys[old]) {
    const rest = keys[old].filter((x) => x !== id);
    if (rest.length) keys[old] = rest;
    else delete keys[old];
  }
  m.tombstones.delete(id);
  const key = m.field('txns', id, 'importKey');
  if (m.field('txns', id, 'deleted') === true && typeof key === 'string' && key) {
    // Sorted, so the result never depends on the order rows were rebuilt in.
    keys[key] = [...(keys[key] ?? []).filter((x) => x !== id), id].sort();
    m.tombstones.set(id, key);
  }
}

function buildRow(m: Merger, s: State, entity: Entity, id: ID): void {
  if (entity === 'txns') trackDeletedImport(m, s, id);
  if (entity === 'plan') {
    s.plan = { ...DEFAULT_PLAN, ...(m.row('plan', SINGLETON) ?? {}) } as Plan;
  } else if (entity === 'settings') {
    s.settings = { ...DEFAULT_SETTINGS, ...(m.row('settings', SINGLETON) ?? {}) } as Settings;
  } else {
    const r = m.row(entity, id);
    const table = s[entity] as Record<ID, unknown>;
    if (r) table[id] = r;
    else delete table[id];
  }
}

/** Pure: ops → State. Order-independent and idempotent. Invalid ops are ignored. */
export function materialize(ops: Op[]): State {
  const m = new Merger();
  const s = emptyState();
  const touched = new Set<string>();
  for (const op of ops) {
    if (!isValidOp(op)) continue;
    m.apply(op);
    touched.add(`${op.entity}\u0000${op.id}`);
  }
  for (const t of touched) {
    const [entity, id] = t.split('\u0000') as [Entity, ID];
    buildRow(m, s, entity, id);
  }
  return s;
}

export async function openStore(opts: OpenStoreOptions = {}): Promise<Store> {
  const db = await openDB(opts.dbName ?? 'budget', opts.key);
  let deviceId = await db.get<string>('deviceId');
  if (!deviceId) {
    deviceId = opts.deviceId ?? randomId();
    await db.set('deviceId', deviceId);
  }
  const clock: Clock = createClock(opts.now ?? (() => Date.now()));

  let merger = new Merger();
  let ops: Op[] = [];
  let seen = new Set<string>();
  let current = emptyState();
  const subs = new Set<(s: State) => void>();
  let batchDepth = 0;
  let dirty = false;

  function load(list: Op[]): Op[] {
    const fresh: Op[] = [];
    for (const op of list) {
      if (!isValidOp(op)) continue;
      const k = opKey(op);
      if (seen.has(k)) continue;
      seen.add(k);
      fresh.push(op);
    }
    return fresh;
  }

  /** Apply ops to the merger and rebuild only touched rows into a fresh State object. */
  function integrate(list: Op[]): void {
    const touched = new Map<Entity, Set<ID>>();
    for (const op of list) {
      ops.push(op);
      clock.receive(op.hlc);
      if (merger.apply(op)) {
        if (!touched.has(op.entity)) touched.set(op.entity, new Set());
        touched.get(op.entity)!.add(op.id);
      }
    }
    if (!touched.size) return;
    const next: State = { ...current };
    for (const [entity, ids] of touched) {
      if ((ROW_ENTITIES as readonly Entity[]).includes(entity)) {
        (next as unknown as Record<string, unknown>)[entity] = { ...current[entity as RowEntity] };
      }
      if (entity === 'txns') next.deletedImportKeys = { ...current.deletedImportKeys };
      for (const id of ids) buildRow(merger, next, entity, id);
    }
    current = next;
    changed();
  }

  function changed() {
    if (batchDepth > 0) {
      dirty = true;
      return;
    }
    dirty = false;
    for (const fn of subs) fn(current);
  }

  const stored = await db.allOps();
  integrate(load(stored.map((r) => r.op)));

  async function write(entity: Entity, id: ID, value: Record<string, unknown>): Promise<void> {
    if (!(ENTITIES as readonly string[]).includes(entity)) throw new TypeError(`Unknown table "${String(entity)}"`);
    if (typeof id !== 'string' || !id) throw new TypeError(`A ${entity} row needs an id`);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (BAD_KEYS.has(k)) continue;
      const val = v === undefined ? null : v;
      // Fail loudly: a bad local write would otherwise be stored and then ignored everywhere.
      if (!validField(entity, k, val)) throw new TypeError(`Invalid value for ${entity}.${k}: ${JSON.stringify(val)}`);
      clean[k] = val;
    }
    if (!Object.keys(clean).length) return;
    const op: Op = { hlc: clock.tick(), device: deviceId!, entity, id, value: clean };
    seen.add(opKey(op));
    await db.addOps([{ op, own: true }]);
    integrate([op]);
  }

  const store: Store = {
    deviceId,
    db,
    state: () => current,
    subscribe(fn) {
      subs.add(fn);
      fn(current);
      return () => subs.delete(fn);
    },
    put(entity, row) {
      const { id, ...rest } = row;
      return write(entity, entity === 'plan' || entity === 'settings' ? SINGLETON : id, rest);
    },
    patch: (entity, id, value) => write(entity, entity === 'plan' || entity === 'settings' ? SINGLETON : id, value),
    remove: (entity, id) => write(entity, id, { deleted: true }),
    setPlan: (value) => write('plan', SINGLETON, value),
    setSettings: (value) => write('settings', SINGLETON, value),
    async batch(fn) {
      batchDepth++;
      try {
        await fn();
      } finally {
        batchDepth--;
        if (batchDepth === 0 && dirty) changed();
      }
    },
    localOpsSince: (seq) => db.ownOpsAfter(seq),
    async applyRemote(list) {
      const fresh = load(list);
      if (!fresh.length) return;
      try {
        await db.addOps(fresh.map((op) => ({ op, own: op.device === deviceId })));
      } catch (e) {
        // Nothing was stored: forget these ops again so a retry applies them instead of
        // skipping them as already seen (and sync never downloading them again).
        for (const op of fresh) seen.delete(opKey(op));
        throw e;
      }
      integrate(fresh);
    },
    exportAll: async () => ops.slice(),
    async replaceAll(list) {
      if (!Array.isArray(list)) throw new TypeError('Nothing to restore.');
      // Validate and de-duplicate first, without touching the live state.
      const keys = new Set<string>();
      const fresh: Op[] = [];
      for (const op of list) {
        if (!isValidOp(op)) continue;
        const k = opKey(op);
        if (keys.has(k)) continue;
        keys.add(k);
        fresh.push(op);
      }
      if (!fresh.length) throw new Error('That backup has no changes in it, so nothing was replaced.');
      // One transaction: either the whole log is swapped or nothing changes.
      await db.replaceOps(fresh.map((op) => ({ op, own: op.device === deviceId })));
      merger = new Merger();
      ops = [];
      seen = keys;
      current = emptyState();
      const before = batchDepth;
      batchDepth++; // a single notify at the end
      try {
        integrate(fresh);
      } finally {
        batchDepth = before;
      }
      changed();
    },
    opCount: () => ops.length,
    close: () => db.close(),
  };
  return store;
}
