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
/** How long the app may sit open on screen with nobody touching it before it locks. */
export const IDLE_LOCK_MS = 5 * 60 * 1000;
export const STORE_DB = 'budget';
/** Prefix of every localStorage / sessionStorage key this app writes. */
export const APP_STORAGE_PREFIX = 'budget.';
/** Prefix of the service worker's caches (public/sw.js). */
export const APP_CACHE_PREFIX = 'budget-shell-';

export function localToday(): ISODate {
  const d = new Date();
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/** Ask the browser to keep this app's data even when the device runs low on space. Asked again on
 *  each unlock until granted (setup asks once, but a browser may only grant it later). Best effort. */
export async function keepDataOnDevice(): Promise<void> {
  try {
    const s = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (s?.persisted && !(await s.persisted())) await s.persist?.();
  } catch { /* not supported: nothing to do */ }
}

class AppSession {
  phase = $state<Phase>('loading');
  state = $state.raw<State>(emptyState());
  today = $state<ISODate>(localToday());
  /** Set when the vault exists (device is set up). */
  vault = $state.raw<VaultRecord | null>(null);
  /** Last route the person was on before locking, restored after unlock. */
  resumeHash = '';
  /** Repo details carried from Sync to the join step after "use the budget in this repo". Memory only. */
  joinPrefill: { owner: string; repo: string; token: string } | null = null;

  store: Store | null = null;
  key: CryptoKey | null = null;
  #unsub: (() => void) | null = null;
  #hiddenAt = 0;
  #hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  #lastActive = Date.now();
  #channel: BroadcastChannel | null = null;

  toReviewCount = $derived(Object.values(this.state.txns).filter((t) => !t.reviewed).length);

  async init() {
    this.vault = (await loadVault()) ?? null;
    this.phase = this.vault ? 'locked' : 'welcome';
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => this.#onVisibility());
      // Idle lock: an unlocked budget left open on a desk locks itself even while it is on screen.
      const touch = () => (this.#lastActive = Date.now());
      for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
        document.addEventListener(ev, touch, { capture: true, passive: true });
      }
      setInterval(() => {
        this.checkIdle();
        this.refreshToday();
      }, 15_000);
    }
    // Locking (or wiping) in one tab locks every other open tab of the app too.
    if (typeof BroadcastChannel !== 'undefined') {
      this.#channel = new BroadcastChannel('budget-session');
      this.#channel.onmessage = (e) => {
        if (e.data === 'lock' && this.phase === 'ready') this.lock(false);
        if (e.data === 'wipe') { this.lock(false); this.vault = null; this.phase = 'welcome'; }
      };
    }
  }

  /** Move to the new day after midnight while the app stays open (only when it changed, so nothing re-renders otherwise). */
  refreshToday(now = localToday()) {
    if (now !== this.today) this.today = now;
  }

  /** Lock if nobody has touched the app for IDLE_LOCK_MS. */
  checkIdle(now = Date.now()) {
    if (this.phase === 'ready' && now - this.#lastActive > IDLE_LOCK_MS) this.lock();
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
    void keepDataOnDevice();
    await syncService.attach(store, key);
    await reminders.load(key);
  }

  enter() {
    this.#lastActive = Date.now();
    this.phase = 'ready';
    void syncService.maybeAutoSync();
  }

  lock(broadcast = true) {
    if (broadcast) this.#channel?.postMessage('lock');
    clearTimeout(this.#hiddenTimer);
    this.resumeHash = typeof location !== "undefined" ? location.hash : "";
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
    this.lock(false);
    this.#channel?.postMessage('wipe');
    // Only this app's own data: on <user>.github.io every Pages site of that user shares this
    // origin, so its other databases, storage and caches belong to other apps.
    await kvWipe(); // the 'budget-ui' database
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase(STORE_DB);
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
    // Small UI flags and the offline copy of the app itself: nothing secret, but "wipe" means everything of ours.
    try {
      for (const s of [localStorage, sessionStorage]) {
        for (const k of Object.keys(s)) if (k.startsWith(APP_STORAGE_PREFIX)) s.removeItem(k);
      }
    } catch { /* storage may be disabled */ }
    try {
      if (typeof caches !== 'undefined') {
        await Promise.all((await caches.keys()).filter((k) => k.startsWith(APP_CACHE_PREFIX)).map((k) => caches.delete(k)));
      }
    } catch { /* ignore */ }
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations?.()) ?? [];
      // Only this app's own worker: other sites on the same github.io origin are not ours to touch.
      const base = new URL('./', location.href).href;
      await Promise.all(regs.filter((r) => r.scope === base).map((r) => r.unregister()));
    } catch { /* ignore */ }
    this.vault = null;
    this.resumeHash = '';
    this.phase = 'welcome';
    location.hash = '#/';
  }

  /** Replace this device's budget with the one another device syncs to a repo: wipe, then join. */
  async replaceWithRepo(prefill: { owner: string; repo: string; token: string }) {
    // Set first: the welcome screen reads it as soon as wipe() shows it.
    this.joinPrefill = prefill;
    try {
      await this.wipe();
    } catch (e) {
      this.joinPrefill = null;
      throw e;
    }
  }
}

export const app = new AppSession();

/** The open store; screens are only rendered when unlocked. */
export function store(): Store {
  if (!app.store) throw new Error('Locked');
  return app.store;
}
