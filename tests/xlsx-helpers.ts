// Tiny zip and .xlsx writers for tests. All data in tests is made up.

export interface ZipFile {
  name: string;
  data: Uint8Array | string;
  /** Compress with deflate (default) or store. */
  store?: boolean;
  /** Override what the headers claim (for hostile files). */
  claimSize?: number;
  flags?: number;
  /** `data` is already deflated (method 8 as is). */
  deflated?: boolean;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export async function deflateRaw(b: Uint8Array): Promise<Uint8Array> {
  const out = await new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
  return new Uint8Array(out);
}

const enc = new TextEncoder();

export async function zip(files: ZipFile[], opts: { zip64Count?: boolean } = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const body = f.store || f.deflated ? raw : await deflateRaw(raw);
    const name = enc.encode(f.name);
    const size = f.claimSize ?? raw.length;
    const method = f.store && !f.deflated ? 0 : 8;
    const crc = crc32(raw);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, f.flags ?? 0, true);
    lh.setUint16(8, method, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, body.length, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    parts.push(new Uint8Array(lh.buffer), name, body);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, f.flags ?? 0, true);
    ch.setUint16(10, method, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, body.length, true);
    ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  const count = opts.zip64Count ? 0xffff : files.length;
  end.setUint16(8, count, true);
  end.setUint16(10, count, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of all) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A cell: text, a number, or a date (written as a serial number with a date style). */
export type Cell = string | number | { date: string } | null;

export interface XlsxOptions {
  /** Write text as shared strings (default) or inline strings. */
  inline?: boolean;
  date1904?: boolean;
  /** Leave out styles.xml (date cells then come through as bare serial numbers). */
  noStyles?: boolean;
  store?: boolean;
  /** Extra files, or replacements, in the zip. */
  extra?: ZipFile[];
}

function serial(isoDate: string, date1904: boolean): number {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) - Date.UTC(1899, 11, 30);
  return ms / 86400000 - (date1904 ? 1462 : 0);
}

const colName = (i: number) => {
  let s = '';
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
};

export async function xlsx(rows: Cell[][], o: XlsxOptions = {}): Promise<Uint8Array> {
  const strings: string[] = [];
  const sIndex = new Map<string, number>();
  const sheetRows = rows
    .map((r, ri) => {
      const cells = r
        .map((c, ci) => {
          if (c === null || c === '') return '';
          const ref = `${colName(ci)}${ri + 1}`;
          if (typeof c === 'number') return `<c r="${ref}"><v>${c}</v></c>`;
          if (typeof c === 'object') return `<c r="${ref}" s="1"><v>${serial(c.date, !!o.date1904)}</v></c>`;
          if (o.inline) return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(c)}</t></is></c>`;
          if (!sIndex.has(c)) {
            sIndex.set(c, strings.length);
            strings.push(c);
          }
          return `<c r="${ref}" t="s"><v>${sIndex.get(c)}</v></c>`;
        })
        .join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join('');
  const ns = 'urn:test:main'; // real files use the OOXML namespace URL; the reader ignores namespaces
  const rel = 'urn:test:rel/';
  const files: ZipFile[] = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="urn:test:ct"></Types>` },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="urn:test:r"><Relationship Id="rId1" Type="${rel}officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0"?><workbook xmlns="${ns}" xmlns:r="urn:test:r">${o.date1904 ? '<workbookPr date1904="1"/>' : '<workbookPr/>'}<sheets><sheet name="Transactions" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="urn:test:r"><Relationship Id="rId1" Type="${rel}worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${rel}styles" Target="styles.xml"/></Relationships>`,
    },
    { name: 'xl/worksheets/sheet1.xml', data: `<?xml version="1.0"?><worksheet xmlns="${ns}"><sheetData>${sheetRows}</sheetData></worksheet>` },
    {
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0"?><sst xmlns="${ns}" count="${strings.length}">${strings.map((x) => `<si><t xml:space="preserve">${esc(x)}</t></si>`).join('')}</sst>`,
    },
  ];
  if (!o.noStyles)
    files.push({
      name: 'xl/styles.xml',
      data: `<?xml version="1.0"?><styleSheet xmlns="${ns}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    });
  for (const e of o.extra ?? []) {
    const i = files.findIndex((f) => f.name === e.name);
    if (i >= 0) files[i] = e;
    else files.push(e);
  }
  return zip(files.map((f) => ({ ...f, store: f.store ?? o.store })));
}

/** Synthetic Scotiabank-style chequing export (made-up payees and amounts). */
export const CHEQUING_HEADER = ['Filter', 'Date', 'Description', 'Sub-description', 'Type of Transaction', 'Amount', 'Balance'];
export const CARD_HEADER = ['Filter', 'Date', 'Description', 'Sub-description', 'Status', 'Type of Transaction', 'Amount', 'Associated card number'];
