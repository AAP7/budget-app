// Bank file import: CSV (with column mapping) and OFX/QFX, then dedupe against what's stored.
import { diffDays, isISODate, iso } from './dates';
import { fitImportKey, randomId, rowImportKey } from './ids';
import { guessCategory, normalizePayee } from './rules';
import type { Cents, CsvColumnMapping, ID, ISODate, State, Txn } from './types';
import type { Store } from './store';

// ------------------------------------------------------------------ CSV

/**
 * RFC 4180-ish CSV: quoted fields, "" escapes, commas/newlines inside quotes, CRLF/CR/LF,
 * a leading BOM, and blank lines skipped. The delimiter is detected from the first line
 * (comma, semicolon or tab). Cells are trimmed.
 */
export function parseCSV(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.slice(0, text.search(/\r|\n|$/));
  const delim = [',', ';', '\t'].map((d) => [d, countOutsideQuotes(firstLine, d)] as const).sort((a, b) => b[1] - a[1])[0];
  const D = delim[1] > 0 ? delim[0] : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let wasQuoted = false;
  const endCell = () => {
    row.push(wasQuoted ? cell : cell.trim());
    cell = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true;
      wasQuoted = true;
      cell = '';
    } else if (ch === D) endCell();
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else if (!(wasQuoted && !quoted)) cell += ch; // ignore junk after a closing quote
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

function countOutsideQuotes(line: string, d: string): number {
  let n = 0;
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === d && !q) n++;
  }
  return n;
}

/** Column indices for a CSV. -1 / undefined = not present. Either `amount` or `debit`+`credit`. */
export type CsvMapping = CsvColumnMapping;

const HEADER_HINTS: Record<'date' | 'payee' | 'amount' | 'debit' | 'credit' | 'account' | 'memo', RegExp> = {
  date: /^(transaction |trans\.? |posted |posting )?date|^date/i,
  payee: /payee|description|merchant|name|details|narrative|^transaction$/i,
  amount: /^(cad |transaction )?amount|^amount|^value$|^cad\$?$/i,
  debit: /debit|withdraw|money out|paid out|^out$/i,
  credit: /credit|deposit|money in|paid in|^in$/i,
  account: /account|card/i,
  memo: /memo|note|reference|^description 2$/i,
};

/** Guess which column is which from header names (and whether row 0 is a header at all). */
export function guessMapping(headers: string[]): CsvMapping {
  const find = (key: keyof typeof HEADER_HINTS, taken: Set<number>) => {
    const i = headers.findIndex((h, idx) => !taken.has(idx) && HEADER_HINTS[key].test(h.trim()));
    if (i >= 0) taken.add(i);
    return i;
  };
  const taken = new Set<number>();
  const date = find('date', taken);
  const debit = find('debit', taken);
  const credit = find('credit', taken);
  const amount = find('amount', taken);
  const payee = find('payee', taken);
  const memo = find('memo', taken);
  const account = find('account', taken);
  const hasHeader = date >= 0 || payee >= 0 || amount >= 0 || debit >= 0;
  if (!hasHeader) {
    // Headerless file (e.g. some bank exports): guess from the values of this first row.
    const dateIdx = headers.findIndex((h) => parseDateValue(h, 'mdy') !== null);
    const amtIdx = headers.findIndex((h, i) => i !== dateIdx && parseAmount(h) !== null && /\d/.test(h) && !/[a-z]/i.test(h));
    const payeeIdx = headers.findIndex((h, i) => i !== dateIdx && i !== amtIdx && /[a-z]/i.test(h));
    return { date: dateIdx, payee: payeeIdx, amount: amtIdx, hasHeader: false };
  }
  const m: CsvMapping = { date, payee, hasHeader };
  if (debit >= 0 && credit >= 0 && amount < 0) {
    m.debit = debit;
    m.credit = credit;
  } else {
    m.amount = amount >= 0 ? amount : debit >= 0 ? debit : credit;
  }
  if (account >= 0) m.account = account;
  if (memo >= 0) m.memo = memo;
  return m;
}

/** Key for remembering a mapping per bank file layout (header names). */
export function headerSignature(headers: string[]): string {
  return headers.map((h) => h.trim().toLowerCase()).join('|');
}

