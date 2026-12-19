// Sync engine: push/pull encrypted op batches through a Transport.
//
// Repo layout
//   keys/keyring.json              { version: 1, wraps: { recovery: RecoveryWrap } }  (DEK wrapped by the Recovery Kit only)
//   devices/<deviceId>/<n>.bin     append-only encrypted batches, n = 1, 2, 3, ...; each device writes only its own folder
//
// Every batch header carries { device, seq, prevHash, epoch, at, opSeq } and is authenticated (AAD), so a
// file cannot be moved to another folder, renumbered or re-chained without the key. prevHash is the
// SHA-256 of the previous file's bytes from the same device ('' for file 1). We remember the last
// file seen from each device; if a device later shows fewer files, a gap, or a broken chain, we raise
// a SyncAlarm and merge nothing at all.

import type { Entity, Op } from '../types';
import {
  BlobError,
  WrongSecret,
  decryptBlob,
  encryptBlob,
  sameKey,
  sha256Hex,
  unwrapWithRecovery,
  wrapWithRecovery,
  type RecoveryWrap,
} from '../crypto';
import type { Transport } from './transport';

export const KEYRING_PATH = 'keys/keyring.json';
export const DEVICES_PREFIX = 'devices/';
/** Ops per file; bigger pushes become several files in one commit. */
export const OPS_PER_FILE = 2000;
const COMMIT_MESSAGE = 'sync';
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENTITIES: Entity[] = ['accounts', 'categories', 'txns', 'goals', 'rules', 'plan', 'settings'];

export interface Keyring {
  version: 1;
  wraps: { recovery: RecoveryWrap };
}

export interface SeenDevice {
  /** Last file number verified and applied. */
  seq: number;
  /** SHA-256 hex of that file's bytes. */
  hash: string;
  /** Heartbeat time (ms since epoch) written in that file. */
  at: number;
  /** Device name, from inside the encrypted batch (if the device set one). */
  name?: string;
}

/** Persist this between syncs (e.g. in IndexedDB). Start with emptySyncState(). */
export interface SyncLocalState {
  /** Highest local op seq already uploaded. */
  lastPushedSeq: number;
  /** Number of the last file this device uploaded (0 = none). */
  myFileSeq: number;
  /** SHA-256 hex of that file ('' = none). */
  myLastHash: string;
  seen: Record<string, SeenDevice>;
}

export function emptySyncState(): SyncLocalState {
  return { lastPushedSeq: 0, myFileSeq: 0, myLastHash: '', seen: {} };
}

export type AlarmKind = 'rollback' | 'missing' | 'tamper';

/** Something in the sync repo is not as we left it. Nothing was merged. Show `message` to the person. */
export class SyncAlarm extends Error {
  readonly device: string;
  readonly kind: AlarmKind;
  readonly deviceName?: string;
  constructor(device: string, kind: AlarmKind, message: string, deviceName?: string) {
    super(message);
    this.name = 'SyncAlarm';
    this.device = device;
    this.kind = kind;
    this.deviceName = deviceName;
  }
}

/** The repo already holds a budget locked with a different key. */
export class SyncSetupError extends Error {
  /** The repo already holds a budget from another device: this device could join it instead. */
  readonly otherBudget: boolean;
  constructor(message: string, otherBudget = false) {
    super(message);
    this.otherBudget = otherBudget;
    this.name = 'SyncSetupError';
  }
}

// ------------------------------------------------------------------ keyring

const te = new TextEncoder();
const td = new TextDecoder();

async function readKeyring(transport: Transport): Promise<Keyring | null> {
  const bytes = await transport.get(KEYRING_PATH);
  if (!bytes) return null;
  try {
    const k = JSON.parse(td.decode(bytes)) as Keyring;
    if (k?.version !== 1 || !k.wraps?.recovery) throw new Error('shape');
    return k;
  } catch {
    throw new SyncSetupError('The key file in the sync repo is damaged or from a newer version of the app.');
  }
}

/** First device: store the DEK wrapped by the Recovery Kit code in the repo (if not there yet).
 *  If the repo already has a keyring, it must open with this code and hold this same key. */
