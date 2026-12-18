// WebCrypto helpers: the data key (DEK), Recovery Kit code, PIN wrapping,
// record encryption for IndexedDB and the encrypted blob format for sync files.
//
// Key handling notes
// - The DEK is a random AES-GCM-256 key. It is never derived from a password.
// - The DEK is created *extractable* because WebCrypto can only wrap (encrypt) an
//   extractable key, and we must wrap it at least twice (PIN on this device, Recovery
//   Kit for the sync repo / new devices) and again whenever the PIN changes. It is
//   never exported in the clear by this module: it only leaves memory wrapped.
//   Pass `{ extractable: false }` to the unwrap functions when the caller will never
//   need to re-wrap it (e.g. a read-only session).
// - Wrapping keys (KEKs) derived from the PIN / code are non-extractable and only
//   usable for wrapKey/unwrapKey.

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

/** Treat any Uint8Array as an ArrayBuffer-backed one (we never use SharedArrayBuffer). */
type Bytes = Uint8Array<ArrayBuffer>;
const b = (x: Uint8Array): Bytes => x as Bytes;

// ---------------------------------------------------------------- errors

/** A PIN or Recovery Kit code was wrong (or mistyped). `reason: 'typo'` means the
 *  code failed its built-in check before any decryption was tried. */
export class WrongSecret extends Error {
  readonly kind: 'pin' | 'recovery';
  readonly reason: 'wrong' | 'typo';
  constructor(kind: 'pin' | 'recovery', reason: 'wrong' | 'typo' = 'wrong', message?: string) {
    super(
      message ??
        (kind === 'pin'
          ? 'That PIN is not right.'
          : reason === 'typo'
            ? 'That Recovery Kit code has a typo. Check each group of 4 characters.'
            : 'That Recovery Kit code does not open this budget.'),
    );
    this.name = 'WrongSecret';
    this.kind = kind;
    this.reason = reason;
  }
}

