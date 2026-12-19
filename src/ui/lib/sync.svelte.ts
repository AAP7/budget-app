// Sync service: owns the GitHub settings (sealed with the data key) and the engine's
// SyncLocalState (persisted in IndexedDB), runs sync rounds and exposes status to the UI.
import type { Store } from '../../core/store';
import { encryptJSON, decryptJSON, unwrapWithRecovery, WrongSecret, type EncRecord } from '../../core/crypto';
import { GitHubTransport, GitHubError, type AccessCheck } from '../../core/sync/github';
import { TransportConflict, type Transport } from '../../core/sync/transport';
import { syncOnce, setupSync, joinSync, emptySyncState, SyncAlarm, SyncSetupError, type SyncLocalState } from '../../core/sync/engine';
import { kvGet, kvSet, kvDel } from './kv';
import { loadVault } from './vault';

/** Run `fn` while holding a lock shared by every tab of this app (when the browser supports it),
 *  so two open tabs never upload the same batch number at once. */
function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks?.request) return fn();
  return locks.request('budget-sync', fn) as Promise<T>;
}

export interface SyncConfig {
  owner: string;
  repo: string;
  token: string;
  deviceName: string;
}

interface SyncRecord {
  config: SyncConfig;
  local: SyncLocalState;
  lastSyncAt: number | null;
  devices: DeviceInfo[];
  tokenExpiresAt?: number;
}

export interface DeviceInfo { id: string; name?: string; lastSeq: number; lastSeenAt: number }

/** What the service needs from a transport (GitHubTransport in the app, a fake in tests). */
export type SyncTransport = Transport & {
  checkAccess(): Promise<AccessCheck>;
  tokenExpiresAt?: Date;
  /** Can this token also write to another repo? (GitHubTransport implements it.) */
  canWriteRepo?(owner: string, repo: string): Promise<boolean>;
};
export type TransportFactory = (c: { owner: string; repo: string; token: string }) => SyncTransport;
const githubFactory: TransportFactory = (c) => new GitHubTransport(c);

const KEY = 'sync';
const AAD = 'budget/ui/sync/v1';
const AUTO_EVERY_MS = 5 * 60 * 1000;
const AFTER_CHANGE_MS = 15 * 1000;

export function guessDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux computer';
  return 'This device';
}

/** The GitHub repo whose Pages site is serving this app (owner.github.io/repo/), if any. */
export function hostingRepo(loc: { hostname: string; pathname: string } | undefined = globalThis.location): { owner: string; repo: string } | null {
  if (!loc) return null;
  const m = /^([A-Za-z0-9-]+)\.github\.io$/i.exec(loc.hostname);
  if (!m) return null;
  const first = loc.pathname.split('/').filter(Boolean)[0];
  return { owner: m[1], repo: first ? decodeURIComponent(first) : `${m[1]}.github.io` };
}

/**
 * The repo this build of the app came from ('owner/repo', set as VITE_APP_REPO by the deploy
 * workflow). Needed when the app is served from a custom domain, where the address no longer
 * says which repo publishes it.
 */
