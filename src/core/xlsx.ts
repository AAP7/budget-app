// Excel (.xlsx) reading on the device, with no libraries and no network.
//
// Phones often hand over an .xlsx even when the bank file was saved as CSV, so files are
// recognised by their first bytes, never by name. An .xlsx is a zip of XML files: this reads
// the zip's central directory, inflates the few entries it needs with the browser's own
// DecompressionStream, and turns the first worksheet into rows of text for the CSV pipeline.
//
// Hostile files are expected: total output, compression ratio, entry count, rows and columns
// are capped; encrypted and zip64 files are refused; the XML reader knows only the five
// standard entities and numeric references, and refuses any DOCTYPE or ENTITY declaration.

/** A file we can't read, with a plain message that is safe to show (never quotes the file). */
export class SheetFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetFileError';
  }
}

export const MSG = {
  damaged: "Couldn't read that file. Download it again from your bank and try again.",
  tooBig: 'That file is too big for a bank export.',
  encrypted: 'That file is password-protected. Save a copy without a password and try again.',
  zip64: "That file is too big or in a format this app can't read. Save it as CSV and try again.",
  xls: "That's an old Excel file (.xls). Save it as .xlsx or CSV and pick it again.",
  numbers: "That's a Numbers file. In Numbers, export it as CSV and pick it again.",
  noSheet: 'No sheet found in that file.',
} as const;

export const LIMITS = {
  /** Everything inflated from one file, in bytes. */
  totalBytes: 50 * 1024 * 1024,
  /** Highest uncompressed / compressed ratio allowed for an entry over `ratioFloor` bytes. */
  ratio: 200,
  ratioFloor: 1024 * 1024,
  entries: 1000,
  rows: 20000,
  cols: 64,
  sharedStrings: 200000,
  /** Longest text kept from one cell or shared string; bank cells are short. */
  cellChars: 1000,
  /** All cell text kept from one sheet, in characters. */
  keptChars: 20 * 1024 * 1024,
} as const;

export type FileKind = 'xlsx' | 'zip' | 'ole' | 'text';

/** What a file is, from its first bytes. 'ole' is an old .xls or a password-protected .xlsx. */
export function sniff(bytes: Uint8Array): FileKind {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'zip';
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'ole';
  return 'text';
}

// ------------------------------------------------------------------ zip

interface Entry {
  name: string;
  method: number;
  flags: number;
  compSize: number;
  size: number;
  offset: number;
}

const u16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u32 = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

