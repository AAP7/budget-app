// App-level session: lock state, the open store, the materialized State and "today".
// The data key lives only here (in memory) while unlocked.
import { openStore, emptyState, type Store } from '../core/store';
import type { ISODate, State } from '../core/types';
import { iso } from '../core/dates';
import { toSessionKey } from '../core/crypto';
import { loadVault, type VaultRecord } from './lib/vault';
import { kvWipe } from './lib/kv';
import { syncService } from './lib/sync.svelte';
import { reminders } from './lib/reminders.svelte';

export type Phase = 'loading' | 'welcome' | 'locked' | 'ready';

/** How long the app may sit hidden before it locks again. */
export const LOCK_AFTER_MS = 5 * 60 * 1000;
export const STORE_DB = 'budget';

export function localToday(): ISODate {
  const d = new Date();
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

class AppSession {
  phase = $state<Phase>('loading');
  state = $state.raw<State>(emptyState());
  today = $state<ISODate>(localToday());
  /** Set when the vault exists (device is set up). */
  vault = $state.raw<VaultRecord | null>(null);
  /** Last route the person was on before locking, restored after unlock. */
  resumeHash = '';

  store: Store | null = null;
  key: CryptoKey | null = null;
  #unsub: (() => void) | null = null;
  #hiddenAt = 0;
  #hiddenTimer: ReturnType<typeof setTimeout> | undefined;

  toReviewCount = $derived(Object.values(this.state.txns).filter((t) => !t.reviewed).length);

  async init() {
    this.vault = (await loadVault()) ?? null;
    this.phase = this.vault ? 'locked' : 'welcome';
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => this.#onVisibility());
    }
  }

  #onVisibility() {
    if (document.visibilityState === 'hidden') {
      this.#hiddenAt = Date.now();
      // Lock even if the app is never shown again, so the key does not sit in memory for days.
      // (Browsers may delay timers in the background; the check on return below still applies.)
      clearTimeout(this.#hiddenTimer);
      this.#hiddenTimer = setTimeout(() => {
        if (this.phase === 'ready' && document.visibilityState === 'hidden') this.lock();
      }, LOCK_AFTER_MS);
    } else {
      clearTimeout(this.#hiddenTimer);
      this.today = localToday();
      if (this.phase === 'ready' && this.#hiddenAt && Date.now() - this.#hiddenAt > LOCK_AFTER_MS) this.lock();
      else if (this.phase === 'ready') void syncService.maybeAutoSync();
      this.#hiddenAt = 0;
    }
  }

  /** Open the encrypted store with an unwrapped data key. */
  async openWith(key: CryptoKey, deviceId: string) {
    // Hold only a non-extractable copy in memory: page scripts can use it but not read it out.
    key = await toSessionKey(key);
    const store = await openStore({ dbName: STORE_DB, deviceId, key });
    this.key = key;
    this.store = store;
    this.state = store.state();
    this.#unsub?.();
    this.#unsub = store.subscribe((s) => (this.state = s));
    this.vault = (await loadVault()) ?? this.vault;
    this.today = localToday();
    await syncService.attach(store, key);
    await reminders.load(key);
  }

  enter() {
    this.phase = 'ready';
    void syncService.maybeAutoSync();
  }

  lock() {
    clearTimeout(this.#hiddenTimer);
    this.resumeHash = location.hash;
    this.#unsub?.();
    this.#unsub = null;
    syncService.detach();
    reminders.clear();
    this.store?.close();
    this.store = null;
    this.key = null;
    this.state = emptyState();
    this.phase = this.vault ? 'locked' : 'welcome';
  }

  async refreshVault() {
    this.vault = (await loadVault()) ?? null;
  }

  /** Delete every local database for this app and start over. */
  async wipe() {
    this.lock();
    await kvWipe();
    const dbs = (await indexedDB.databases?.()) ?? [{ name: STORE_DB }];
    await Promise.all(
      dbs
        .map((d) => d.name)
        .filter((n): n is string => !!n)
        .map(
          (name) =>
            new Promise<void>((resolve) => {
              const r = indexedDB.deleteDatabase(name);
              r.onsuccess = r.onerror = r.onblocked = () => resolve();
            }),
        ),
    );
    // Small UI flags and the offline copy of the app itself: nothing secret, but "wipe" means everything.
    try { localStorage.clear(); sessionStorage.clear(); } catch { /* storage may be disabled */ }
    try {
      if (typeof caches !== 'undefined') await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } catch { /* ignore */ }
    this.vault = null;
    this.resumeHash = '';
    this.phase = 'welcome';
    location.hash = '#/';
  }
}

export const app = new AppSession();

/** The open store; screens are only rendered when unlocked. */
export function store(): Store {
  if (!app.store) throw new Error('Locked');
  return app.store;
}