export async function setupSync(transport: Transport, dek: CryptoKey, recoveryCode: string): Promise<{ created: boolean }> {
  const existing = await readKeyring(transport);
  if (existing) {
    let theirs: CryptoKey;
    try {
      theirs = await unwrapWithRecovery(existing.wraps.recovery, recoveryCode);
    } catch (e) {
      if (e instanceof WrongSecret && e.reason === 'typo') throw e;
      throw new SyncSetupError(
        'This repo already holds a budget from another device, locked with a different Recovery Kit.',
        true,
      );
    }
    if (!(await sameKey(theirs, dek))) {
      throw new SyncSetupError(
        'This repo already holds a different budget, from another device.',
        true,
      );
    }
    return { created: false };
  }
  const keyring: Keyring = { version: 1, wraps: { recovery: await wrapWithRecovery(dek, recoveryCode) } };
  await transport.putMany([{ path: KEYRING_PATH, bytes: te.encode(JSON.stringify(keyring, null, 2)) }], COMMIT_MESSAGE);
  return { created: true };
}

/** New device: get the DEK from the repo using the Recovery Kit code. Throws WrongSecret on a bad code. */
export async function joinSync(transport: Transport, recoveryCode: string): Promise<CryptoKey> {
  const k = await readKeyring(transport);
  if (!k) throw new SyncSetupError('No budget found in this repo yet. Set up sync on your first device, then add this one.');
  return unwrapWithRecovery(k.wraps.recovery, recoveryCode);
}

// ------------------------------------------------------------------ sync

export interface SyncOptions {
  transport: Transport;
  key: CryptoKey;
  deviceId: string;
  /** Optional friendly name ("My phone"), stored only inside the encrypted batch. */
  deviceName?: string;
  localState: SyncLocalState;
  /** This device's own ops with local seq > sinceSeq, and the highest seq returned. */
  getLocalOps(sinceSeq: number): Promise<{ seq: number; ops: Op[] }>;
  /** Apply ops from other devices. Must be idempotent and order-independent. */
  applyRemote(ops: Op[]): Promise<void>;
  /** Clock for the heartbeat (ms). Defaults to Date.now. */
  now?: () => number;
  /** Key epoch written into headers (for future key rotation). Default 0. */
  epoch?: number;
}

export interface SyncResult {
  /** Save this; pass it to the next syncOnce. */
  localState: SyncLocalState;
  /** Ops received from other devices (before dedupe). */
  pulled: number;
  /** Ops uploaded. */
  pushed: number;
  /** Every device seen in the repo, including this one. */
  devices: { id: string; name?: string; lastSeq: number; lastSeenAt: number }[];
}

interface Payload {
  name?: string;
  ops: Op[];
}

function label(id: string, name?: string): string {
  return name ? `"${name}"` : `device ${id.slice(0, 8)}`;
}

function isOp(o: unknown): o is Op {
  const x = o as Op;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.hlc === 'string' &&
    typeof x.device === 'string' &&
    typeof x.id === 'string' &&
    ENTITIES.includes(x.entity) &&
    !!x.value &&
    typeof x.value === 'object' &&
    !Array.isArray(x.value)
  );
}

/** Group remote files by device: deviceId -> sorted seq numbers. Unknown files are ignored. */
function groupFiles(paths: string[]): Map<string, number[]> {
  const by = new Map<string, number[]>();
  for (const p of paths) {
    const m = p.match(/^devices\/([^/]+)\/([1-9][0-9]{0,9})\.bin$/);
    if (!m || !DEVICE_RE.test(m[1])) continue;
    const arr = by.get(m[1]) ?? [];
    arr.push(Number(m[2]));
    by.set(m[1], arr);
  }
  for (const arr of by.values()) arr.sort((a, c) => a - c);
  return by;
}

interface Verified {
  device: string;
  ops: Op[];
  last: SeenDevice;
  maxOpSeq: number;
}