/** Read the central directory. Throws SheetFileError for anything odd. */
export function zipEntries(b: Uint8Array): Map<string, Entry> {
  // End of central directory: 22 bytes plus a comment of up to 65535 bytes, at the very end.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new SheetFileError(MSG.damaged);
  const disk = u16(b, eocd + 4);
  const cdDisk = u16(b, eocd + 6);
  const count = u16(b, eocd + 10);
  const cdSize = u32(b, eocd + 12);
  const cdOffset = u32(b, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new SheetFileError(MSG.zip64);
  if (disk !== 0 || cdDisk !== 0) throw new SheetFileError(MSG.damaged);
  if (count > LIMITS.entries) throw new SheetFileError(MSG.tooBig);
  if (cdOffset + cdSize > eocd) throw new SheetFileError(MSG.damaged);

  const out = new Map<string, Entry>();
  let p = cdOffset;
  let declared = 0;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || u32(b, p) !== 0x02014b50) throw new SheetFileError(MSG.damaged);
    const flags = u16(b, p + 8);
    const method = u16(b, p + 10);
    const compSize = u32(b, p + 20);
    const size = u32(b, p + 24);
    const nameLen = u16(b, p + 28);
    const extraLen = u16(b, p + 30);
    const commentLen = u16(b, p + 32);
    const offset = u32(b, p + 42);
    if (p + 46 + nameLen > eocd) throw new SheetFileError(MSG.damaged);
    if (compSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw new SheetFileError(MSG.zip64);
    if (flags & 0x41) throw new SheetFileError(MSG.encrypted); // bit 0 encrypted, bit 6 strong encryption
    let name: string;
    try {
      name = utf8.decode(b.subarray(p + 46, p + 46 + nameLen));
    } catch {
      throw new SheetFileError(MSG.damaged);
    }
    // Path tricks: absolute paths, parent folders, backslashes, drive letters, control characters.
    if (!name || /^[/\\]|\\|(^|\/)\.\.(\/|$)|^[a-z]:/i.test(name) || /[\u0000-\u001f]/.test(name)) throw new SheetFileError(MSG.damaged);
    if (out.has(name)) throw new SheetFileError(MSG.damaged);
    if (offset >= cdOffset) throw new SheetFileError(MSG.damaged);
    declared += size;
    if (declared > LIMITS.totalBytes * 4) throw new SheetFileError(MSG.tooBig);
    out.set(name, { name, method, flags, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Inflate one entry, never producing more than its declared size or the shared budget. */
async function readEntry(b: Uint8Array, e: Entry, budget: { left: number }): Promise<Uint8Array> {
  if (e.size > budget.left) throw new SheetFileError(MSG.tooBig);
  if (e.size > LIMITS.ratioFloor && e.size / Math.max(1, e.compSize) > LIMITS.ratio) throw new SheetFileError(MSG.tooBig);
  const h = e.offset;
  if (h + 30 > b.length || u32(b, h) !== 0x04034b50) throw new SheetFileError(MSG.damaged);
  if (u16(b, h + 6) & 0x41) throw new SheetFileError(MSG.encrypted);
  const start = h + 30 + u16(b, h + 26) + u16(b, h + 28);
  const end = start + e.compSize;
  if (end > b.length) throw new SheetFileError(MSG.damaged);
  const data = b.subarray(start, end);
  let out: Uint8Array;
  if (e.method === 0) {
    if (e.compSize !== e.size) throw new SheetFileError(MSG.damaged);
    out = data;
  } else if (e.method === 8) {
    out = await inflateCapped(data, e.size);
  } else throw new SheetFileError(MSG.damaged);
  budget.left -= out.length;
  return out;
}

async function inflateCapped(data: Uint8Array, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // More than the entry said it holds: a lying header, most likely a zip bomb.
      if (total > max) {
        reader.cancel().catch(() => {});
        throw new SheetFileError(MSG.tooBig);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof SheetFileError) throw err;
    throw new SheetFileError(MSG.damaged);
  }
  if (total !== max) throw new SheetFileError(MSG.damaged);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

// ------------------------------------------------------------------ XML

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Text with the five standard entities and numeric references decoded. Nothing else expands. */
export function xmlText(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (m, n: string) => {
    if (n[0] === '#') {
      const cp = n[1] === 'x' || n[1] === 'X' ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
    }
    return XML_ENTITIES[n] ?? m;
  });
}

type Attrs = Record<string, string>;
interface XmlHandler {
  open(name: string, attrs: Attrs, selfClosing: boolean): void;
  close(name: string): void;
  text(t: string): void;
}

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const local = (n: string) => n.slice(n.indexOf(':') + 1);

/**
 * A small, strict XML walker for the parts of a workbook this needs. Namespace prefixes are
 * dropped. DOCTYPE / ENTITY declarations are refused outright (no entity expansion, no
 * external files). Tags must nest properly. Throws SheetFileError on anything malformed.
 */
export function walkXml(xml: string, h: XmlHandler): void {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SheetFileError(MSG.damaged);
  const stack: string[] = [];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i && stack.length) h.text(xml.slice(i, textEnd));
    if (lt < 0) break;
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2);
      if (e < 0) throw new SheetFileError(MSG.damaged);
      i = e + 2;
    } else if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) throw new SheetFileError(MSG.damaged);
      i = e + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) throw new SheetFileError(MSG.damaged);
      if (stack.length) h.text(xml.slice(lt + 9, e).replace(/&/g, '&amp;'));
      i = e + 3;
    } else {
      TAG.lastIndex = lt;
      const m = TAG.exec(xml);
      if (!m) throw new SheetFileError(MSG.damaged);
      const name = local(m[2]);
      if (m[1]) {
        if (m[3] || m[4] || stack.pop() !== name) throw new SheetFileError(MSG.damaged);
        h.close(name);
      } else {
        const attrs: Attrs = {};
        if (m[3]) for (const a of m[3].matchAll(ATTR)) attrs[local(a[1])] = xmlText(a[2] ?? a[3] ?? '');
        const self = !!m[4];
        if (!self) stack.push(name);
        h.open(name, attrs, self);
        if (self) h.close(name);
      }
      i = TAG.lastIndex;
    }
  }
  if (stack.length) throw new SheetFileError(MSG.damaged);
}

// ------------------------------------------------------------------ dates

/** Built-in number formats that are dates or times. */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** True if a custom format code shows a date or time (y, m, d, h or s outside quotes and [..]). */
export function isDateFormatCode(code: string): boolean {
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .split(';')[0];
  if (/^\s*(general|@)?\s*$/i.test(bare)) return false;
  return /[ymdhs]/i.test(bare) && !/[0#?]/.test(bare.replace(/\.0+|s0+/gi, ''));
}

/**
 * An Excel serial day number as an ISO date. 1900 system: day 1 = 1900-01-01, with Excel's
 * made-up 1900-02-29 (day 60) kept as Feb 28. 1904 system: day 0 = 1904-01-01. Time is dropped.
 */
export function serialToISO(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial)) return null;
  let d = Math.floor(serial + 1e-9);
  if (date1904) d += 1462;
  if (d < 1 || d > 2958465) return null;
  if (d === 60) d = 59;
  else if (d > 60) d -= 1;
  const ms = Date.UTC(1899, 11, 31) + d * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

