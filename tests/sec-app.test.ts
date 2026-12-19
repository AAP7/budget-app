// App session security: the key held in memory, auto-lock while hidden, and wipe.
import 'fake-indexeddb/auto';
import { afterAll, describe, expect, it, vi } from 'vitest';

// Minimal browser globals for session.svelte.ts (vitest runs in node).
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
vi.stubGlobal('document', doc);
vi.stubGlobal('location', { hash: '#/' });
afterAll(() => vi.unstubAllGlobals());

const { app, LOCK_AFTER_MS } = await import('../src/ui/session.svelte');
const { createVault, loadVault } = await import('../src/ui/lib/vault');

const { key, vault } = await createVault('123456');

function setVisibility(v: DocumentVisibilityState) {
  doc.visibilityState = v;
  doc.dispatchEvent(new Event('visibilitychange'));
}

describe('app session', () => {
  it('holds a non-extractable key, and locks (dropping it) after 5 minutes hidden even if never shown again', async () => {
    await app.init();
    expect(app.phase).toBe('locked');
    await app.openWith(key, vault.deviceId);
    app.enter();
    expect(app.phase).toBe('ready');
    expect(app.key!.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', app.key!)).rejects.toThrow();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setVisibility('hidden');
      vi.advanceTimersByTime(LOCK_AFTER_MS - 1000);
      expect(app.phase).toBe('ready');
      vi.advanceTimersByTime(2000);
      expect(app.phase).toBe('locked');
      expect(app.key).toBeNull();
      expect(app.store).toBeNull();
      expect(Object.keys(app.state.txns)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      setVisibility('visible');
    }
  });

  it('coming back within 5 minutes keeps the app open; after 5 minutes it locks', async () => {
    await app.init();
    await app.openWith(key, vault.deviceId);
    app.enter();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setVisibility('hidden');
      vi.advanceTimersByTime(60_000);
      setVisibility('visible');
      expect(app.phase).toBe('ready');
      vi.advanceTimersByTime(LOCK_AFTER_MS * 2); // the hidden timer was cancelled
      expect(app.phase).toBe('ready');
      setVisibility('hidden');
      vi.setSystemTime(Date.now() + LOCK_AFTER_MS + 1000); // timers frozen in background, clock moves on
      setVisibility('visible');
      expect(app.phase).toBe('locked');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves to the new day after midnight while the app stays open', () => {
    const before = app.today;
    app.refreshToday('2099-01-02');
    expect(app.today).toBe('2099-01-02');
    app.refreshToday(before);
    expect(app.today).toBe(before);
  });

  it("wipe deletes this app's databases, so nothing is left to unlock, and leaves other apps' alone", async () => {
    // Another Pages site of the same user shares the <user>.github.io origin.
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open('other-app', 1);
      r.onsuccess = () => { r.result.close(); resolve(); };
      r.onerror = () => reject(r.error);
    });
    await app.openWith(key, vault.deviceId);
    app.enter();
    await app.store!.put('txns', { id: 't1', date: '2026-12-18', amount: -685, payee: 'Tim Hortons', accountId: 'x', categoryId: null, reviewed: true });
    await app.wipe();
    expect(app.phase).toBe('welcome');
    expect(app.key).toBeNull();
    expect((await indexedDB.databases()).map((d) => d.name)).toEqual(['other-app']);
    expect(await loadVault()).toBeUndefined();
  });
});