/** An encrypted blob is malformed, or failed authentication (tampered / wrong key). */
export class BlobError extends Error {
  readonly code: 'format' | 'auth' | 'too-large';
  constructor(code: 'format' | 'auth' | 'too-large', message: string) {
    super(message);
    this.name = 'BlobError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- bytes

export function randomBytes(n: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

export function fromBase64(s: string): Bytes {
  const bin = atob(s.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await subtle.digest('SHA-256', b(bytes)));
  let s = '';
  for (const x of d) s += x.toString(16).padStart(2, '0');
  return s;
}

// ---------------------------------------------------------------- records (IndexedDB)

export interface EncRecord {
  iv: string;
  ct: string;
}

/** AES-GCM encrypt a JSON value with a fresh random 12-byte IV. Optional `aad`
 *  (e.g. the record's key) binds the ciphertext to its slot so records cannot be swapped. */
export async function encryptJSON(key: CryptoKey, value: unknown, aad?: string): Promise<EncRecord> {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt(
    aad === undefined ? { name: 'AES-GCM', iv } : { name: 'AES-GCM', iv, additionalData: te.encode(aad) },
    key,
    te.encode(JSON.stringify(value)),
  );
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

/** Throws BlobError('auth') if the record was altered or the key / aad is wrong. */
export async function decryptJSON<T>(key: CryptoKey, rec: EncRecord, aad?: string): Promise<T> {
  let pt: ArrayBuffer;
  try {
    const iv = fromBase64(rec.iv);
    pt = await subtle.decrypt(
      aad === undefined ? { name: 'AES-GCM', iv } : { name: 'AES-GCM', iv, additionalData: te.encode(aad) },
      key,
      fromBase64(rec.ct),
    );
  } catch {
    throw new BlobError('auth', 'Could not unlock this record: wrong key or the data was changed.');
  }
  return JSON.parse(td.decode(pt)) as T;
}

// ---------------------------------------------------------------- data key

/** New random AES-GCM-256 data key. Extractable (see note at top) so it can be wrapped. */
export function generateDataKey(): Promise<CryptoKey> {
  return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** A non-extractable copy of a data key, for holding in memory while the app is unlocked.
 *  Script running in the page (e.g. a malicious browser extension or an injected script) can then
 *  use the key but cannot read its bytes and carry them off. The raw bytes exist only briefly here
 *  and are zeroed. Already non-extractable keys are returned as they are. Re-wrapping (new PIN,
 *  sync setup) needs an extractable key: get a fresh one from unwrapWithPin / unwrapWithRecovery. */
export async function toSessionKey(key: CryptoKey): Promise<CryptoKey> {
  if (!key.extractable) return key;
  const raw = new Uint8Array(await subtle.exportKey('raw', key));
  try {
    return await subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

/** True if two (extractable) keys hold the same bytes. */
export async function sameKey(a: CryptoKey, c: CryptoKey): Promise<boolean> {
  const [x, y] = await Promise.all([subtle.exportKey('raw', a), subtle.exportKey('raw', c)]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  if (u.length !== v.length) return false;
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// ---------------------------------------------------------------- recovery code

// Crockford base32. 128 random bits = 26 chars (top 2 bits zero) + 2 check chars
// = 28 chars, shown as 7 groups of 4: XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DATA_CHARS = 26;
const CODE_CHARS = 28;

function checksum(vals: number[]): number {
  // Weighted sum mod a prime: catches every single wrong character and every
  // swap of two neighbouring characters.
  let s = 0;
  for (let i = 0; i < vals.length; i++) s += (i + 1) * vals[i];
  return s % 1021;
}

function group(s: string): string {
  return s.match(/.{1,4}/g)?.join('-') ?? '';
}

function encodeCode(bytes: Uint8Array): string {
  let n = 0n;
  for (const x of bytes) n = (n << 8n) | BigInt(x);
  const vals: number[] = [];
  for (let i = 0; i < DATA_CHARS; i++) {
    vals.unshift(Number(n & 31n));
    n >>= 5n;
  }
  const c = checksum(vals);
  vals.push(c >> 5, c & 31);
  return group(vals.map((v) => ALPHA[v]).join(''));
}

/** A new Recovery Kit code: 128 random bits, e.g. "7K2M-Q9XD-...-AB". */
export function newRecoveryCode(): string {
  return encodeCode(randomBytes(16));
}

/** Tidy what the person typed: upper-case, drop spaces/dashes, O→0, I/L→1, regroup in 4s.
 *  Does not validate; see isValidRecoveryCode / parseRecoveryCode. */
export function normalizeRecoveryCode(input: string): string {
  const s = input
    .toUpperCase()
    .replace(/[\s\-_.–—]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return group(s);
}

/** The 16 secret bytes of a code. Throws WrongSecret('recovery', 'typo') if the code is malformed. */
export function parseRecoveryCode(input: string): Bytes {
  const s = normalizeRecoveryCode(input).replace(/-/g, '');
  const typo = () => new WrongSecret('recovery', 'typo');
  if (s.length !== CODE_CHARS) {
    throw new WrongSecret(
      'recovery',
      'typo',
      `A Recovery Kit code has ${CODE_CHARS} characters; this one has ${s.length}.`,
    );
  }
  const vals: number[] = [];
  for (const ch of s) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) throw typo();
    vals.push(v);
  }
  const data = vals.slice(0, DATA_CHARS);
  if (data[0] > 7) throw typo(); // 130 bits hold 128: the top 2 bits must be zero
  if (checksum(data) !== vals[DATA_CHARS] * 32 + vals[DATA_CHARS + 1]) throw typo();
  let n = 0n;
  for (const v of data) n = (n << 5n) | BigInt(v);
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
}

export function isValidRecoveryCode(input: string): boolean {
  try {
    parseRecoveryCode(input);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- wrapping

export interface RecoveryWrap {
  v: 1;
  kdf: 'hkdf-sha256';
  salt: string;
  iv: string;
  ct: string;
}

export interface PinWrap {
  v: 1;
  kdf: 'pbkdf2-sha256';
  iter: number;
  salt: string;
  iv: string;
  ct: string;
}

export const PIN_ITERATIONS = 600_000;
const AAD_RECOVERY = te.encode('budget/dek-wrap/v1/recovery');
const AAD_PIN = te.encode('budget/dek-wrap/v1/pin');

async function recoveryKek(code: string, salt: Bytes): Promise<CryptoKey> {
  const ikm = await subtle.importKey('raw', parseRecoveryCode(code), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('budget/recovery-kek/v1') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

async function pinKek(pin: string, salt: Bytes, iter: number): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', te.encode(pin.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

async function wrapWith(kek: CryptoKey, dek: CryptoKey, aad: Bytes): Promise<{ iv: string; ct: string }> {
  const iv = randomBytes(12);
  const ct = await subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv, additionalData: aad });
  return { iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

async function unwrapWith(
  kek: CryptoKey,
  w: { iv: string; ct: string },
  aad: Bytes,
  extractable: boolean,
): Promise<CryptoKey> {
  return subtle.unwrapKey(
    'raw',
    fromBase64(w.ct),
    kek,
    { name: 'AES-GCM', iv: fromBase64(w.iv), additionalData: aad },
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

/** Wrap the DEK with a Recovery Kit code (HKDF-SHA256 → AES-GCM). */
export async function wrapWithRecovery(dek: CryptoKey, code: string): Promise<RecoveryWrap> {
  const salt = randomBytes(16);
  const kek = await recoveryKek(code, salt);
  return { v: 1, kdf: 'hkdf-sha256', salt: toBase64(salt), ...(await wrapWith(kek, dek, AAD_RECOVERY)) };
}

/** Throws WrongSecret('recovery') if the code is mistyped ('typo') or does not open it ('wrong'). */
export async function unwrapWithRecovery(
  wrapped: RecoveryWrap,
  code: string,
  opts: { extractable?: boolean } = {},
): Promise<CryptoKey> {
  if (!wrapped || wrapped.kdf !== 'hkdf-sha256') throw new WrongSecret('recovery', 'wrong', 'This key file is not one this app understands.');
  const kek = await recoveryKek(code, fromBase64(wrapped.salt));
  try {
    return await unwrapWith(kek, wrapped, AAD_RECOVERY, opts.extractable ?? true);
  } catch {
    throw new WrongSecret('recovery', 'wrong');
  }
}

function checkPin(pin: string): void {
  if (typeof pin !== 'string' || pin.length < 6) throw new Error('A PIN needs at least 6 digits.');
}

/** Wrap the DEK with the device PIN (PBKDF2-SHA256, 600,000 iterations, 16-byte salt).
 *  `iterations` is only for tests; the app should use the default. */
export async function wrapWithPin(dek: CryptoKey, pin: string, iterations = PIN_ITERATIONS): Promise<PinWrap> {
  checkPin(pin);
  const salt = randomBytes(16);
  const kek = await pinKek(pin, salt, iterations);
  return { v: 1, kdf: 'pbkdf2-sha256', iter: iterations, salt: toBase64(salt), ...(await wrapWith(kek, dek, AAD_PIN)) };
}

/** Throws WrongSecret('pin') on a wrong PIN. Counting attempts (5 → Recovery Kit) is the caller's job. */
export async function unwrapWithPin(
  wrapped: PinWrap,
  pin: string,
  opts: { extractable?: boolean } = {},
): Promise<CryptoKey> {
  if (!wrapped || wrapped.kdf !== 'pbkdf2-sha256' || !(wrapped.iter >= 1000 && wrapped.iter <= 10_000_000)) {
    throw new WrongSecret('pin', 'wrong', 'The saved PIN lock is damaged. Use your Recovery Kit.');
  }
  const kek = await pinKek(String(pin), fromBase64(wrapped.salt), wrapped.iter);
  try {
    return await unwrapWith(kek, wrapped, AAD_PIN, opts.extractable ?? true);
  } catch {
    throw new WrongSecret('pin');
  }
}

// ---------------------------------------------------------------- sync blobs
//
// Layout: 'BGT1' | version u8 (=1) | header length u16 BE | header JSON (UTF-8) | ciphertext
// AAD    = the header JSON bytes (so device, seq, prevHash, ... cannot be altered).
// Plain  = u32 BE content length | content | zero padding; total = next power of two ≥ 4 KiB.
// Content = gzip(bytes) when CompressionStream exists (header.z = 'gzip'), else bytes (z = 'none').

export interface BlobHeader {
  device: string;
  seq: number;
  prevHash: string;
  epoch: number;
  [k: string]: unknown;
}

export interface FullBlobHeader extends BlobHeader {
  iv: string;
  z: 'gzip' | 'none';
}

const MAGIC = [0x42, 0x47, 0x54, 0x31]; // 'BGT1'
const BLOB_VERSION = 1;
const MIN_PAD = 4096;
/** Refuse anything bigger than this (decompressed or encrypted). */
export const MAX_BLOB_BYTES = 64 * 1024 * 1024;

export function paddedSize(contentLength: number): number {
  let n = MIN_PAD;
  while (n < contentLength + 4) n *= 2;
  return n;
}

const canGzip = () => typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

async function pipe(bytes: Uint8Array, ts: CompressionStream | DecompressionStream, limit: number): Promise<Bytes> {
  const reader = new Blob([b(bytes)]).stream().pipeThrough(ts as unknown as ReadableWritablePair<Uint8Array, Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw new BlobError('too-large', 'Sync file is too large.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export async function encryptBlob(key: CryptoKey, header: BlobHeader, bytes: Uint8Array): Promise<Bytes> {
  const z: 'gzip' | 'none' = canGzip() ? 'gzip' : 'none';
  const content = z === 'gzip' ? await pipe(bytes, new CompressionStream('gzip'), MAX_BLOB_BYTES) : bytes;
  if (content.length > MAX_BLOB_BYTES) throw new BlobError('too-large', 'Sync file is too large.');
  const plain = new Uint8Array(paddedSize(content.length));
  new DataView(plain.buffer).setUint32(0, content.length);
  plain.set(content, 4);

  const iv = randomBytes(12);
  const full: FullBlobHeader = { ...header, iv: toBase64(iv), z };
  const hdr = te.encode(JSON.stringify(full));
  if (hdr.length > 0xffff) throw new BlobError('format', 'Sync file header is too large.');
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: hdr }, key, plain));

  const out = new Uint8Array(7 + hdr.length + ct.length);
  out.set(MAGIC, 0);
  out[4] = BLOB_VERSION;
  new DataView(out.buffer).setUint16(5, hdr.length);
  out.set(hdr, 7);
  out.set(ct, 7 + hdr.length);
  return out;
}

/** Parse the (authenticated but readable) header without decrypting. Throws BlobError('format'). */
export function readBlobHeader(blob: Uint8Array): FullBlobHeader {
  const bad = (why: string) => new BlobError('format', `Sync file is damaged (${why}).`);
  if (blob.length < 7 + 2 + 16) throw bad('too short');
  for (let i = 0; i < 4; i++) if (blob[i] !== MAGIC[i]) throw bad('not a sync file');
  if (blob[4] !== BLOB_VERSION) throw bad(`unknown version ${blob[4]}`);
  const len = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint16(5);
  if (7 + len + 16 > blob.length) throw bad('header length');
  let h: FullBlobHeader;
  try {
    h = JSON.parse(td.decode(blob.subarray(7, 7 + len)));
  } catch {
    throw bad('header');
  }
  if (!h || typeof h !== 'object' || typeof h.iv !== 'string' || (h.z !== 'gzip' && h.z !== 'none')) throw bad('header fields');
  return h;
}

export async function decryptBlob(key: CryptoKey, blob: Uint8Array): Promise<{ header: FullBlobHeader; bytes: Bytes }> {
  if (blob.length > MAX_BLOB_BYTES + 0x10000) throw new BlobError('too-large', 'Sync file is too large.');
  const header = readBlobHeader(blob);
  const len = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint16(5);
  const hdr = blob.slice(7, 7 + len);
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(
      await subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(header.iv), additionalData: hdr }, key, blob.slice(7 + len)),
    );
  } catch {
    throw new BlobError('auth', 'Sync file failed its lock check: it was changed, or made with a different key.');
  }
  if (plain.length < 4) throw new BlobError('format', 'Sync file is damaged (no content).');
  const n = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
  if (n > plain.length - 4) throw new BlobError('format', 'Sync file is damaged (length).');
  const content = plain.subarray(4, 4 + n);
  if (header.z === 'gzip') {
    if (!canGzip()) throw new BlobError('format', 'This browser cannot read compressed sync files.');
    try {
      return { header, bytes: await pipe(content, new DecompressionStream('gzip'), MAX_BLOB_BYTES) };
    } catch (e) {
      if (e instanceof BlobError) throw e;
      throw new BlobError('format', 'Sync file is damaged (compression).');
    }
  }
  return { header, bytes: content.slice() };
}
