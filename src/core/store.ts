// Op log → materialized State. Field-level last-writer-wins by (hlc, device), so applying the
// same ops in any order, any number of times, gives the same State.
import { openDB, type DB } from './db';
import { createClock, isHlc, type Clock } from './hlc';
import { randomId } from './ids';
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
  };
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

export const opKey = (op: Op) => `${op.hlc}|${op.device}|${op.entity}|${op.id}`;

interface Winner {
  hlc: string;
  device: string;
  value: unknown;
}

/** Total order on writes: hlc, then device, then the value itself (only for corrupt duplicates). */
function beats(a: Winner, b: Winner): boolean {
  if (a.hlc !== b.hlc) return a.hlc > b.hlc;
  if (a.device !== b.device) return a.device > b.device;
  return JSON.stringify(a.value) > JSON.stringify(b.value);
}

/** Holds the winning value of every field; turns them into rows. */
class Merger {
  private rows = new Map<string, Map<string, Winner>>();

  /** Returns true if any field changed. */
  apply(op: Op): boolean {
    const rk = `${op.entity}\u0000${op.id}`;
    let fields = this.rows.get(rk);
    if (!fields) this.rows.set(rk, (fields = new Map()));
    let changed = false;
    for (const [f, raw] of Object.entries(op.value)) {
      if (BAD_KEYS.has(f)) continue;
      const w: Winner = { hlc: op.hlc, device: op.device, value: raw === undefined ? null : raw };
      const cur = fields.get(f);
      if (!cur || beats(w, cur)) {
        fields.set(f, w);
        changed = true;
      }
    }
    return changed;
  }

  /** Row object, or null when deleted / unknown. Null-valued fields are omitted (cleared). */
  row(entity: Entity, id: ID): Record<string, unknown> | null {
    const fields = this.rows.get(`${entity}\u0000${id}`);
    if (!fields) return null;
    const out: Record<string, unknown> = entity === 'plan' || entity === 'settings' ? {} : { id };
    for (const [f, w] of fields) if (w.value !== null) out[f] = w.value;
    if (out.deleted === true) return null;
    delete out.deleted;
    if (entity === 'txns') out.categoryId = (out.categoryId as ID | undefined) ?? null;
    return out;
  }
}

function buildRow(m: Merger, s: State, entity: Entity, id: ID): void {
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
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!BAD_KEYS.has(k)) clean[k] = v === undefined ? null : v;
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
      await db.addOps(fresh.map((op) => ({ op, own: op.device === deviceId })));
      integrate(fresh);
    },
    exportAll: async () => ops.slice(),
    async replaceAll(list) {
      merger = new Merger();
      ops = [];
      seen = new Set();
      current = emptyState();
      const fresh = load(list);
      await db.clearOps();
      if (fresh.length) await db.addOps(fresh.map((op) => ({ op, own: op.device === deviceId })));
      integrate(fresh);
      changed();
    },
    opCount: () => ops.length,
    close: () => db.close(),
  };
  return store;
}
