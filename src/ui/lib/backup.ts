// Encrypted backup file: the whole op log, encrypted with the data key, plus the data key
// wrapped by the Recovery Kit so the file can be restored on any device with the code.
import { encryptJSON, decryptJSON, unwrapWithRecovery, type EncRecord, type RecoveryWrap } from '../../core/crypto';
import type { Store } from '../../core/store';
import type { Op } from '../../core/types';
import { kvGet, kvSet } from './kv';
import { loadVault } from './vault';

export interface BackupFile {
  format: 'budget-backup';
  v: 1;
  createdAt: string;
  recovery: RecoveryWrap;
  data: EncRecord;
}

const AAD = 'budget/backup/v1';

export const lastBackupAt = () => kvGet<number>('lastBackupAt');

export async function makeBackup(store: Store, key: CryptoKey): Promise<{ blob: Blob; name: string }> {
  const vault = await loadVault();
  if (!vault) throw new Error('Unlock first.');
  const ops = await store.exportAll();
  const file: BackupFile = {
    format: 'budget-backup',
    v: 1,
    createdAt: new Date().toISOString(),
    recovery: vault.recovery,
    data: await encryptJSON(key, ops, AAD),
  };
  const day = file.createdAt.slice(0, 10);
  return { blob: new Blob([JSON.stringify(file)], { type: 'application/json' }), name: `budget-backup-${day}.json` };
}

/** Make a backup and hand it to the browser as a download. */
export async function downloadBackup(store: Store, key: CryptoKey): Promise<void> {
  const { blob, name } = await makeBackup(store, key);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  await kvSet('lastBackupAt', Date.now());
}

export function parseBackup(text: string): BackupFile {
  let f: BackupFile;
  try {
    f = JSON.parse(text);
  } catch {
    throw new Error("That file isn't a budget backup.");
  }
  if (
    f?.format !== 'budget-backup' || f.v !== 1 ||
    typeof f.data?.iv !== 'string' || typeof f.data?.ct !== 'string' ||
    !f.recovery || typeof f.recovery !== 'object' ||
    typeof f.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(f.createdAt)
  ) throw new Error("That file isn't a budget backup this app can read.");
  return f;
}

/** Decrypt a backup. Tries the current key first; otherwise needs the Recovery Kit code it was made with. */
export async function openBackup(f: BackupFile, currentKey: CryptoKey, recoveryCode?: string): Promise<Op[]> {
  try {
    return await decryptJSON<Op[]>(currentKey, f.data, AAD);
  } catch {
    if (!recoveryCode) throw new NeedsCode();
    const key = await unwrapWithRecovery(f.recovery, recoveryCode);
    return decryptJSON<Op[]>(key, f.data, AAD);
  }
}

export class NeedsCode extends Error {
  constructor() {
    super('This backup was made with a different Recovery Kit. Enter that code to open it.');
    this.name = 'NeedsCode';
  }
}