/** Download, verify and decrypt files after `from` for one device. Throws SyncAlarm; applies nothing. */
async function verifyDevice(
  transport: Transport,
  key: CryptoKey,
  device: string,
  seqs: number[],
  from: SeenDevice | undefined,
  isMe: boolean,
): Promise<Verified | null> {
  const name = from?.name;
  const who = isMe ? 'This device' : label(device, name);
  const lastSeq = from?.seq ?? 0;
  const max = seqs.length ? seqs[seqs.length - 1] : 0;

  if (max < lastSeq) {
    throw new SyncAlarm(
      device,
      'rollback',
      `${who}'s saved changes went backwards in the sync repo (we had seen ${lastSeq} batches, now there are ${max}). Someone may have restored an old copy. Nothing was merged.`,
      name,
    );
  }
  // Files must be numbered 1..max with no gaps.
  for (let i = 0; i < seqs.length; i++) {
    if (seqs[i] !== i + 1) {
      throw new SyncAlarm(
        device,
        'missing',
        `Batch ${i + 1} from ${isMe ? 'this device' : who} is missing from the sync repo. Someone may have deleted it. Nothing was merged.`,
        name,
      );
    }
  }
  if (max === lastSeq) return null;

  let prevHash = from?.hash ?? '';
  let last: SeenDevice = from ?? { seq: 0, hash: '', at: 0 };
  let maxOpSeq = 0;
  const ops: Op[] = [];
  const tamper = (seq: number, why: string) =>
    new SyncAlarm(
      device,
      'tamper',
      `Batch ${seq} from ${isMe ? 'this device' : label(device, last.name ?? name)} ${why}. It may have been changed by someone else. Nothing was merged.`,
      last.name ?? name,
    );

  for (let seq = lastSeq + 1; seq <= max; seq++) {
    const path = `${DEVICES_PREFIX}${device}/${seq}.bin`;
    const bytes = await transport.get(path);
    if (!bytes) {
      throw new SyncAlarm(device, 'missing', `Batch ${seq} from ${isMe ? 'this device' : label(device, name)} disappeared from the sync repo. Nothing was merged.`, name);
    }
    let header, plain;
    try {
      ({ header, bytes: plain } = await decryptBlob(key, bytes));
    } catch (e) {
      if (e instanceof BlobError) throw tamper(seq, e.code === 'auth' ? 'failed its lock check' : 'is damaged');
      throw e;
    }
    if (header.device !== device || header.seq !== seq) throw tamper(seq, 'is in the wrong place');
    if (header.prevHash !== prevHash) throw tamper(seq, 'does not follow the batch before it');
    let payload: Payload;
    try {
      payload = JSON.parse(td.decode(plain)) as Payload;
    } catch {
      throw tamper(seq, 'is damaged');
    }
    if (!payload || !Array.isArray(payload.ops) || !payload.ops.every(isOp)) throw tamper(seq, 'is damaged');
    // A device only ever uploads its own changes: an op claiming another author is not genuine.
    if (payload.ops.some((op) => op.device !== device)) throw tamper(seq, 'holds changes from another device');
    for (const op of payload.ops) ops.push(op);
    const hash = await sha256Hex(bytes);
    last = {
      seq,
      hash,
      at: typeof header.at === 'number' ? header.at : last.at,
      ...(typeof payload.name === 'string' && payload.name ? { name: payload.name.slice(0, 60) } : last.name ? { name: last.name } : {}),
    };
    if (typeof header.opSeq === 'number' && header.opSeq > maxOpSeq) maxOpSeq = header.opSeq;
    prevHash = hash;
  }
  return { device, ops, last, maxOpSeq };
}

/**
 * One sync round. Pull first (verify every new file from every device, then apply all at once),
 * then push this device's new ops. Throws SyncAlarm (nothing applied, nothing pushed) if any
 * device's history was rolled back, has gaps, or was tampered with. Transport errors (offline,
 * bad token) pass through unchanged; the caller's state is never mutated.
 */