// ------------------------------------------------------------------ workbook

export interface SheetResult {
  rows: string[][];
  date1904: boolean;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i + 1);
}

/** Resolve a relationship target against the folder of the part that points to it. */
function resolvePart(base: string, target: string): string | null {
  const parts = (target.startsWith('/') ? target.slice(1) : base + target).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') {
      if (!out.length) return null;
      out.pop();
    } else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

function readRels(xml: string | null): { id: string; type: string; target: string }[] {
  const out: { id: string; type: string; target: string }[] = [];
  if (!xml) return out;
  walkXml(xml, {
    open: (name, a) => {
      if (name === 'Relationship' && a.TargetMode !== 'External') out.push({ id: a.Id ?? '', type: a.Type ?? '', target: a.Target ?? '' });
    },
    close: () => {},
    text: () => {},
  });
  return out;
}

const COL_RE = /^([A-Z]{1,3})\d*$/;
function colIndex(ref: string | undefined): number | null {
  const m = ref ? COL_RE.exec(ref) : null;
  if (!m) return null;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** "-45.669999999999995" stays as is (parseAmount rounds); "1.5E-3" becomes plain digits. */
function plainNumber(v: string): string {
  if (!/e/i.test(v)) return v;
  const x = Number(v);
  return Number.isFinite(x) ? x.toFixed(10).replace(/\.?0+$/, '') : v;
}

/**
 * Read the first worksheet of an .xlsx as rows of trimmed text. Shared strings, inline
 * strings, booleans and numbers are read; numbers in a date format become ISO dates.
 * Blank rows are dropped. Throws SheetFileError with a plain message.
 */
export async function readXlsx(bytes: Uint8Array): Promise<SheetResult> {
  if (sniff(bytes) === 'ole') throw new SheetFileError(MSG.xls);
  if (sniff(bytes) !== 'zip') throw new SheetFileError(MSG.damaged);
  const entries = zipEntries(bytes);
  const budget = { left: LIMITS.totalBytes };
  const dec = new TextDecoder('utf-8');
  const text = async (name: string | null): Promise<string | null> => {
    const e = name ? entries.get(name) : undefined;
    if (!e) return null;
    let s = dec.decode(await readEntry(bytes, e, budget));
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return s;
  };

  if (![...entries.keys()].some((k) => k.startsWith('xl/') || k.endsWith('.xml'))) {
    if ([...entries.keys()].some((k) => k.startsWith('Index/') || k.endsWith('.iwa'))) throw new SheetFileError(MSG.numbers);
  }

  // Root relationships name the workbook part (xl/workbook.xml almost always).
  const root = readRels(await text('_rels/.rels'));
  const officeDoc = root.find((r) => /\/officeDocument$/.test(r.type));
  const wbPath = (officeDoc && resolvePart('', officeDoc.target)) || 'xl/workbook.xml';
  const wbXml = await text(wbPath);
  if (!wbXml) {
    if ([...entries.keys()].some((k) => k.startsWith('Index/') || k.endsWith('.iwa'))) throw new SheetFileError(MSG.numbers);
    throw new SheetFileError(MSG.noSheet);
  }

  let date1904 = false;
  const sheets: { rid: string; hidden: boolean }[] = [];
  walkXml(wbXml, {
    open: (name, a) => {
      if (name === 'workbookPr') date1904 = a.date1904 === '1' || a.date1904 === 'true';
      else if (name === 'sheet') sheets.push({ rid: a.id ?? '', hidden: !!a.state && a.state !== 'visible' });
    },
    close: () => {},
    text: () => {},
  });
  const base = dirOf(wbPath);
  const wbRels = readRels(await text(`${base}_rels/${wbPath.slice(base.length)}.rels`));
  const byType = (t: string) => {
    const r = wbRels.find((x) => x.type.endsWith(`/${t}`));
    return r ? resolvePart(base, r.target) : null;
  };
  const first = sheets.find((s) => !s.hidden) ?? sheets[0];
  const rel = first ? wbRels.find((r) => r.id === first.rid) : undefined;
  const sheetPath = (rel && resolvePart(base, rel.target)) || (entries.has(`${base}worksheets/sheet1.xml`) ? `${base}worksheets/sheet1.xml` : null);
  const sheetXml = await text(sheetPath);
  if (!sheetXml) throw new SheetFileError(MSG.noSheet);

  // Shared strings: <si> holds <t> or rich runs <r><t>; phonetic hints <rPh> are skipped.
  const shared: string[] = [];
  const ssXml = await text(byType('sharedStrings') ?? (entries.has(`${base}sharedStrings.xml`) ? `${base}sharedStrings.xml` : null));
  if (ssXml) {
    let cur: string[] | null = null;
    let inT = false;
    let skip = 0;
    walkXml(ssXml, {
      open: (name, _a, self) => {
        if (name === 'si') cur = [];
        else if (name === 'rPh' && !self) skip++;
        else if (name === 't' && !self) inT = true;
      },
      close: (name) => {
        if (name === 'si' && cur) {
          if (shared.length >= LIMITS.sharedStrings) throw new SheetFileError(MSG.tooBig);
          shared.push(cur.join('').slice(0, LIMITS.cellChars));
          cur = null;
        } else if (name === 'rPh') skip = Math.max(0, skip - 1);
        else if (name === 't') inT = false;
      },
      text: (t) => {
        if (cur && inT && !skip) cur.push(xmlText(t));
      },
    });
  }

  // Styles: which cell formats are dates.
  const dateStyle: boolean[] = [];
  const stXml = await text(byType('styles') ?? (entries.has(`${base}styles.xml`) ? `${base}styles.xml` : null));
  if (stXml) {
    const custom = new Map<number, string>();
    let inXfs = false;
    walkXml(stXml, {
      open: (name, a) => {
        if (name === 'numFmt') custom.set(Number(a.numFmtId), a.formatCode ?? '');
        else if (name === 'cellXfs') inXfs = true;
        else if (name === 'xf' && inXfs) {
          const id = Number(a.numFmtId ?? 0);
          const code = custom.get(id);
          dateStyle.push(code !== undefined ? isDateFormatCode(code) : DATE_FORMAT_IDS.has(id));
        }
      },
      close: (name) => {
        if (name === 'cellXfs') inXfs = false;
      },
      text: () => {},
    });
  }

  // The sheet itself.
  const rows: string[][] = [];
  let kept = 0;
  let row: string[] | null = null;
  let col = 0;
  let cell: { col: number; t: string; s: number } | null = null;
  let buf: string[] = [];
  let inV = false;
  let inIs = 0;
  let inT = false;
  let skip = 0;
  const finishRow = () => {
    if (!row) return;
    while (row.length && !row[row.length - 1]) row.pop();
    if (row.some((c) => c !== '')) {
      if (rows.length >= LIMITS.rows) throw new SheetFileError(MSG.tooBig);
      rows.push(row);
    }
    row = null;
  };
  let sawSheet = false;
  walkXml(sheetXml, {
    open: (name, a, self) => {
      if (name === 'worksheet' || name === 'sheetData') sawSheet = true;
      if (name === 'row') {
        finishRow();
        row = [];
        col = 0;
      } else if (name === 'c' && row) {
        const at = colIndex(a.r);
        cell = { col: at ?? col, t: a.t ?? 'n', s: Number(a.s ?? 0) };
        buf = [];
      } else if (cell && name === 'v' && !self) inV = true;
      else if (cell && name === 'is' && !self) inIs++;
      else if (cell && inIs && name === 'rPh' && !self) skip++;
      else if (cell && inIs && name === 't' && !self) inT = true;
    },
    close: (name) => {
      if (name === 'v') inV = false;
      else if (name === 'is') inIs = Math.max(0, inIs - 1);
      else if (name === 'rPh') skip = Math.max(0, skip - 1);
      else if (name === 't') inT = false;
      else if (name === 'c' && cell && row) {
        const raw = buf.join('');
        let v = '';
        if (cell.t === 's') v = shared[Number(raw)] ?? '';
        else if (cell.t === 'inlineStr' || cell.t === 'str') v = raw;
        else if (cell.t === 'b') v = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : '';
        else if (cell.t === 'd') v = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw;
        else if (cell.t === 'e') v = '';
        else if (raw.trim()) {
          const num = Number(raw);
          v = dateStyle[cell.s] && Number.isFinite(num) ? (serialToISO(num, date1904) ?? plainNumber(raw.trim())) : plainNumber(raw.trim());
        }
        if (cell.col < LIMITS.cols) {
          while (row.length < cell.col) row.push('');
          const t = (v.length > LIMITS.cellChars ? v.slice(0, LIMITS.cellChars) : v).replace(/\s+/g, ' ').trim();
          kept += t.length;
          if (kept > LIMITS.keptChars) throw new SheetFileError(MSG.tooBig);
          row[cell.col] = t;
        }
        col = cell.col + 1;
        cell = null;
      } else if (name === 'row') finishRow();
    },
    text: (t) => {
      if (!cell) return;
      if (inV || (inIs && inT && !skip)) buf.push(xmlText(t));
    },
  });
  finishRow();
  if (!sawSheet) throw new SheetFileError(MSG.damaged);
  return { rows, date1904 };
}
