// "Remind me on payday" from Can I afford it?. Kept on this device, sealed with the data key.
import { encryptJSON, decryptJSON, type EncRecord } from '../../core/crypto';
import { kvGet, kvSet } from './kv';

export interface Reminder { id: string; date: string; amount: number; label: string }

const KEY = 'reminders';
const AAD = 'budget/ui/reminders/v1';

class Reminders {
  list = $state.raw<Reminder[]>([]);
  #key: CryptoKey | null = null;

  async load(key: CryptoKey) {
    this.#key = key;
    const sealed = await kvGet<EncRecord>(KEY);
    try {
      this.list = sealed ? await decryptJSON<Reminder[]>(key, sealed, AAD) : [];
    } catch {
      this.list = [];
    }
  }
  clear() { this.#key = null; this.list = []; }
  async #save() { if (this.#key) await kvSet(KEY, await encryptJSON(this.#key, this.list, AAD)); }
  async add(r: Omit<Reminder, 'id'>) { this.list = [...this.list, { ...r, id: crypto.randomUUID() }]; await this.#save(); }
  async remove(id: string) { this.list = this.list.filter((r) => r.id !== id); await this.#save(); }
  due(today: string) { return this.list.filter((r) => r.date <= today); }
}

export const reminders = new Reminders();