export function builtFromRepo(v: unknown = import.meta.env?.VITE_APP_REPO): { owner: string; repo: string } | null {
  if (typeof v !== 'string') return null;
  const m = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/.exec(v.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** The repo that publishes this app: from a github.io address, else from the build. */
export function appRepo(): { owner: string; repo: string } | null {
  return hostingRepo() ?? builtFromRepo();
}

/**
 * Refuse sync settings that would put the whole budget at risk if the token leaked:
 * - only fine-grained tokens (github_pat_…): a classic token reaches every repo the person owns;
 * - only private repos: the files are encrypted, but nobody else should be able to copy them;
 * - never a token that can also write the repo this app's code is published from: a thief could
 *   publish a changed app that reads everything on every device.
 */
export async function checkSyncTarget(
  transport: SyncTransport,
  owner: string,
  repo: string,
  token: string,
  host: { owner: string; repo: string } | null = appRepo(),
): Promise<void> {
  if (!/^github_pat_[A-Za-z0-9_]{20,}$/.test(token.trim())) {
    throw new Error('Use a fine-grained sync key (it starts with github_pat_) that can only reach your budget repo. Older "classic" tokens can reach all your repos.');
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (host && same(host.owner, owner) && same(host.repo, repo)) {
    throw new Error("That is the repo this app's code lives in, and it is public. Make a separate private repo for your budget.");
  }
  const access = await transport.checkAccess();
  if (!access.ok) throw new Error(access.message ?? 'Could not reach that repo.');
  if (access.isPrivate === false) {
    throw new Error('That repo is public. Make it private on GitHub (Settings → Danger zone → Change visibility), then try again.');
  }
  if (host && transport.canWriteRepo && (await transport.canWriteRepo(host.owner, host.repo))) {
    throw new Error(
      `This sync key can also change ${host.owner}/${host.repo}, where this app's code lives. Make a new key with "Only select repositories" and pick just your budget repo.`,
    );
  }
}

/** Turn any error from setup/sync into one plain sentence. */
export function plainError(e: unknown): string {
  if (e instanceof SyncAlarm || e instanceof SyncSetupError || e instanceof GitHubError || e instanceof SyncPaused) return e.message;
  if (e instanceof Error && e.name === 'WrongSecret') return e.message;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return "You're offline. Sync will try again when you're back.";
  return e instanceof Error ? e.message : 'Something went wrong.';
}

/** Sync refused to run for a safety reason (shown to the person as is). */
export class SyncPaused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncPaused';
  }
}

export class SyncService {
  /** Swappable for tests. */
  makeTransport: TransportFactory = githubFactory;

  configured = $state(false);
  syncing = $state(false);
  lastSyncAt = $state<number | null>(null);
  devices = $state.raw<DeviceInfo[]>([]);
  error = $state<string | null>(null);
  /** Rollback / tamper alarm: shown until the person deals with it. Sync pauses meanwhile. */
  alarm = $state<string | null>(null);
  tokenExpiresAt = $state<number | null>(null);
  repoLabel = $state('');
  deviceId = $state('');
  deviceName = $state('');

  #store: Store | null = null;
  #key: CryptoKey | null = null;
  #rec: SyncRecord | null = null;
  #transport: SyncTransport | null = null;
  #transportKey = '';
  #timer: ReturnType<typeof setTimeout> | undefined;
  #interval: ReturnType<typeof setInterval> | undefined;
  #unsub: (() => void) | null = null;
  #running: Promise<void> | null = null;
  /** GitHub asked us to slow down: no automatic rounds before this time (ms). */
  #pausedUntil = 0;
  /** The repo's visibility was checked this session (it can be flipped to public later). */
  #privacyChecked = false;

  async attach(store: Store, key: CryptoKey) {
    this.detach();
    this.#store = store;
    this.#key = key;
    this.deviceId = store.deviceId;
    this.deviceName = guessDeviceName();
    const sealed = await kvGet<EncRecord>(KEY);
    if (sealed) {
      try {
        this.#rec = await decryptJSON<SyncRecord>(key, sealed, AAD);
      } catch {
        this.#rec = null; // sealed with another key (e.g. after a restore): treat as not set up
      }
    }
    this.#loadFromRec();
    this.#unsub = store.subscribe(() => this.#scheduleSoon());
    this.#interval = setInterval(() => void this.maybeAutoSync(), AUTO_EVERY_MS);
    if (typeof window !== 'undefined') window.addEventListener('online', this.#onOnline);
  }

  detach() {
    clearTimeout(this.#timer);
    clearInterval(this.#interval);
    this.#unsub?.();
    this.#unsub = null;
    if (typeof window !== 'undefined') window.removeEventListener('online', this.#onOnline);
    this.#store = null;
    this.#key = null;
    this.#rec = null;
    this.#transport = null;
    this.#transportKey = '';
    this.#privacyChecked = false;
    this.configured = false;
    this.devices = [];
    this.error = null;
  }

  #onOnline = () => void this.maybeAutoSync();

  #loadFromRec() {
    const r = this.#rec;
    this.configured = !!r;
    this.lastSyncAt = r?.lastSyncAt ?? null;
    this.devices = r?.devices ?? [];
    this.tokenExpiresAt = r?.tokenExpiresAt ?? null;
    this.repoLabel = r ? `${r.config.owner}/${r.config.repo}` : '';
    if (r?.config.deviceName) this.deviceName = r.config.deviceName;
    // Keep the same transport between rounds (it caches the repo tree and ETag).
    const tk = r ? `${r.config.owner}/${r.config.repo}/${r.config.token}` : '';
    if (tk !== this.#transportKey) {
      this.#transportKey = tk;
      this.#transport = r ? this.makeTransport({ owner: r.config.owner, repo: r.config.repo, token: r.config.token }) : null;
    }
  }

  async #save() {
    if (!this.#key) return;
    if (!this.#rec) { await kvDel(KEY); return; }
    await kvSet(KEY, await encryptJSON(this.#key, this.#rec, AAD));
  }

  #scheduleSoon() {
    if (!this.configured || this.alarm) return;
    clearTimeout(this.#timer);
    const wait = Math.max(AFTER_CHANGE_MS, this.#pausedUntil - Date.now());
    this.#timer = setTimeout(() => void this.syncNow({ quiet: true }), wait);
  }

  async maybeAutoSync() {
    if (!this.configured || this.alarm || this.syncing) return;
    if (Date.now() < this.#pausedUntil) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (this.lastSyncAt && Date.now() - this.lastSyncAt < 60_000) return;
    await this.syncNow({ quiet: true });
  }

  /** Run one sync round. Errors are kept in `error` / `alarm`; returns true on success. */
  async syncNow(opts: { quiet?: boolean } = {}): Promise<boolean> {
    if (!this.#store || !this.#key || !this.#rec || !this.#transport) return false;
    if (this.#running) { await this.#running; return !this.error; }
    const store = this.#store, key = this.#key, rec = this.#rec, transport = this.#transport;
    let ok = false;
    this.syncing = true;
    this.#running = (async () => {
      try {
        if (!this.#privacyChecked && typeof transport.checkAccess === 'function') {
          const access = await transport.checkAccess();
          if (access.ok && access.isPrivate === false) {
            throw new SyncPaused('Sync is paused: your budget repo is now public. Make it private on GitHub (Settings → Danger zone → Change visibility), then press Sync now.');
          }
          if (access.ok) this.#privacyChecked = true;
        }
        const res = await withSyncLock(() => syncOnce({
          transport,
          key,
          deviceId: store.deviceId,
          deviceName: rec.config.deviceName,
          localState: rec.local,
          getLocalOps: (since) => store.localOpsSince(since),
          applyRemote: (ops) => store.applyRemote(ops),
        }));
        rec.local = res.localState;
        rec.lastSyncAt = Date.now();
        rec.devices = res.devices;
        if (transport.tokenExpiresAt) rec.tokenExpiresAt = transport.tokenExpiresAt.getTime();
        await this.#save();
        this.#loadFromRec();
        this.error = null;
        this.alarm = null;
        this.#pausedUntil = 0;
        ok = true;
      } catch (e) {
        if (e instanceof GitHubError && e.code === 'rate_limited') {
          this.#pausedUntil = e.resetAt ? Math.min(e.resetAt.getTime(), Date.now() + 3_600_000) : Date.now() + 10 * 60_000;
        }
        if (e instanceof SyncAlarm) this.alarm = e.message;
        else if (opts.quiet && (e instanceof TransportConflict || (e instanceof GitHubError && (e.code === 'offline' || e.code === 'conflict')))) {
          // Offline, or another device/tab saved first: nothing lost, the next round picks it up.
          if (!(e instanceof GitHubError && e.code === 'offline')) this.#scheduleSoon();
        } else this.error = plainError(e);
      } finally {
        this.syncing = false;
      }
    })();
    await this.#running;
    this.#running = null;
    return ok;
  }

  /** First device: check access, put the keyring in the repo, save settings, first sync. */
  async setup(owner: string, repo: string, token: string, recoveryCode: string): Promise<void> {
    if (!this.#store || !this.#key) throw new Error('Unlock first.');
    // The in-memory key cannot be read out (see toSessionKey), and the keyring needs it wrapped.
    // Open a fresh copy with the code the person typed: this also proves the code is the one that
    // belongs to this budget, so the repo is never locked with a code they don't have.
    const vault = await loadVault();
    let dek = this.#key;
    const transport = this.makeTransport({ owner: owner.trim(), repo: repo.trim(), token: token.trim() });
    if (vault) {
      try {
        dek = await unwrapWithRecovery(vault.recovery, recoveryCode);
      } catch (e) {
        if (!(e instanceof WrongSecret) || e.reason === 'typo') throw e;
        // Not this device's code. If it opens the budget already in the repo, this is a second
        // device that has its own budget: say so, so it can switch to the repo's budget instead.
        await checkSyncTarget(transport, owner.trim(), repo.trim(), token);
        const opensRepo = await joinSync(transport, recoveryCode).then(() => true, () => false);
        if (opensRepo) throw new SyncSetupError("That Recovery Kit is for the budget already in this repo, from another device. This device has its own budget.", true);
        throw e;
      }
    } else if (!dek.extractable) throw new Error('Unlock first.');
    await checkSyncTarget(transport, owner.trim(), repo.trim(), token);
    await setupSync(transport, dek, recoveryCode);
    await this.saveConfig({ owner: owner.trim(), repo: repo.trim(), token: token.trim(), deviceName: this.deviceName || guessDeviceName() });
    await this.syncNow();
    if (this.error) throw new Error(this.error);
  }

  /** Store settings after a join (called once the store is open with the joined key). */
  async saveConfig(config: SyncConfig, local: SyncLocalState = emptySyncState()) {
    this.#rec = { config, local, lastSyncAt: null, devices: [] };
    await this.#save();
    this.#loadFromRec();
  }

  async rename(name: string) {
    if (!this.#rec) return;
    this.#rec.config.deviceName = name.trim().slice(0, 60) || guessDeviceName();
    await this.#save();
    this.#loadFromRec();
  }

  async disconnect() {
    this.#rec = null;
    this.alarm = null;
    this.error = null;
    await this.#save();
    this.#loadFromRec();
  }

  /** Clear an alarm and forget what we had seen, so the next round re-verifies from scratch.
   *  Only offered after the person has read the warning. */
  async resetAfterAlarm() {
    if (!this.#rec) return;
    // Forget our own upload history too: the next round re-reads our folder as it is now, adopts it,
    // and re-uploads anything of ours that went missing (if the alarm was about this device).
    this.#rec.local = emptySyncState();
    this.alarm = null;
    await this.#save();
  }

  /**
   * Call after the local change log was replaced (backup restore). The old cursors describe a
   * log that no longer exists: changes from other devices it held would never be downloaded
   * again. Start over so the next round re-reads every device's files and re-uploads ours.
   */
  async resetAfterRestore() {
    if (!this.#rec) return;
    this.#rec.local = emptySyncState();
    await this.#save();
  }
}

export const syncService = new SyncService();

/** New device: fetch the keyring with the Recovery Kit code and return the data key. */
export async function joinWithRepo(owner: string, repo: string, token: string, recoveryCode: string, factory: TransportFactory = githubFactory): Promise<CryptoKey> {
  const transport = factory({ owner: owner.trim(), repo: repo.trim(), token: token.trim() });
  await checkSyncTarget(transport, owner.trim(), repo.trim(), token);
  return joinSync(transport, recoveryCode);
}
