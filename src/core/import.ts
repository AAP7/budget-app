// Bank file import: CSV (with column mapping) and OFX/QFX, then dedupe against what's stored.
import { diffDays, isISODate, iso } from './dates';
import { randomId, rowImportKey } from './ids';
import { guessCategory, normalizePayee } from './rules';
import { describeRemoved, guardText, guardTyped, scrubDescription, scrubDetailed, type RemovedCounts } from './privacy';
import type { Cents, CsvColumnMapping, ID, ISODate, State, Txn } from './types';
import type { Store } from './store';
import { MSG, SheetFileError, readXlsx, serialToISO, sniff } from './xlsx';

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

/**
 * Column indices for a CSV. -1 / undefined = not present. Either `amount` or `debit`+`credit`.
 * `memo` is extra description text (e.g. Scotiabank "Sub-description") that is merged into the
 * description before it is cleaned. `status` lets pending rows be skipped; `direction` is a
 * "Debit"/"Credit" column that sets the sign. Only column numbers are ever saved, never text.
 * Columns not listed here (card numbers, balances, account numbers…) are never read.
 */
export type CsvMapping = CsvColumnMapping & { status?: number; direction?: number };

type HintKey = 'date' | 'payee' | 'amount' | 'debit' | 'credit' | 'memo' | 'status' | 'direction';
const HEADER_HINTS: Record<HintKey, RegExp> = {
  date: /^(transaction |trans\.? |posted |posting |value |booking |effective )?date|^date|^posted$/i,
  payee: /payee|^description$|^transaction description$|merchant|^name$|^details$|^transaction details$|^particulars$|narrative|^transaction$|^description\b/i,
  amount: /^(cad |transaction )?amount|^amount|^value$|^cad\$?$|^net( cash)? amount$/i,
  debit: /^debits?$|debit amount|withdraw|money out|paid out|^out$/i,
  credit: /^credits?$|credit amount|deposit|money in|paid in|^in$/i,
  memo: /sub-?\s?description|^description 2$|^memo$|^details 2$|^extended description$|^activity sub-?\s?type$/i,
  status: /^(transaction )?status$|^state$/i,
  direction: /type of transaction|^transaction type$|^type$|^dr\/cr$|^cr\/dr$|^debit\/credit$|^credit\/debit$/i,
};

/** Guess which column is which from header names (and whether row 0 is a header at all). */
export function guessMapping(headers: string[]): CsvMapping {
  const names = headers.map(normHeader);
  const find = (key: HintKey, taken: Set<number>) => {
    const i = names.findIndex((h, idx) => !taken.has(idx) && HEADER_HINTS[key].test(h));
    if (i >= 0) taken.add(i);
    return i;
  };
  const taken = new Set<number>();
  const date = find('date', taken);
  const direction = find('direction', taken);
  const status = find('status', taken);
  const memo = find('memo', taken);
  const debit = find('debit', taken);
  const credit = find('credit', taken);
  const amount = find('amount', taken);
  // A plain "Description" or "Payee" column beats a "Transaction" code column (Wealthsimple statements).
  const best = names.findIndex((h, idx) => !taken.has(idx) && /^(transaction )?description$|^payee$/.test(h));
  if (best >= 0) taken.add(best);
  const payee = best >= 0 ? best : find('payee', taken);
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
  if (memo >= 0 && memo !== payee) m.memo = memo;
  if (status >= 0) m.status = status;
  if (direction >= 0 && m.amount !== undefined) m.direction = direction;
  return m;
}

/** A header cell made comparable: lowercase, one space, no BOM, underscores and NBSPs as spaces. */
export function normHeader(h: string): string {
  return String(h ?? '')
    .replace(/^\ufeff/, '')
    .replace(/[_\s\u00a0]+/g, ' ')
    .replace(/\s*([/-])\s*/g, '$1')
    .trim()
    .toLowerCase();
}

