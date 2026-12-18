// The on-device lock: the data key (DEK) wrapped by the PIN and by the Recovery Kit code.
// The DEK itself never touches storage; it lives in memory only while unlocked.
import {
  generateDataKey, newRecoveryCode, wrapWithPin, unwrapWithPin, wrapWithRecovery, unwrapWithRecovery,
  type PinWrap, type RecoveryWrap,
} from '../../core/crypto';
import { kvGet, kvSet } from './kv';

export const MAX_PIN_TRIES = 5;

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

/** Try the PIN. Counts failures; after MAX_PIN_TRIES the PIN is refused until the Recovery Kit is used. */
export async function unlockWithPin(pin: string): Promise<{ key: CryptoKey; vault: VaultRecord }> {
  const vault = await loadVault();
  if (!vault) throw new Error('Nothing to unlock on this device.');
  if (vault.failed >= MAX_PIN_TRIES) throw new Error('Too many wrong PINs. Use your Recovery Kit.');
  try {
    const key = await unwrapWithPin(vault.pin, pin);
    if (vault.failed) { vault.failed = 0; await saveVault(vault); }
    return { key, vault };
  } catch (e) {
    vault.failed += 1;
    await saveVault(vault);
    throw e;
  }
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