/**
 * Key for remembering a mapping per bank file layout. Files with a header row are keyed by
 * their column names; headerless files (first row holds a date or an amount) by the shape of
 * that row (column count and which columns hold dates, amounts or text), since it is data
 * that changes from file to file.
 */
export function csvSignature(table: string[][]): string {
  const first = table[0] ?? [];
  const kind = (c: string) =>
    !c.trim() ? '_' : parseDateValue(c, 'mdy') || parseDateValue(c, 'dmy') ? 'd' : parseAmount(c) !== null && !/[a-z]/i.test(c) ? 'n' : 't';
  const kinds = first.map(kind);
  // A row with a date or an amount in it is data, not column names.
  if (!kinds.some((k) => k === 'd' || k === 'n')) return headerSignature(first);
  return `headerless:${first.length}:${kinds.join('')}`;
}

/** True if every column the mapping uses exists in a table `width` columns wide. */
export function mappingFits(m: unknown, width: number): m is CsvMapping {
  if (!m || typeof m !== 'object') return false;
  const x = m as Record<string, unknown>;
  const col = (v: unknown, required: boolean) =>
    v === undefined || v === null ? !required : Number.isInteger(v) && (v as number) >= -1 && (v as number) < width && (!required || (v as number) >= 0);
  if (typeof x.hasHeader !== 'boolean' || !col(x.date, true) || !col(x.payee, false)) return false;
  if (!col(x.account, false) || !col(x.memo, false)) return false;
  if (x.dateFormat !== undefined && !['ymd', 'mdy', 'dmy'].includes(x.dateFormat as string)) return false;
  if (x.negate !== undefined && typeof x.negate !== 'boolean') return false;
  const single = col(x.amount, true);
  const split = col(x.debit, true) && col(x.credit, true);
  return single || split;
}

/** The mapping the person confirmed for this file layout before, if it still fits the file. */
export function savedMapping(s: State, table: string[][]): CsvMapping | null {
  const m = s.settings.csvMappings?.[csvSignature(table)];
  const width = Math.max(0, ...table.slice(0, 50).map((r) => r.length));
  return mappingFits(m, width) ? { ...m } : null;
}

/** Saved mapping if there is one, else a guess from the first row. `saved` says which. */
export function mappingFor(s: State, table: string[][]): { mapping: CsvMapping; saved: boolean } {
  const saved = savedMapping(s, table);
  return saved ? { mapping: saved, saved: true } : { mapping: guessMapping(table[0] ?? []), saved: false };
}

/** Only the known fields, so nothing odd from the UI ends up in synced settings. */
function cleanMapping(m: CsvMapping): CsvMapping {
  const out: CsvMapping = { date: m.date, payee: m.payee, hasHeader: !!m.hasHeader };
  for (const k of ['amount', 'debit', 'credit', 'account', 'memo'] as const) {
    if (typeof m[k] === 'number' && m[k]! >= 0) out[k] = m[k];
  }
  if (out.amount !== undefined) {
    delete out.debit;
    delete out.credit;
  }
  if (m.dateFormat) out.dateFormat = m.dateFormat;
  if (m.negate) out.negate = true;
  return out;
}

/**
 * Remember the mapping the person confirmed for this file layout (synced via settings).
 * Does nothing if it's unchanged. Keeps at most 30 layouts.
 */
export async function rememberMapping(store: Store, table: string[][], mapping: CsvMapping): Promise<void> {
  const width = Math.max(0, ...table.slice(0, 50).map((r) => r.length));
  const clean = cleanMapping(mapping);
  if (!mappingFits(clean, width)) return;
  const sig = csvSignature(table);
  const all = { ...(store.state().settings.csvMappings ?? {}) };
  if (JSON.stringify(all[sig]) === JSON.stringify(clean)) return;
  delete all[sig];
  all[sig] = clean; // most recent last
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete all[k];
  await store.setSettings({ csvMappings: all });
}

// ------------------------------------------------------------------ values