/** How strongly a row looks like column names: distinct kinds of column it names (0 to 3). */
function headerScore(row: string[]): number {
  const names = row.map(normHeader);
  const any = (k: HintKey) => names.some((h) => HEADER_HINTS[k].test(h));
  return (any('date') ? 1 : 0) + (any('payee') ? 1 : 0) + (any('amount') || any('debit') || any('credit') ? 1 : 0);
}

/**
 * Index of the header row: some exports put a title, an account line or blank cells above the
 * column names. Looks at the first 15 rows for one naming a date, a description and an amount;
 * falls back to row 0 (which may itself be data, for headerless files).
 */
export function findHeaderRow(table: string[][]): number {
  const n = Math.min(table.length, 15);
  for (let i = 0; i < n; i++) if (headerScore(table[i]) === 3) return i;
  return 0;
}

/**
 * What kind of account a file is from, from its column names. A card number or a status column
 * without a balance means a credit card (Scotiabank card exports); a balance means a bank account.
 */
export function layoutKind(headers: string[]): 'card' | 'bank' | null {
  const names = headers.map(normHeader);
  const has = (re: RegExp) => names.some((h) => re.test(h));
  const balance = has(/^(running )?balance$|^bal$/);
  if (has(/card ?(number|no|#)|^associated card/)) return 'card';
  if (balance) return 'bank';
  if (has(HEADER_HINTS.status)) return 'card';
  return null;
}

/**
 * True when a mapping clearly fits the file, so no column matching needs to be shown: the file
 * has column names, date, description and amount are all found, and nearly every row reads.
 */
export function mappingLooksRight(table: string[][], m: CsvMapping, r: CsvRowsResult): boolean {
  if (!m.hasHeader || m.date < 0 || m.payee < 0) return false;
  if (!((m.amount ?? -1) >= 0 || ((m.debit ?? -1) >= 0 && (m.credit ?? -1) >= 0))) return false;
  const body = Math.max(0, table.length - 1);
  if (!r.rows.length) return false;
  return r.errors.length <= Math.floor(body * 0.05);
}

/**
 * Excel date cells that came through as serial day numbers (no date style in the file) in the
 * date column become ISO dates. Only whole numbers in a plausible range (1954 to 2119) change.
 */
export function fixSerialDates(table: string[][], dateCol: number, date1904: boolean, hasHeader = true): string[][] {
  if (dateCol < 0) return table;
  return table.map((r, i) => {
    const v = (r[dateCol] ?? '').trim();
    if ((i === 0 && hasHeader) || !/^\d{5}(\.\d+)?$/.test(v) || +v < 20000 || +v > 80000) return r;
    const d = serialToISO(+v, date1904);
    if (!d) return r;
    const copy = r.slice();
    copy[dateCol] = d;
    return copy;
  });
}

/**
 * Words a bank column name is made of. A header row is only used in a saved layout key when
 * every word is one of these, so a title row or a data row holding a name or a number can never
 * end up in synced settings.
 */
const HEADER_WORDS = new Set(
  (
    'filter date dates posted posting post transaction transactions trans txn description descriptions sub subdescription desc details detail ' +
    'payee merchant name narrative memo note notes amount amounts value debit debits credit credits withdrawal withdrawals deposit deposits ' +
    'balance bal running status state type of card number no account acct reference ref category categories cad usd currency money in out ' +
    'paid associated cheque check id time original foreign exchange rate fx effective value extended code dr cr and the bank'
  ).split(' '),
);

/** One header made safe for a layout key: known column words only, else "?". */
function safeHeader(h: string): string {
  const words = h
    .trim()
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (!words.length && !h.trim()) return '';
  return words.length && words.every((w) => HEADER_WORDS.has(w)) && !/\d|@/.test(h) ? words.join(' ') : '?';
}

/** Key for remembering a mapping per bank file layout (header names). */
export function headerSignature(headers: string[]): string {
  return headers.map(safeHeader).join('|');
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
  if (!col(x.account, false) || !col(x.memo, false) || !col(x.status, false) || !col(x.direction, false)) return false;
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
  return mappingFits(m, width) ? cleanMapping(m) : null;
}

/** Saved mapping if there is one, else a guess from the first row. `saved` says which. */
export function mappingFor(s: State, table: string[][]): { mapping: CsvMapping; saved: boolean } {
  const saved = savedMapping(s, table);
  return saved ? { mapping: saved, saved: true } : { mapping: guessMapping(table[0] ?? []), saved: false };
}

/**
 * Only the known fields (column numbers and two flags), so nothing odd from the UI, and never
 * any text from the file, ends up in synced settings. The old `account` column is dropped.
 */
export function cleanMapping(m: CsvMapping): CsvMapping {
  const out: CsvMapping = { date: m.date, payee: m.payee, hasHeader: !!m.hasHeader };
  for (const k of ['amount', 'debit', 'credit', 'memo', 'status', 'direction'] as const) {
    if (typeof m[k] === 'number' && m[k]! >= 0) out[k] = m[k];
  }
  if (out.amount !== undefined) {
    delete out.debit;
    delete out.credit;
  } else delete out.direction;
  if (m.dateFormat && ['ymd', 'mdy', 'dmy'].includes(m.dateFormat)) out.dateFormat = m.dateFormat;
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

// ------------------------------------------------------------------ reading a picked file

export type BankFile = { kind: 'ofx'; text: string } | { kind: 'csv'; table: string[][]; excel: boolean; date1904: boolean };

/** Bytes as text: UTF-8 (BOM or not), UTF-16 with a BOM (Excel "Unicode text"), else Windows-1252. */
export function decodeText(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b).replace(/^\ufeff/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(b);
  }
}

/**
 * Read a picked bank file by its content, never its name alone: phones often hand over an
 * Excel file (.xlsx) even when it was saved as CSV. Throws SheetFileError with a plain message
 * for old .xls, Numbers, password-protected, damaged or oversized files.
 */
export async function readBankFile(bytes: Uint8Array, name = ''): Promise<BankFile> {
  const k = sniff(bytes);
  if (k === 'ole') throw new SheetFileError(MSG.xls);
  if (k === 'zip') {
    const r = await readXlsx(bytes);
    return { kind: 'csv', table: r.rows, excel: true, date1904: r.date1904 };
  }
  const text = decodeText(bytes);
  if (/\.(ofx|qfx)$/i.test(name) || /<OFX>|OFXHEADER/i.test(text.slice(0, 2000))) return { kind: 'ofx', text };
  // Some other binary file (a photo, a PDF): don't show its bytes as column names.
  if (/[\u0000-\u0008\u000e-\u001a]/.test(text.slice(0, 4096)) || /^%PDF/.test(text)) throw new SheetFileError(MSG.damaged);
  return { kind: 'csv', table: parseCSV(text).filter((r) => r.some((c) => c.trim() !== '')), excel: false, date1904: false };
}

export interface ColumnsFound {
  /** The table from its header row on (title rows above it dropped). */
  table: string[][];
  mapping: CsvMapping;
  /** The columns came from the mapping saved for this file layout. */
  saved: boolean;
  /** 'card' or 'bank' when the column names say which kind of account the file is from. */
  layout: 'card' | 'bank' | null;
}

/** Find the header row, the columns (saved or guessed) and fix Excel serial dates. */
export function findColumns(s: State, file: { table: string[][]; excel: boolean; date1904: boolean }): ColumnsFound {
  let table = file.table.slice(findHeaderRow(file.table));
  const found = mappingFor(s, table);
  if (file.excel) table = fixSerialDates(table, found.mapping.date, file.date1904, found.mapping.hasHeader);
  return { table, mapping: found.mapping, saved: found.saved, layout: found.mapping.hasHeader ? layoutKind(table[0] ?? []) : null };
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

/**
 * One bank line before it becomes a Txn. Only these three fields ever leave the parser:
 * the description is already scrubbed (see privacy.ts), and nothing else from the file
 * (card or account numbers, balances, bank ids, memos) is kept.
 */
export interface ImportRow {
  date: ISODate;
  /** Negative = money out. */
  amount: Cents;
  /** Cleaned description. */
  payee: string;
}

/**
 * Card files with the signs the wrong way round. In this app money out is negative on every
 * account, so a card purchase must be negative and a card payment positive. Some banks export
 * card files the other way (purchases positive). When the file had no Debit/Credit column to set
 * the sign, look at it: if its payments are mostly negative, or (with no payments in it) almost
 * every row is positive, flip every amount. Same check the owner's Ledger app used.
 */
export function orientCardRows(rows: ImportRow[], opts: { isCard: boolean; signSetByColumn: boolean }): { rows: ImportRow[]; flipped: boolean } {
  if (!opts.isCard || opts.signSetByColumn || rows.length < 2) return { rows, flipped: false };
  const isPayment = (r: ImportRow) => /payment|paiement|thank you|merci/i.test(r.payee);
  const share = (list: ImportRow[], f: (r: ImportRow) => boolean) => (list.length ? list.filter(f).length / list.length : 0);
  const payments = rows.filter(isPayment);
  const flip =
    payments.length >= 2 ? share(payments, (r) => r.amount < 0) >= 0.8 : rows.length >= 3 && share(rows.filter((r) => r.amount !== 0), (r) => r.amount > 0) >= 0.8;
  return flip ? { rows: rows.map((r) => ({ ...r, amount: r.amount === 0 ? 0 : -r.amount })), flipped: true } : { rows, flipped: false };
}

export interface ImportOptions {
  /** The owner's words to always remove (names…). */
  ownerWords?: readonly string[];
}

/** What was taken out of a file, for "Removed from this file: …". Counts are rows, not matches. */
export interface RemovedSummary {
  /** Rows per kind of thing removed from descriptions. */
  rows: RemovedCounts;
  /** Whole columns that were never read, in words: "card numbers", "balances". */
  columns: string[];
  /** Pending / authorised rows skipped (they come in once posted). */
  pending: number;
}

export interface CsvRowsResult {
  rows: ImportRow[];
  /** 1-based line numbers (in the table) that could not be read, with a reason (never the cell text). */
  errors: { line: number; reason: string }[];
  dateFormat: DateFormat;
  removed: RemovedSummary;
}

/** Status values of rows that are not final yet. They come back posted in a later file. */
const PENDING = /pending|authori[sz]|on hold|\bhold\b|processing|not posted|en attente/i;

/** Words for the columns a mapping leaves out, from their header names. */
export function droppedColumns(headers: string[], m: CsvMapping): string[] {
  const used = new Set([m.date, m.payee, m.amount, m.debit, m.credit, m.memo, m.status, m.direction].filter((i): i is number => typeof i === 'number' && i >= 0));
  const out = new Set<string>();
  headers.forEach((h, i) => {
    if (used.has(i)) return;
    if (!m.hasHeader) return void out.add('other columns');
    const x = h.toLowerCase();
    if (/card/.test(x)) out.add('card numbers');
    else if (/account|acct|transit|branch|iban|routing/.test(x)) out.add('account numbers');
    else if (/balance|\bbal\b/.test(x)) out.add('balances');
    else if (/name|customer|holder|member/.test(x)) out.add('names');
    else if (/ref|confirm|id\b|number|no\b/.test(x)) out.add('reference numbers');
    else if (x.trim() && !/filter|status|type|category/.test(x)) out.add('other columns');
  });
  return [...out];
}

function scrubRow(text: string, amount: Cents, ownerWords: readonly string[] | undefined, seen: RemovedCounts): string {
  const r = scrubDetailed(text, { ownerWords, amount });
  for (const k of Object.keys(r.removed) as (keyof RemovedCounts)[]) seen[k] = (seen[k] ?? 0) + 1;
  return r.text;
}

/** Apply a mapping to a parsed CSV table. Descriptions come back scrubbed; unmapped columns are never read. */
export function csvToRows(table: string[][], mapping: CsvMapping, opts: ImportOptions = {}): CsvRowsResult {
  const body = mapping.hasHeader ? table.slice(1) : table;
  const offset = mapping.hasHeader ? 2 : 1;
  const fmt = mapping.dateFormat ?? detectDateFormat(body.map((r) => r[mapping.date] ?? ''));
  const rows: ImportRow[] = [];
  const errors: CsvRowsResult['errors'] = [];
  const removed: RemovedSummary = { rows: {}, columns: droppedColumns(table[0] ?? [], mapping), pending: 0 };
  const cell = (r: string[], i?: number) => (i !== undefined && i >= 0 ? (r[i] ?? '').trim() : '');
  body.forEach((r, idx) => {
    const line = idx + offset;
    if (mapping.status !== undefined && mapping.status >= 0 && PENDING.test(cell(r, mapping.status))) {
      removed.pending++;
      return;
    }
    const date = parseDateValue(cell(r, mapping.date), fmt);
    if (!date) return errors.push({ line, reason: "can't read the date" });
    let amount: Cents | null;
    if (mapping.amount !== undefined && mapping.amount >= 0) {
      amount = parseAmount(cell(r, mapping.amount));
      if (amount !== null && mapping.direction !== undefined && mapping.direction >= 0) {
        const d = cell(r, mapping.direction).toLowerCase();
        if (/^(debit|dr|d|withdrawal|purchase|db)$/.test(d)) amount = -Math.abs(amount);
        else if (/^(credit|cr|c|deposit)$/.test(d)) amount = Math.abs(amount);
      }
    } else {
      const debit = parseAmount(cell(r, mapping.debit));
      const credit = parseAmount(cell(r, mapping.credit));
      amount = debit === null && credit === null ? null : Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
    }
    if (amount === null) return errors.push({ line, reason: 'no amount' });
    if (mapping.negate) amount = -amount;
    const kind = mapping.direction !== undefined && mapping.direction >= 0 ? cell(r, mapping.direction) : '';
    const main = cell(r, mapping.payee);
    const extra = cell(r, mapping.memo);
    // An e-transfer row's payee is a person's name (Wealthsimple puts it in its own column): never read it.
    const p2p = /\be[\s-]?transfers?\b|\binterac\s+e\b|^(p2p|send money|email money transfer)$/i.test(kind.replace(/_/g, ' ').trim());
    const text = p2p ? `E-transfer ${amount > 0 ? 'received' : 'sent'}`
      : extra && extra !== main ? `${main} ${extra}` : main;
    rows.push({ date, amount, payee: scrubRow(text, amount, opts.ownerWords, removed.rows) });
  });
  return { rows, errors, dateFormat: fmt, removed };
}

// ------------------------------------------------------------------ OFX / QFX

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

export interface OfxResult {
  rows: ImportRow[];
  removed: RemovedSummary;
}

/**
 * Parse STMTTRN entries from OFX 1.x (SGML, unclosed leaf tags) or OFX 2.x (XML).
 * Reads only DTPOSTED (date), TRNAMT (amount) and NAME + MEMO (scrubbed into one description).
 * Account ids (ACCTID, BANKID), FITIDs, check numbers and everything else are never read.
 */
export function parseOFXDetailed(text: string, opts: ImportOptions = {}): OfxResult {
  const out: ImportRow[] = [];
  const removed: RemovedSummary = { rows: {}, columns: [], pending: 0 };
  if (/<ACCTID>|<BANKID>|<BRANCHID>/i.test(text)) removed.columns.push('account numbers');
  if (/<BALAMT>/i.test(text)) removed.columns.push('balances');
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
    const desc = memo && memo !== name ? `${name} ${memo}` : name || memo;
    out.push({ date, amount, payee: scrubRow(desc, amount, opts.ownerWords, removed.rows) });
  }
  return { rows: out, removed };
}

/** Rows only. See `parseOFXDetailed`. */
export function parseOFX(text: string, opts: ImportOptions = {}): ImportRow[] {
  return parseOFXDetailed(text, opts).rows;
}

/** "card numbers, 3 names, balances" for a file's RemovedSummary ('' when nothing). */
export function removedText(r: RemovedSummary): string {
  return describeRemoved(r.rows, r.columns);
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
 * sha256(account|date|amount|keyPayee(cleaned description)|k), where k counts identical
 * (date, amount, payee) rows earlier in the same file, so two real $5 coffees on the same day
 * both import, and re-importing the file skips both. Keys are built only from the scrubbed
 * description, so no hash of a card number, name or bank id is ever stored. The description is
 * guarded once more here (no digit run of 4+, no email) in case a caller skipped the parser.
 * No note is written. categoryId is null here; planImport fills in guesses.
 */
export async function toTxns(rows: ImportRow[], accountId: ID): Promise<Txn[]> {
  const seen = new Map<string, number>();
  return Promise.all(
    rows.map(async (r) => {
      const payee = guardText(r.payee) || 'Bank transaction';
      const norm = keyPayee(payee);
      const sig = `${r.date}|${r.amount}|${norm}`;
      const k = seen.get(sig) ?? 0;
      seen.set(sig, k + 1);
      const importKey = await rowImportKey(accountId, r.date, r.amount, norm, k);
      const t: Txn = {
        id: randomId(),
        date: r.date,
        amount: r.amount,
        payee,
        accountId,
        categoryId: null,
        reviewed: false,
        importKey,
      };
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
  /** importKey → live imported txn, and imported txns by (account|date|amount|payee). */
  const byKey = new Map<string, Txn>();
  const bySig = new Map<string, Txn[]>();
  const sigOf = (t: Txn) => `${t.accountId}|${t.date}|${t.amount}|${keyPayee(t.payee)}`;
  for (const t of Object.values(s.txns)) {
    if (t.deleted) continue;
    if (t.importKey) {
      known.add(t.importKey);
      byKey.set(t.importKey, t);
      const sig = sigOf(t);
      bySig.set(sig, [...(bySig.get(sig) ?? []), t]);
    } else manual.push(t);
  }
  const used = new Set<ID>();
  // Existing imported rows already accounted for by an exact key match.
  for (const t of txns) {
    const hit = t.importKey ? byKey.get(t.importKey) : undefined;
    if (hit) used.add(hit.id);
  }
  const plan: ImportPlan = { fresh: [], duplicates: [], matched: [] };
  for (const t of txns) {
    if (t.importKey && known.has(t.importKey)) {
      plan.duplicates.push(t);
      continue;
    }
    if (t.importKey) known.add(t.importKey);
    // Same bank row imported before under a different key (e.g. the cleaning words changed
    // since): same account, date, amount and cleaned description. Each old row counts once.
    const twin = (bySig.get(sigOf(t)) ?? []).find((x) => !used.has(x.id));
    if (twin) {
      used.add(twin.id);
      plan.duplicates.push(t);
      continue;
    }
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
    const guess = t.categoryId ? null : guessCategory(s, t.payee, t.accountId, t.amount);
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


/**
 * Clean transactions that are already stored: imported descriptions are scrubbed again (with
 * the owner's words), and on every transaction emails, masked card numbers, long digit runs and
 * the owner's words are taken out of payee and note. Use after adding words to the list, or
 * for data imported before scrubbing existed. Returns how many transactions changed.
 * Note: earlier versions stay in the encrypted change history until it is compacted.
 */
export async function cleanStoredTxns(store: Store, ownerWords: readonly string[]): Promise<number> {
  const changes: { id: ID; value: Record<string, unknown> }[] = [];
  for (const t of Object.values(store.state().txns)) {
    if (t.deleted) continue;
    const value: Record<string, unknown> = {};
    const payee = t.importKey ? scrubDescription(t.payee, ownerWords, t.amount) : guardTyped(t.payee, ownerWords) || (t.amount < 0 ? 'Spending' : 'Money in');
    if (payee !== t.payee) value.payee = payee;
    if (t.note !== undefined) {
      const note = guardTyped(t.note, ownerWords);
      if (note !== t.note) value.note = note || null;
    }
    if (Object.keys(value).length) changes.push({ id: t.id, value });
  }
  if (!changes.length) return 0;
  await store.batch(async () => {
    for (const c of changes) await store.patch('txns', c.id, c.value);
  });
  return changes.length;
}
