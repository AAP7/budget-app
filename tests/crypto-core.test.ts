import { describe, expect, it } from 'vitest';
import {
  BlobError,
  WrongSecret,
  decryptBlob,
  decryptJSON,
  encryptBlob,
  encryptJSON,
  generateDataKey,
  isValidRecoveryCode,
  newRecoveryCode,
  normalizeRecoveryCode,
  paddedSize,
  parseRecoveryCode,
  readBlobHeader,
  sameKey,
  sha256Hex,
  unwrapWithPin,
  unwrapWithRecovery,
  wrapWithPin,
  wrapWithRecovery,
} from '../src/core/crypto';

const te = new TextEncoder();

describe('records', () => {
  it('round-trips JSON with fresh IVs', async () => {
    const k = await generateDataKey();
    const v = { a: 1, b: ['x', null], c: 'héllo' };
    const r1 = await encryptJSON(k, v);
    const r2 = await encryptJSON(k, v);
    expect(r1.iv).not.toBe(r2.iv);
    expect(r1.ct).not.toBe(r2.ct);
    expect(await decryptJSON(k, r1)).toEqual(v);
  });

  it('rejects wrong key, altered ciphertext and wrong aad', async () => {
    const k = await generateDataKey();
    const r = await encryptJSON(k, { x: 1 }, 'slot-1');
    expect(await decryptJSON(k, r, 'slot-1')).toEqual({ x: 1 });
    await expect(decryptJSON(await generateDataKey(), r, 'slot-1')).rejects.toBeInstanceOf(BlobError);
    await expect(decryptJSON(k, r, 'slot-2')).rejects.toBeInstanceOf(BlobError);
    const bad = { ...r, ct: r.ct.slice(0, 4) + (r.ct[4] === 'A' ? 'B' : 'A') + r.ct.slice(5) };
    await expect(decryptJSON(k, bad, 'slot-1')).rejects.toBeInstanceOf(BlobError);
  });

  it('sha256Hex matches a known vector', async () => {
    expect(await sha256Hex(te.encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('recovery code', () => {
  it('has 7 groups of 4 Crockford characters and is random', () => {
    const a = newRecoveryCode();
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
    expect(newRecoveryCode()).not.toBe(a);
    expect(parseRecoveryCode(a)).toHaveLength(16);
  });

  it('tolerates case, spaces, dashes and look-alike letters', () => {
    // Build a code whose characters include 0 and 1 so we can type O / I / L instead.
    let code = '';
    for (let i = 0; i < 500 && !(code.includes('0') && code.includes('1')); i++) code = newRecoveryCode();
    const typed = code.toLowerCase().replace(/0/g, 'o').replace(/1/, 'i').replace(/1/, 'l').replace(/-/g, '  ');
    expect(normalizeRecoveryCode(typed)).toBe(code);
    expect(isValidRecoveryCode(typed)).toBe(true);
    expect(parseRecoveryCode(typed)).toEqual(parseRecoveryCode(code));
  });

  it('catches every single-character typo and neighbour swap', () => {
    const code = newRecoveryCode().replace(/-/g, '');
    const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    for (let i = 0; i < code.length; i++) {
      for (const ch of ALPHA) {
        if (ch === code[i]) continue;
        const t = code.slice(0, i) + ch + code.slice(i + 1);
        expect(isValidRecoveryCode(t)).toBe(false);
      }
      if (i + 1 < code.length && code[i] !== code[i + 1]) {
        const s = code.slice(0, i) + code[i + 1] + code[i] + code.slice(i + 2);
        expect(isValidRecoveryCode(s)).toBe(false);
      }
    }
    expect(isValidRecoveryCode(code.slice(0, -1))).toBe(false);
    expect(() => parseRecoveryCode('ABCD')).toThrow(WrongSecret);
    expect(() => parseRecoveryCode('ABCD')).toThrow(/28 characters/);
  });
});

describe('wrapping', () => {
  it('recovery wrap round-trips; wrong code is WrongSecret', async () => {
    const dek = await generateDataKey();
    const code = newRecoveryCode();
    const w = await wrapWithRecovery(dek, code);
    const back = await unwrapWithRecovery(w, normalizeRecoveryCode(code.toLowerCase()));
    expect(await sameKey(back, dek)).toBe(true);
    const err = await unwrapWithRecovery(w, newRecoveryCode()).catch((e) => e);
    expect(err).toBeInstanceOf(WrongSecret);
    expect(err.kind).toBe('recovery');
    expect(err.reason).toBe('wrong');
    const typo = await unwrapWithRecovery(w, code.slice(0, -1) + (code.endsWith('0') ? '1' : '0')).catch((e) => e);
    expect(typo.reason).toBe('typo');
  });

  it('unwrap can produce a non-extractable key', async () => {
    const dek = await generateDataKey();
    const code = newRecoveryCode();
    const k = await unwrapWithRecovery(await wrapWithRecovery(dek, code), code, { extractable: false });
    expect(k.extractable).toBe(false);
    const r = await encryptJSON(dek, 'hi');
    expect(await decryptJSON(k, r)).toBe('hi');
  });

  it('PIN wrap uses 600k PBKDF2 and rejects a wrong PIN', async () => {
    const dek = await generateDataKey();
    const w = await wrapWithPin(dek, '482916');
    expect(w.iter).toBe(600_000);
    expect(atob(w.salt)).toHaveLength(16);
    expect(await sameKey(await unwrapWithPin(w, '482916'), dek)).toBe(true);
    const err = await unwrapWithPin(w, '482917').catch((e) => e);
    expect(err).toBeInstanceOf(WrongSecret);
    expect(err.kind).toBe('pin');
    await expect(wrapWithPin(dek, '123')).rejects.toThrow(/6/);
  }, 20_000);
});

describe('blobs', () => {
  const header = { device: 'dev-a', seq: 3, prevHash: 'ab'.repeat(32), epoch: 0, at: 1 };

  it('round-trips and pads to a power of two ≥ 4 KiB', async () => {
    const k = await generateDataKey();
    for (const n of [0, 1, 100, 4092, 4093, 20_000]) {
      const bytes = crypto.getRandomValues(new Uint8Array(n)); // random = incompressible
      const blob = await encryptBlob(k, header, bytes);
      const h = readBlobHeader(blob);
      const hdrLen = new DataView(blob.buffer).getUint16(5);
      const ctLen = blob.length - 7 - hdrLen - 16; // minus GCM tag
      expect(ctLen).toBeGreaterThanOrEqual(4096);
      expect(ctLen & (ctLen - 1)).toBe(0);
      expect(h.device).toBe('dev-a');
      const out = await decryptBlob(k, blob);
      expect(out.bytes).toEqual(bytes);
      expect(out.header.seq).toBe(3);
    }
    expect(paddedSize(0)).toBe(4096);
    expect(paddedSize(4092)).toBe(4096);
    expect(paddedSize(4093)).toBe(8192);
  });

  it('starts with BGT1 and compresses JSON', async () => {
    const k = await generateDataKey();
    const json = te.encode(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, payee: 'Grocery store' }))));
    const blob = await encryptBlob(k, header, json);
    expect(String.fromCharCode(...blob.subarray(0, 4))).toBe('BGT1');
    expect(blob[4]).toBe(1);
    expect(readBlobHeader(blob).z).toBe('gzip');
    expect(blob.length).toBeLessThan(json.length);
    expect((await decryptBlob(k, blob)).bytes).toEqual(json);
  });

  it('detects header tampering, body tampering, wrong key and bad magic', async () => {
    const k = await generateDataKey();
    const blob = await encryptBlob(k, header, te.encode('[1,2,3]'));
    // change "seq":3 to "seq":4 in the header (AAD)
    const s = new TextDecoder().decode(blob.subarray(7, 7 + new DataView(blob.buffer).getUint16(5)));
    const i = 7 + s.indexOf('"seq":3') + 6;
    const h2 = blob.slice();
    h2[i] = '4'.charCodeAt(0);
    expect(readBlobHeader(h2).seq).toBe(4);
    await expect(decryptBlob(k, h2)).rejects.toMatchObject({ code: 'auth' });
    const b2 = blob.slice();
    b2[b2.length - 20] ^= 1;
    await expect(decryptBlob(k, b2)).rejects.toMatchObject({ code: 'auth' });
    await expect(decryptBlob(await generateDataKey(), blob)).rejects.toMatchObject({ code: 'auth' });
    const b3 = blob.slice();
    b3[0] = 0;
    await expect(decryptBlob(k, b3)).rejects.toMatchObject({ code: 'format' });
    await expect(decryptBlob(k, blob.subarray(0, 10))).rejects.toMatchObject({ code: 'format' });
  });
});