export type DateFormat = 'ymd' | 'mdy' | 'dmy';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Parse one date: 2026-12-17, 2026/12/17, 20261217, 12/17/2026 (mdy), 17/12/2026 (dmy),
 * 12/17/26, 'Dec 17, 2026', '17 Dec 2026', 'December 17 2026'. Returns null if not a date.
 */
export function parseDateValue(raw: string, fmt: DateFormat = 'mdy'): ISODate | null {
  const v = raw.trim().replace(/\s+/g, ' ');
  let m: RegExpExecArray | null;
  const ok = (y: number, mo: number, d: number) => {
    if (y < 100) y += 2000;
    const out = iso(y, mo, d);
    return isISODate(out) ? out : null;
  };
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(v))) return ok(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(v))) return ok(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(v))) {
    const [a, b, y] = [+m[1], +m[2], +m[3]];
    return fmt === 'dmy' ? ok(y, b, a) : fmt === 'mdy' ? ok(y, a, b) : null;
  }
  if ((m = /^([a-z]{3,9})\.? (\d{1,2}),? (\d{4})$/i.exec(v))) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    return mo >= 0 ? ok(+m[3], mo + 1, +m[2]) : null;
  }
  if ((m = /^(\d{1,2})[ -]([a-z]{3,9})\.?[ ,-]+(\d{2}|\d{4})$/i.exec(v))) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    return mo >= 0 ? ok(+m[3], mo + 1, +m[1]) : null;
  }
  return null;
}

/**
 * Decide mdy vs dmy from a column of values: a first number > 12 means dmy, a second number
 * > 12 means mdy. ISO-style values give 'ymd'. Ambiguous columns default to 'mdy'.
 */
export function detectDateFormat(values: string[]): DateFormat {
  let firstBig = false;
  let secondBig = false;
  let ymd = 0;
  for (const v of values) {
    const t = v.trim();
    if (/^\d{4}[-/.]?\d{2}/.test(t)) {
      ymd++;
      continue;
    }
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}$/.exec(t);
    if (!m) continue;
    if (+m[1] > 12) firstBig = true;
    if (+m[2] > 12) secondBig = true;
  }
  if (firstBig && !secondBig) return 'dmy';
  if (ymd && !firstBig && !secondBig) return 'ymd';
  return 'mdy';
}

/**
 * Parse money text to integer cents without floating point: "$1,234.56", "-12.30", "(12.30)",
 * "12.30-", "12.30 CR", "1 234,56" (comma decimals), "+5". Returns null for blanks/garbage.
 */
export function parseAmount(raw: string): Cents | null {
  let v = raw.trim().replace(/\u2212/g, '-');
  if (!v) return null;
  let neg = false;
  if (/^\(.*\)$/.test(v)) {
    neg = true;
    v = v.slice(1, -1);
  }
  if (/\s*(dr|db)$/i.test(v)) {
    neg = true;
    v = v.replace(/\s*(dr|db)$/i, '');
  }
  v = v.replace(/\s*cr$/i, '');
  if (v.endsWith('-')) {
    neg = !neg;
    v = v.slice(0, -1);
  }
  v = v.replace(/[$€£\s]|CAD|USD/gi, '').replace(/\u00a0/g, '');
  if (v.startsWith('-')) {
    neg = !neg;
    v = v.slice(1);
  } else if (v.startsWith('+')) v = v.slice(1);
  v = v.replace(/^\$/, '');
  // Comma as decimal separator: "1234,56" or "1.234,56"
  if (/^\d{1,3}(\.\d{3})*,\d{1,2}$/.test(v) || /^\d+,\d{1,2}$/.test(v)) v = v.replace(/\./g, '').replace(',', '.');
  else v = v.replace(/,/g, '');
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v);
  if (!m || (m[1] === '' && !m[2])) return null;
  const cents = +(m[1] || '0') * 100 + +((m[2] ?? '') + '00').slice(0, 2);
  // Round half up on a third decimal digit.
  const third = (m[2] ?? '')[2];
  const total = cents + (third && +third >= 5 ? 1 : 0);
  return neg ? -total : total;
}

// ------------------------------------------------------------------ rows

/** One bank line before it becomes a Txn. */
export interface ImportRow {
  date: ISODate;
  /** Negative = money out. */
  amount: Cents;
  payee: string;
  memo?: string;
  /** OFX FITID (bank's own id) when present. */
  fitId?: string;
  /** CSV account column value, if mapped. */
  account?: string;
}

