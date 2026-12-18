import { describe, expect, it } from 'vitest';
import { WrongSecret, encryptBlob, generateDataKey, newRecoveryCode, sameKey } from '../src/core/crypto';
import { KEYRING_PATH, SyncAlarm, SyncSetupError, joinSync, setupSync, OPS_PER_FILE } from '../src/core/sync/engine';
import { FakeTransport } from '../src/core/sync/transport';
import { SimDevice, rng } from './sync-helpers';

async function world(n: number) {
  const t = new FakeTransport();
  const key = await generateDataKey();
  const devs = Array.from({ length: n }, (_, i) => new SimDevice(`dev${String.fromCharCode(97 + i)}`, key, t, `Device ${i}`));
  return { t, key, devs };
}

describe('keyring', () => {
  it('setup then join yields the same key; wrong code rejected', async () => {
    const t = new FakeTransport();
    const dek = await generateDataKey();
    const code = newRecoveryCode();
    expect(await setupSync(t, dek, code)).toEqual({ created: true });
    expect(t.files.has(KEYRING_PATH)).toBe(true);
    // keyring holds only ciphertext, never the code or raw key
    const text = new TextDecoder().decode(t.files.get(KEYRING_PATH));
    expect(text).not.toContain(code);
    expect(Object.keys(JSON.parse(text).wraps)).toEqual(['recovery']);

    expect(await setupSync(t, dek, code)).toEqual({ created: false }); // idempotent
    expect(t.commits).toBe(1);
    expect(await sameKey(await joinSync(t, code.toLowerCase()), dek)).toBe(true);
    await expect(joinSync(t, newRecoveryCode())).rejects.toBeInstanceOf(WrongSecret);
    await expect(setupSync(t, await generateDataKey(), newRecoveryCode())).rejects.toBeInstanceOf(SyncSetupError);
    await expect(setupSync(t, await generateDataKey(), code)).rejects.toBeInstanceOf(SyncSetupError);
    await expect(joinSync(new FakeTransport(), code)).rejects.toBeInstanceOf(SyncSetupError);
  });
});

describe('sync', () => {
  it('two devices exchange edits; re-sync is idempotent', async () => {
    const { t, devs: [a, b] } = await world(2);
    a.edit('t1', 'payee', 'Coffee');
    a.edit('t1', 'amount', -450);
    const r1 = await a.doSync();
    expect(r1).toMatchObject({ pushed: 2, pulled: 0 });
    expect(t.files.has('devices/deva/1.bin')).toBe(true);

    const r2 = await b.doSync();
    expect(r2).toMatchObject({ pushed: 0, pulled: 2 });
    expect(b.state()).toEqual(a.state());
    expect(r2.devices.find((d) => d.id === 'deva')).toMatchObject({ lastSeq: 1, name: 'Device 0' });

    const commits = t.commits;
    const again = await b.doSync();
    expect(again).toMatchObject({ pushed: 0, pulled: 0 });
    expect(await a.doSync()).toMatchObject({ pushed: 0, pulled: 0 });
    expect(t.commits).toBe(commits); // nothing new written
  });

  for (const n of [2, 3]) {
    it(`${n} devices converge under random interleavings`, async () => {
      for (let seed = 1; seed <= 15; seed++) {
        const { devs } = await world(n);
        const r = rng(seed * 7919 + n);
        for (let step = 0; step < 40; step++) {
          const d = devs[Math.floor(r() * n)];
          if (r() < 0.6) d.edit(`t${Math.floor(r() * 5)}`, ['payee', 'amount', 'note'][Math.floor(r() * 3)], Math.floor(r() * 1000));
          else await d.doSync();
        }
        // Two full rounds reach everyone.
        for (let round = 0; round < 2; round++) for (const d of devs) await d.doSync();
        for (const d of devs.slice(1)) expect(d.state()).toEqual(devs[0].state());
        // And once converged, another round changes nothing.
        for (const d of devs) expect(await d.doSync()).toMatchObject({ pulled: 0, pushed: 0 });
      }
    });
  }

  it('large pushes are split into several files in one commit', async () => {
    const { t, devs: [a, b] } = await world(2);
    for (let i = 0; i < OPS_PER_FILE * 2 + 5; i++) a.edit(`t${i}`, 'amount', i);
    const before = t.commits;
    await a.doSync();
    expect(t.commits).toBe(before + 1);
    expect([...t.files.keys()].filter((p) => p.startsWith('devices/deva/'))).toHaveLength(3);
    await b.doSync();
    expect(b.state()).toEqual(a.state());
  });

  it('recovers when the app closed after uploading but before saving state', async () => {
    const { devs: [a, b] } = await world(2);
    a.edit('t1', 'payee', 'X');
    const saved = structuredClone(a.sync);
    await a.doSync();
    a.sync = saved; // state write lost
    a.edit('t1', 'payee', 'Y');
    const r = await a.doSync();
    expect(r.pushed).toBe(1); // only the new op, continuing the chain at file 2
    expect(a.sync.myFileSeq).toBe(2);
    await b.doSync();
    expect(b.state()).toEqual(a.state());
  });

  it('does not mutate the caller state object', async () => {
    const { devs: [a] } = await world(1);
    a.edit('t1', 'payee', 'X');
    const st = a.sync;
    const copy = structuredClone(st);
    await a.doSync();
    expect(st).toEqual(copy);
  });
});

