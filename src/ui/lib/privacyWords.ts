// "Words to always remove (like your name)": kept on this device only, in the store's
// encrypted key-value table (sealed with the data key, never synced, never in backups).
import type { Store } from '../../core/store';
import { cleanOwnerWords } from '../../core/privacy';

const KEY = 'privacyWords';

export async function loadPrivacyWords(store: Store): Promise<string[]> {
  try {
    const v = await store.db.get<unknown>(KEY);
    return Array.isArray(v) ? cleanOwnerWords(v.filter((w): w is string => typeof w === 'string')) : [];
  } catch {
    return [];
  }
}

export async function savePrivacyWords(store: Store, words: readonly string[]): Promise<string[]> {
  const clean = cleanOwnerWords(words);
  await store.db.set(KEY, clean);
  return clean;
}

/** "Jane Doe, Main" → ["Jane Doe", "Main"]: commas, semicolons or new lines separate entries. */
export function parseWordsInput(text: string): string[] {
  return cleanOwnerWords(text.split(/[,;\n]+/));
}