export interface CsvRowsResult {
  rows: ImportRow[];
  /** 1-based line numbers (in the table) that could not be read, with a reason. */
  errors: { line: number; reason: string }[];
  dateFormat: DateFormat;
}

/** Apply a mapping to a parsed CSV table. */
export function csvToRows(table: string[][], mapping: CsvMapping): CsvRowsResult {
  const body = mapping.hasHeader ? table.slice(1) : table;
  const offset = mapping.hasHeader ? 2 : 1;
  const fmt = mapping.dateFormat ?? detectDateFormat(body.map((r) => r[mapping.date] ?? ''));
  const rows: ImportRow[] = [];
  const errors: CsvRowsResult['errors'] = [];
  const cell = (r: string[], i?: number) => (i !== undefined && i >= 0 ? (r[i] ?? '').trim() : '');
  body.forEach((r, idx) => {
    const line = idx + offset;
    const date = parseDateValue(cell(r, mapping.date), fmt);
    if (!date) return errors.push({ line, reason: `Can't read the date "${cell(r, mapping.date)}"` });
    let amount: Cents | null;
    if (mapping.amount !== undefined && mapping.amount >= 0) {
      amount = parseAmount(cell(r, mapping.amount));
    } else {
      const debit = parseAmount(cell(r, mapping.debit));
      const credit = parseAmount(cell(r, mapping.credit));
      amount = debit === null && credit === null ? null : Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
    }
    if (amount === null) return errors.push({ line, reason: 'No amount' });
    if (mapping.negate) amount = -amount;
    const memo = cell(r, mapping.memo);
    const payee = cell(r, mapping.payee) || memo || 'Unknown';
    const row: ImportRow = { date, amount, payee };
    if (memo && memo !== payee) row.memo = memo;
    const account = cell(r, mapping.account);
    if (account) row.account = account;
    rows.push(row);
  });
  return { rows, errors, dateFormat: fmt };
}

// ------------------------------------------------------------------ OFX / QFX

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

/**
 * Parse STMTTRN entries from OFX 1.x (SGML, unclosed leaf tags) or OFX 2.x (XML).
 * DTPOSTED → date (first 8 digits), TRNAMT → cents, NAME (or MEMO) → payee, FITID kept.
 */
export function parseOFX(text: string): ImportRow[] {
  const out: ImportRow[] = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/<\/STMTTRN>/i)[0];
    const tag = (name: string) => {
      const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
      return m ? decode(m[1].trim()) : '';
    };
    const dt = /^(\d{4})(\d{2})(\d{2})/.exec(tag('DTPOSTED'));
    const date = dt ? `${dt[1]}-${dt[2]}-${dt[3]}` : null;
    const amount = parseAmount(tag('TRNAMT'));
    if (!date || !isISODate(date) || amount === null) continue;
    const name = tag('NAME');
    const memo = tag('MEMO');
    const row: ImportRow = { date, amount, payee: name || memo || 'Unknown' };
    if (memo && memo !== row.payee) row.memo = memo;
    const fit = tag('FITID');
    if (fit) row.fitId = fit;
    out.push(row);
  }
  return out;
}

// ------------------------------------------------------------------ to txns and dedupe

/**
 * Payee text that goes into import keys. FROZEN: changing it would change every key, and
 * re-importing an old file would then duplicate everything. (rules.ts `normalizePayee` is
 * free to improve; it is used for matching only.)
 */