describe('alarms', () => {
  async function twoSynced() {
    const w = await world(2);
    const [a, b] = w.devs;
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    a.edit('t1', 'payee', 'A2');
    await a.doSync();
    await b.doSync();
    return w;
  }

  async function expectAlarm(p: Promise<unknown>, kind: string, device = 'deva') {
    const e = (await p.catch((x) => x)) as SyncAlarm;
    expect(e).toBeInstanceOf(SyncAlarm);
    expect(e.kind).toBe(kind);
    expect(e.device).toBe(device);
    expect(e.message).toMatch(/Nothing was merged/);
    return e as SyncAlarm;
  }

  it('rollback: fewer files than seen', async () => {
    const { t, devs: [a, b] } = await twoSynced();
    t.deleteFile('devices/deva/2.bin');
    const e = await expectAlarm(b.doSync(), 'rollback');
    expect(e.message).toContain('Device 0');
  });

  it('rollback: whole repo restored to an old snapshot', async () => {
    const { t, devs: [a, b] } = await world(2);
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    const snap = t.snapshot();
    a.edit('t1', 'payee', 'A2');
    await a.doSync();
    await b.doSync();
    t.rollback(snap);
    await expectAlarm(b.doSync(), 'rollback');
    // the device that wrote the files notices too
    await expectAlarm(a.doSync(), 'rollback');
  });

  it('rollback: a device folder vanished', async () => {
    const { t, devs: [, b] } = await twoSynced();
    t.deleteFile('devices/deva/1.bin');
    t.deleteFile('devices/deva/2.bin');
    await expectAlarm(b.doSync(), 'rollback');
  });

  it('missing: a gap in the numbering', async () => {
    const { t, devs: [a, b] } = await world(2);
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    a.edit('t1', 'payee', 'A2');
    await a.doSync();
    t.deleteFile('devices/deva/1.bin');
    await expectAlarm(b.doSync(), 'missing');
    expect(b.all.size).toBe(0); // nothing applied, not even file 2
  });

  it('tamper: flipped byte, and nothing from any device is applied', async () => {
    const { t, devs: [a, b, c] } = await world(3);
    a.edit('t1', 'payee', 'A1');
    c.edit('t2', 'payee', 'C1');
    await a.doSync();
    await c.doSync();
    t.tamper('devices/deva/1.bin');
    await expectAlarm(b.doSync(), 'tamper');
    expect(b.applyCalls).toBe(0);
    expect(b.sync.seen).toEqual({});
  });

  it('tamper: file copied into another device folder or renumbered', async () => {
    const { t, devs: [a, b, c] } = await world(3);
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    c.edit('t2', 'payee', 'C1');
    await c.doSync();
    t.overwrite('devices/devc/1.bin', t.files.get('devices/deva/1.bin')!);
    await expectAlarm(b.doSync(), 'tamper', 'devc');

    const w = await world(2);
    w.devs[0].edit('t1', 'payee', 'A1');
    await w.devs[0].doSync();
    w.t.overwrite('devices/deva/2.bin', w.t.files.get('devices/deva/1.bin')!); // replay as file 2
    await expectAlarm(w.devs[1].doSync(), 'tamper');
  });

  it('tamper: valid file that skips the chain (prevHash mismatch)', async () => {
    const { t, key, devs: [a, b] } = await world(2);
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    // Even someone holding the key cannot splice a file that does not chain to the last one.
    const forged = await encryptBlob(key, { device: 'deva', seq: 2, prevHash: '00'.repeat(32), epoch: 0, at: 0 }, new TextEncoder().encode('{"ops":[]}'));
    t.overwrite('devices/deva/2.bin', forged);
    await expectAlarm(b.doSync(), 'tamper');
  });

  it('tamper: wrong key', async () => {
    const { t, devs: [a] } = await world(1);
    a.edit('t1', 'payee', 'A1');
    await a.doSync();
    const other = new SimDevice('devz', await generateDataKey(), t);
    await expectAlarm(other.doSync(), 'tamper');
  });
});
