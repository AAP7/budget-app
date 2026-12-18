// Shared helpers for sync tests: a tiny in-memory "store" with field-level LWW.
import type { Op } from '../src/core/types';
import { emptySyncState, syncOnce, type SyncLocalState } from '../src/core/sync/engine';
import type { Transport } from '../src/core/sync/transport';

let clock = 0;
const nextHlc = () => String(++clock).padStart(12, '0');

export class SimDevice {
  own: Op[] = []; // index + 1 = local seq
  all = new Map<string, Op>(); // dedupe by hlc+device
  sync: SyncLocalState = emptySyncState();
  applyCalls = 0;
  constructor(
    public id: string,
    public key: CryptoKey,
    public transport: Transport,
    public name?: string,
  ) {}

  edit(id: string, field: string, value: unknown): void {
    const op: Op = { hlc: nextHlc(), device: this.id, entity: 'txns', id, value: { [field]: value } };
    this.own.push(op);
    this.all.set(op.hlc + op.device, op);
  }

  state(): Record<string, Record<string, unknown>> {
    const win: Record<string, Record<string, { v: unknown; k: string }>> = {};
    for (const op of this.all.values()) {
      const row = (win[op.id] ??= {});
      const k = op.hlc + '|' + op.device;
      for (const [f, v] of Object.entries(op.value)) if (!row[f] || row[f].k < k) row[f] = { v, k };
    }
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, row] of Object.entries(win)) out[id] = Object.fromEntries(Object.entries(row).map(([f, x]) => [f, x.v]));
    return out;
  }

  async doSync() {
    const r = await syncOnce({
      transport: this.transport,
      key: this.key,
      deviceId: this.id,
      deviceName: this.name,
      localState: this.sync,
      getLocalOps: async (since) => ({ seq: this.own.length, ops: this.own.slice(since) }),
      applyRemote: async (ops) => {
        this.applyCalls++;
        for (const op of ops) this.all.set(op.hlc + op.device, op);
      },
    });
    this.sync = r.localState;
    return r;
  }
}

/** Deterministic PRNG for reproducible random interleavings. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