export async function syncOnce(opts: SyncOptions): Promise<SyncResult> {
  const { transport, key, deviceId } = opts;
  if (!DEVICE_RE.test(deviceId)) throw new Error('Invalid device id.');
  const now = opts.now ?? Date.now;
  const st: SyncLocalState = structuredClone(opts.localState);
  st.seen ??= {};

  // ---- pull
  const listed = await transport.list(DEVICES_PREFIX);
  const byDevice = groupFiles(listed.map((f) => f.path));

  // Devices we have seen before but whose folder vanished entirely.
  for (const [id, s] of Object.entries(st.seen)) {
    if (id !== deviceId && s.seq > 0 && !byDevice.has(id)) {
      throw new SyncAlarm(id, 'rollback', `All of ${label(id, s.name)}'s saved changes are gone from the sync repo. Someone may have deleted them. Nothing was merged.`, s.name);
    }
  }

  const verified: Verified[] = [];
  // Our own folder: catches rollback of our own uploads, and adopts files we uploaded but
  // whose state we failed to save (e.g. the app closed mid-sync).
  const mySeen: SeenDevice | undefined = st.myFileSeq > 0 ? { seq: st.myFileSeq, hash: st.myLastHash, at: 0 } : undefined;
  const mine = await verifyDevice(transport, key, deviceId, byDevice.get(deviceId) ?? [], mySeen, true);
  if (mine) verified.push(mine);

  for (const [id, seqs] of byDevice) {
    if (id === deviceId) continue;
    const v = await verifyDevice(transport, key, id, seqs, st.seen[id], false);
    if (v) verified.push(v);
  }

  // Everything checked out: apply.
  const remoteOps: Op[] = [];
  for (const v of verified) {
    if (v.device === deviceId) {
      st.myFileSeq = v.last.seq;
      st.myLastHash = v.last.hash;
      st.lastPushedSeq = Math.max(st.lastPushedSeq, v.maxOpSeq);
      // Re-applying our own ops is harmless (idempotent) and repairs a lost local write.
      for (const op of v.ops) remoteOps.push(op);
    } else {
      for (const op of v.ops) remoteOps.push(op);
    }
  }
  if (remoteOps.length) await opts.applyRemote(remoteOps);
  for (const v of verified) if (v.device !== deviceId) st.seen[v.device] = v.last;
  const pulled = verified.filter((v) => v.device !== deviceId).reduce((n, v) => n + v.ops.length, 0);

  // ---- push
  let pushed = 0;
  const local = await opts.getLocalOps(st.lastPushedSeq);
  if (local.ops.length > 0) {
    const files: { path: string; bytes: Uint8Array }[] = [];
    let seq = st.myFileSeq;
    let prevHash = st.myLastHash;
    const at = now();
    for (let i = 0; i < local.ops.length; i += OPS_PER_FILE) {
      seq++;
      const payload: Payload = { ops: local.ops.slice(i, i + OPS_PER_FILE) };
      if (opts.deviceName) payload.name = opts.deviceName;
      const blob = await encryptBlob(
        key,
        { device: deviceId, seq, prevHash, epoch: opts.epoch ?? 0, at, opSeq: local.seq },
        te.encode(JSON.stringify(payload)),
      );
      files.push({ path: `${DEVICES_PREFIX}${deviceId}/${seq}.bin`, bytes: blob });
      prevHash = await sha256Hex(blob);
    }
    await transport.putMany(files, COMMIT_MESSAGE);
    st.myFileSeq = seq;
    st.myLastHash = prevHash;
    st.lastPushedSeq = local.seq;
    pushed = local.ops.length;
    st.seen[deviceId] = { seq, hash: prevHash, at, ...(opts.deviceName ? { name: opts.deviceName } : {}) };
  } else if (mine) {
    st.seen[deviceId] = mine.last;
  }

  const devices: SyncResult['devices'] = [];
  for (const [id, seqs] of byDevice) {
    const s = st.seen[id];
    devices.push({ id, name: s?.name, lastSeq: Math.max(seqs[seqs.length - 1] ?? 0, s?.seq ?? 0), lastSeenAt: s?.at ?? 0 });
  }
  if (!byDevice.has(deviceId) && st.myFileSeq > 0) {
    const s = st.seen[deviceId];
    devices.push({ id: deviceId, name: s?.name, lastSeq: st.myFileSeq, lastSeenAt: s?.at ?? now() });
  }
  return { localState: st, pulled, pushed, devices };
}
