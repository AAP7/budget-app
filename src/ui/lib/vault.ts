// The on-device lock: the data key (DEK) wrapped by the PIN and by the Recovery Kit code.
// The DEK itself never touches storage; it lives in memory only while unlocked.
import {
  generateDataKey, newRecoveryCode, wrapWithPin, unwrapWithPin, wrapWithRecovery, unwrapWithRecovery,
  type PinWrap, type RecoveryWrap,
} from '../../core/crypto';
import { kvGet, kvSet } from './kv';

export const MAX_PIN_TRIES = 5;
/**
 * Shortest PIN a person may choose. Each try is slowed down, but someone who copies this device's
 * stored data can try PINs away from the app, where the 5-try limit does not apply: 8 digits
 * means 100 times as many to try as 6. Older 6-digit PINs still unlock.
 */
export const NEW_PIN_MIN = 8;
/** Longest PIN the pad accepts. */
export const PIN_MAX = 16;

export interface VaultRecord {
  v: 1;
  deviceId: string;
  pin: PinWrap;
  recovery: RecoveryWrap;
  failed: number;
  createdAt: string;
  /** When the person last confirmed their Recovery Kit (ISO time). */
  recoveryCheckedAt?: string;
}

const KEY = 'vault';

export const loadVault = () => kvGet<VaultRecord>(KEY);
export const saveVault = (v: VaultRecord) => kvSet(KEY, v);

export async function createVault(pin: string, existing?: { key: CryptoKey; code: string; deviceId?: string }) {
  const key = existing?.key ?? (await generateDataKey());
  const code = existing?.code ?? newRecoveryCode();
  const [pinWrap, recovery] = await Promise.all([wrapWithPin(key, pin), wrapWithRecovery(key, code)]);
  const vault: VaultRecord = {
    v: 1,
    deviceId: existing?.deviceId ?? crypto.randomUUID(),
    pin: pinWrap,
    recovery,
    failed: 0,
    createdAt: new Date().toISOString(),
  };
  await saveVault(vault);
  return { key, code, vault };
}

// One PIN check at a time, in this tab (queue) and across every open tab (Web Locks, where the
// browser has them), so parallel attempts can never read the same count and share one try.
let pinQueue: Promise<unknown> = Promise.resolve();
function acrossTabs<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  return locks?.request ? (locks.request('budget-pin', fn) as Promise<T>) : fn();
}

/** Try the PIN. Counts failures; after MAX_PIN_TRIES the PIN is refused until the Recovery Kit is used.
 *  The attempt is counted *before* the (slow) check and only cleared on success, so closing or
 *  reloading the app mid-check, or firing several checks at once, cannot dodge the limit. */
export function unlockWithPin(pin: string): Promise<{ key: CryptoKey; vault: VaultRecord }> {
  const run = pinQueue.then(() => acrossTabs(async () => {
    const vault = await loadVault();
    if (!vault) throw new Error('Nothing to unlock on this device.');
    const failed = Number.isInteger(vault.failed) && vault.failed >= 0 ? vault.failed : MAX_PIN_TRIES;
    if (failed >= MAX_PIN_TRIES) throw new Error('Too many wrong PINs. Use your Recovery Kit.');
    vault.failed = failed + 1;
    await saveVault(vault);
    const key = await unwrapWithPin(vault.pin, pin); // throws WrongSecret; the count stays up
    vault.failed = 0;
    await saveVault(vault);
    return { key, vault };
  }));
  pinQueue = run.catch(() => undefined);
  return run;
}

export async function unlockWithRecovery(code: string): Promise<{ key: CryptoKey; vault: VaultRecord }> {
  const vault = await loadVault();
  if (!vault) throw new Error('Nothing to unlock on this device.');
  const key = await unwrapWithRecovery(vault.recovery, code);
  return { key, vault };
}

/** New PIN for the same DEK (after Recovery Kit unlock, or "Change PIN"). Resets the failure count. */
export async function setNewPin(key: CryptoKey, pin: string): Promise<void> {
  const vault = await loadVault();
  if (!vault) throw new Error('Nothing to update.');
  vault.pin = await wrapWithPin(key, pin);
  vault.failed = 0;
  await saveVault(vault);
}

export async function markRecoveryChecked(): Promise<void> {
  const vault = await loadVault();
  if (!vault) return;
  vault.recoveryCheckedAt = new Date().toISOString();
  await saveVault(vault);
}