export function keyPayee(payee: string): string {
  const words = payee
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[0-9#*]/g, ' ')
    .replace(/[^a-z\s&'-]/g, ' ')
    .replace(/['-]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && KEY_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}
const KEY_SUFFIXES = new Set(['inc', 'ltd', 'ca', 'com', 'co', 'corp', 'llc']);

/**
 * Turn rows into unreviewed Txns with deterministic import keys:
 * OFX rows with a FITID → sha256(account|FITID); others → sha256(account|date|amount|payee|k),
 * where k counts identical (date, amount, payee) rows earlier in the same file — so two real
 * $5 coffees on the same day both import, and re-importing the file skips both.
 * categoryId is null here; planImport fills in guesses.
 */
export async function toTxns(rows: ImportRow[], accountId: ID): Promise<Txn[]> {
  const seen = new Map<string, number>();
  return Promise.all(
    rows.map(async (r) => {
      const norm = keyPayee(r.payee);
      let importKey: string;
      if (r.fitId) importKey = await fitImportKey(accountId, r.fitId);
      else {
        const sig = `${r.date}|${r.amount}|${norm}`;
        const k = seen.get(sig) ?? 0;
        seen.set(sig, k + 1);
        importKey = await rowImportKey(accountId, r.date, r.amount, norm, k);
      }
      const t: Txn = {
        id: randomId(),
        date: r.date,
        amount: r.amount,
        payee: r.payee,
        accountId,
        categoryId: null,
        reviewed: false,
        importKey,
      };
      if (r.memo) t.note = r.memo;
      return t;
    }),
  );
}

export interface ImportMatch {
  /** The bank's row. */
  incoming: Txn;
  /** The manual entry it matches. */
  existing: Txn;
  /** existing + importKey (manual category, note and review status kept). */
  merged: Txn;
}

export interface ImportPlan {
  /** New txns to add, with a guessed category. */
  fresh: Txn[];
  /** Already imported before (same importKey, including ones you deleted since) or repeated in this file. */
  duplicates: Txn[];
  /** Matched to manual entries; save `merged`. */
  matched: ImportMatch[];
}

function similarPayee(a: string, b: string): boolean {
  const x = normalizePayee(a);
  const y = normalizePayee(b);
  if (!x || !y) return true; // a manual entry without a payee still matches on amount + date
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const xs = new Set(x.split(' ').filter((w) => w.length >= 3));
  return y.split(' ').some((w) => w.length >= 3 && xs.has(w));
}

/**
 * Sort incoming txns into fresh / duplicates / matched.
 * A manual entry (no importKey, same account, same amount, date within ±4 days, similar payee)
 * absorbs the bank row: keep the manual category, add the importKey. Each manual entry matches
 * at most once, closest date first.
 */
export function planImport(s: State, txns: Txn[]): ImportPlan {
  // Keys of txns the person deleted count as known: re-importing never brings them back.
  const known = new Set<string>(Object.keys(s.deletedImportKeys ?? {}));
  const manual: Txn[] = [];
  for (const t of Object.values(s.txns)) {
    if (t.deleted) continue;
    if (t.importKey) known.add(t.importKey);
    else manual.push(t);
  }
  const used = new Set<ID>();
  const plan: ImportPlan = { fresh: [], duplicates: [], matched: [] };
  for (const t of txns) {
    if (t.importKey && known.has(t.importKey)) {
      plan.duplicates.push(t);
      continue;
    }
    if (t.importKey) known.add(t.importKey);
    const candidate = manual
      .filter(
        (m) =>
          !used.has(m.id) &&
          m.accountId === t.accountId &&
          m.amount === t.amount &&
          Math.abs(diffDays(m.date, t.date)) <= 4 &&
          similarPayee(m.payee, t.payee),
      )
      .sort((a, b) => Math.abs(diffDays(a.date, t.date)) - Math.abs(diffDays(b.date, t.date)) || a.id.localeCompare(b.id))[0];
    if (candidate) {
      used.add(candidate.id);
      plan.matched.push({ incoming: t, existing: candidate, merged: { ...candidate, importKey: t.importKey } });
      continue;
    }
    const guess = t.categoryId ? null : guessCategory(s, t.payee);
    plan.fresh.push(guess ? { ...t, categoryId: guess.categoryId } : t);
  }
  return plan;
}

/** Save an ImportPlan in one batch. Returns how many txns were added and merged. */
export async function commitImport(store: Store, plan: ImportPlan): Promise<{ added: number; merged: number }> {
  await store.batch(async () => {
    for (const t of plan.fresh) await store.put('txns', { ...t });
    for (const m of plan.matched) await store.patch('txns', m.existing.id, { importKey: m.merged.importKey });
  });
  return { added: plan.fresh.length, merged: plan.matched.length };
}

