// Excel files and Scotiabank exports import with no column matching.
// All names, numbers and amounts below are made up.
import { describe, expect, it } from 'vitest';
import {
  csvToRows, findColumns, findHeaderRow, guessMapping, layoutKind, mappingLooksRight, orientCardRows, parseCSV, planImport, readBankFile, toTxns,
  type BankFile,
} from '../src/core/import';
import { LIMITS, MSG, SheetFileError, isDateFormatCode, readXlsx, serialToISO, sniff, walkXml, xmlText } from '../src/core/xlsx';
import { guessCategory } from '../src/core/rules';
import { looksIdentifying, scrubDescription } from '../src/core/privacy';
import { world } from './core-helpers';
import { CARD_HEADER, CHEQUING_HEADER, deflateRaw, xlsx, zip, type Cell } from './xlsx-helpers';
import type { State } from '../src/core/types';

const base = (): State =>
  world({
    accounts: [
      { id: 'chq', kind: 'chequing' },
      { id: 'visa', kind: 'credit' },
    ],
    categories: [
      { id: 'food', group: 'everyday', monthlyBudget: 50000 },
      { id: 'xfer', group: 'transfer' },
      { id: 'pay', group: 'income' },
    ],
  });

// Newest first, like the bank. "Filter" has text in the first data row only.
const CHEQUING: string[][] = [
  ['All transactions', '2026-12-15', 'Payroll Dep.', 'NORTHWIND TRADING', 'Credit', '2150.00', '3210.55'],
  ['', '2026-12-14', 'Crd. Card Bill Payment', 'Pc To 4537 1234 5678 9012', 'Debit', '-400.00', '1060.55'],
  ['', '2026-12-12', 'Mb-Credit Card/Loc Pay.', '************4321', 'Debit', '-150.00', '1460.55'],
  ['', '2026-12-11', 'Mb-Transfer', 'From Savings 00123 4567890', 'Credit', '300.00', '1610.55'],
  ['', '2026-12-10', 'Mb-Cash Advance', '', 'Credit', '200.00', '1310.55'],
  ['', '2026-12-10', 'Mb-Cash Advance Correction', '', 'Debit', '-200.00', '1110.55'],
  ['', '2026-12-09', 'Wealthsimple Investments', 'WSII 0012', 'Debit', '-250.00', '1310.55'],
  ['', '2026-12-08', 'Customer Transfer', 'TO 12345 00123', 'Debit', '-50.00', '1560.55'],
  ['', '2026-12-05', 'Point of Sale - Interac Retail Purchase', 'FAKE GROCER #123', 'Debit', '-45.67', '1610.55'],
  ['', '2026-12-01', 'Payroll Dep.', 'NORTHWIND TRADING', 'Credit', '2150.00', '1656.22'],
];
const CARD: string[][] = [
  ['All transactions', '2026-12-14', 'PAYMENT FROM - *****12*3456', '', 'Posted', 'Credit', '400.00', '4537********9012'],
  ['', '2026-12-12', 'FAKE COFFEE CO', 'TORONTO ON', 'Posted', 'Debit', '5.25', '4537********9012'],
  ['', '2026-12-11', 'FAKE BOOKS', '', 'Pending', 'Debit', '20.00', '4537********9012'],
  ['', '2026-12-10', 'FAKE STORE', 'REFUND', 'Posted', 'Credit', '15.00', '4537********9012'],
  ['', '2026-12-09', 'FAKE DINER', 'Card 4537 1234 5678 9012', 'Posted', 'Debit', '32.10', '4537********9012'],
];

const q = (c: string) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c);
const toCsv = (rows: string[][], eol = '\r\n') => '\ufeff' + rows.map((r) => r.map(q).join(',')).join(eol) + eol;
const bytes = (s: string) => new TextEncoder().encode(s);
/** Same rows for Excel: dates as real date cells, amounts as numbers. */
const toCells = (header: string[], rows: string[][]): Cell[][] => [
  header,
  ...rows.map((r) => r.map((c, i): Cell => (header[i] === 'Date' ? { date: c } : /^(Amount|Balance)$/.test(header[i]) ? Number(c) : c))),
];

function csvFile(f: BankFile) {
  if (f.kind !== 'csv') throw new Error('expected a table');
  return f;
}

async function importRows(s: State, f: BankFile, accountId: string) {
  const cols = findColumns(s, csvFile(f));
  const r = csvToRows(cols.table, cols.mapping);
  const signSet = (cols.mapping.direction ?? -1) >= 0;
  const rows = orientCardRows(r.rows, { isCard: s.accounts[accountId].kind === 'credit', signSetByColumn: signSet }).rows;
  return { cols, r, rows };
}

async function commitTo(s: State, f: BankFile, accountId: string) {
  const { rows } = await importRows(s, f, accountId);
  const plan = planImport(s, await toTxns(rows, accountId));
  for (const t of plan.fresh) s.txns[t.id] = t;
  return plan;
}

// ------------------------------------------------------------------ xlsx reading

describe('reading .xlsx on the device', () => {
  it('recognises files by their first bytes, not their name', async () => {
    expect(sniff(await xlsx([['a']]))).toBe('zip');
    expect(sniff(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]))).toBe('ole');
    expect(sniff(bytes('Date,Amount'))).toBe('text');
    const f = await readBankFile(await xlsx([['Date', 'Description', 'Amount'], [{ date: '2026-12-01' }, 'Fake Cafe', -4.5]]), 'export.csv');
    expect(csvFile(f).table).toEqual([
      ['Date', 'Description', 'Amount'],
      ['2026-12-01', 'Fake Cafe', '-4.5'],
    ]);
  });

  it('reads shared strings, inline strings, stored entries and rich text', async () => {
    const rows: Cell[][] = [['Name', 'Note'], ['A & B <Co>', 'café "quoted", comma']];
    for (const o of [{}, { inline: true }, { store: true }]) expect((await readXlsx(await xlsx(rows, o))).rows).toEqual([['Name', 'Note'], ['A & B <Co>', 'café "quoted", comma']]);
    const rich = await xlsx([['x']], {
      extra: [{ name: 'xl/sharedStrings.xml', data: '<sst><si><r><t>Fake</t></r><r><t xml:space="preserve"> Mart</t></r><rPh><t>ignored</t></rPh></si></sst>' }],
    });
    expect((await readXlsx(rich)).rows).toEqual([['Fake Mart']]);
  });

  it('converts Excel dates: 1900 and 1904 systems, styles, and bare serials in the date column', async () => {
    expect(serialToISO(46374)).toBe('2026-12-18');
    expect(serialToISO(46374.75)).toBe('2026-12-18');
    expect(serialToISO(1)).toBe('1900-01-01');
    expect(serialToISO(61)).toBe('1900-03-01');
    expect(serialToISO(46374 - 1462, true)).toBe('2026-12-18');
    expect(serialToISO(-5)).toBeNull();
    expect(isDateFormatCode('yyyy\\-mm\\-dd')).toBe(true);
    expect(isDateFormatCode('[$-409]mmm d, yyyy;@')).toBe(true);
    expect(isDateFormatCode('#,##0.00 "CAD"')).toBe(false);
    expect(isDateFormatCode('[Red]0.00')).toBe(false);

    const rows: Cell[][] = [['Date', 'Description', 'Amount'], [{ date: '2026-12-18' }, 'Fake Cafe', -4.5]];
    expect((await readXlsx(await xlsx(rows, { date1904: true }))).rows[1][0]).toBe('2026-12-18');
    // No styles: the cell is a bare number, fixed up in the column that holds dates.
    const bare = await readBankFile(await xlsx(rows, { noStyles: true }));
    expect(csvFile(bare).table[1][0]).toBe('46374');
    expect(findColumns(base(), csvFile(bare)).table[1][0]).toBe('2026-12-18');
    // Text dates in Excel are read like CSV ones.
    const text = await readBankFile(await xlsx([['Date', 'Description', 'Amount'], ['12/18/2026', 'Fake Cafe', '-4.50']]));
    expect(csvToRows(csvFile(text).table, guessMapping(csvFile(text).table[0])).rows[0]).toMatchObject({ date: '2026-12-18', amount: -450 });
  });

  it('gives plain messages for old .xls, Numbers, password-protected and non-sheet files', async () => {
    const ole = new Uint8Array(512);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    await expect(readBankFile(ole)).rejects.toThrow(MSG.xls);
    const numbers = await zip([{ name: 'Index/Document.iwa', data: 'x' }, { name: 'Metadata/Properties.plist', data: 'x' }]);
    await expect(readBankFile(numbers)).rejects.toThrow(MSG.numbers);
    const enc = await zip([{ name: 'xl/workbook.xml', data: '<workbook/>', flags: 1 }]);
    await expect(readBankFile(enc)).rejects.toThrow(MSG.encrypted);
    await expect(readBankFile(await zip([{ name: 'readme.txt', data: 'hello' }]))).rejects.toThrow(MSG.noSheet);
    await expect(readBankFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]))).rejects.toThrow(MSG.damaged);
  });
});

describe('hostile .xlsx files', () => {
  const rejects = async (b: Uint8Array, msg: string) => {
    const err = await readXlsx(b).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SheetFileError);
    expect((err as Error).message).toBe(msg);
  };

  it('keeps at most a short piece of each cell, so one huge shared string cannot fill memory', async () => {
    // Varied letters, so the entry doesn't trip the compression-ratio guard first.
    let seed = 7;
    const big = Array.from({ length: 2 * 1024 * 1024 }, () => String.fromCharCode(97 + ((seed = (seed * 1103515245 + 12345) % 2147483648) % 26))).join('');
    const r = await readXlsx(await xlsx(Array.from({ length: 40 }, () => Array.from({ length: 64 }, () => big))));
    expect(r.rows.length).toBe(40);
    expect(Math.max(...r.rows.flat().map((c) => c.length))).toBe(LIMITS.cellChars);
  });

  it('refuses a sheet whose kept text adds up past the limit', async () => {
    const cell = 'y'.repeat(LIMITS.cellChars);
    const rows = Array.from({ length: Math.ceil(LIMITS.keptChars / (64 * LIMITS.cellChars)) + 1 }, () => Array.from({ length: 64 }, () => cell));
    await rejects(await xlsx(rows), MSG.tooBig);
  });

  it('refuses a zip bomb by ratio, without inflating it', async () => {
    const big = new Uint8Array(8 * 1024 * 1024); // 8 MB of zeros squeezes to a few KB
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: big }] }), MSG.tooBig);
  });

  it('refuses an entry that inflates to more than it claims', async () => {
    const xml = '<worksheet><sheetData>' + '<row><c t="inlineStr"><is><t>x</t></is></c></row>'.repeat(2000) + '</sheetData></worksheet>';
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: xml, claimSize: 100 }] }), MSG.tooBig);
  });

  it('refuses more than the total size cap', async () => {
    const b = await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: 'x', claimSize: LIMITS.totalBytes + 1, store: true }] });
    await rejects(b, MSG.tooBig);
  });

  it('refuses too many entries, zip64 and truncated files', async () => {
    const many = Array.from({ length: LIMITS.entries + 1 }, (_, i) => ({ name: `f${i}.txt`, data: '', store: true }));
    await rejects(await zip(many), MSG.tooBig);
    await rejects(await zip([{ name: 'a.xml', data: 'x' }], { zip64Count: true }), MSG.zip64);
    const ok = await xlsx([['a']]);
    await rejects(ok.slice(0, ok.length - 40), MSG.damaged);
    await rejects(ok.slice(0, 200), MSG.damaged);
  });

  it('refuses path tricks and duplicate names', async () => {
    for (const name of ['../evil.xml', '/etc/x.xml', 'xl\\workbook.xml', 'C:/x.xml', 'xl/../../x.xml']) {
      await rejects(await xlsx([['a']], { extra: [{ name, data: '<x/>' }] }), MSG.damaged);
    }
    const dup = await zip([
      { name: 'xl/workbook.xml', data: '<workbook/>' },
      { name: 'xl/workbook.xml', data: '<workbook/>' },
    ]);
    await rejects(dup, MSG.damaged);
  });

  it('refuses a deflate stream that is garbage', async () => {
    const invalid = new Uint8Array([0x07, 0x00, 0x00, 0x00]); // block type 3 does not exist
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: invalid, deflated: true, claimSize: 1000 }] }), MSG.damaged);
    // A valid stream cut short.
    const good = await deflateRaw(bytes('<worksheet><sheetData></sheetData></worksheet>'.repeat(50)));
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: good.slice(0, 10), deflated: true, claimSize: 2350 }] }), MSG.damaged);
    // Stored bytes that are not a worksheet at all.
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: 'just some text', store: true }] }), MSG.damaged);
  });

  it('never expands entities: DOCTYPE and ENTITY are refused, unknown entities stay as text', async () => {
    const billion =
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><sst><si><t>&lol2;</t></si></sst>';
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/sharedStrings.xml', data: billion }] }), MSG.damaged);
    const external = '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><worksheet><sheetData><row><c t="inlineStr"><is><t>&e;</t></is></c></row></sheetData></worksheet>';
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: external }] }), MSG.damaged);
    expect(xmlText('&lt;&amp;&#65;&#x42;&e;&#0;&#xD800;')).toBe('<&AB&e;');
  });

  it('refuses malformed XML', async () => {
    for (const bad of ['<worksheet><sheetData><row></sheetData></worksheet>', '<worksheet><sheetData', '<worksheet><!-- open', '<a></b>']) {
      expect(() => walkXml(bad, { open() {}, close() {}, text() {} })).toThrow(SheetFileError);
      await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: bad }] }), MSG.damaged);
    }
  });

  it('caps rows and columns', async () => {
    const xml = '<worksheet><sheetData>' + '<row><c><v>1</v></c></row>'.repeat(LIMITS.rows + 1) + '</sheetData></worksheet>';
    await rejects(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: xml }] }), MSG.tooBig);
    const wide = '<worksheet><sheetData><row><c r="A1"><v>1</v></c><c r="XFD1"><v>2</v></c></row></sheetData></worksheet>';
    const r = await readXlsx(await xlsx([['a']], { extra: [{ name: 'xl/worksheets/sheet1.xml', data: wide }] }));
    expect(r.rows).toEqual([['1']]);
  });

  it('ignores relationship targets that climb out of the package', async () => {
    const rels =
      '<Relationships><Relationship Id="rId1" Type="x/worksheet" Target="../../../../etc/passwd"/></Relationships>';
    const b = await xlsx([['a']], { extra: [{ name: 'xl/_rels/workbook.xml.rels', data: rels }] });
    // Falls back to the standard sheet path inside the package.
    expect((await readXlsx(b)).rows).toEqual([['a']]);
  });
});

// ------------------------------------------------------------------ Scotiabank layouts

describe('Scotiabank exports with no column matching', () => {
  const chequingCsv = toCsv([CHEQUING_HEADER, ...CHEQUING]);
  const cardCsv = toCsv([CARD_HEADER, ...CARD]);

  it('finds every column of the chequing layout and drops Balance', async () => {
    const s = base();
    const { cols, r } = await importRows(s, await readBankFile(bytes(chequingCsv)), 'chq');
    expect(cols.mapping).toMatchObject({ date: 1, payee: 2, memo: 3, direction: 4, amount: 5, hasHeader: true });
    expect(cols.layout).toBe('bank');
    expect(mappingLooksRight(cols.table, cols.mapping, r)).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.removed.columns).toContain('balances');
    expect(r.rows.map((x) => x.amount)).toEqual([215000, -40000, -15000, 30000, 20000, -20000, -25000, -5000, -4567, 215000]);
    expect(JSON.stringify(r.rows)).not.toMatch(/3210|1060|9012|4321/);
  });

  it('finds every column of the card layout, drops card numbers and pending rows, and signs by Type', async () => {
    const s = base();
    const { cols, r, rows } = await importRows(s, await readBankFile(bytes(cardCsv)), 'visa');
    expect(cols.mapping).toMatchObject({ date: 1, payee: 2, memo: 3, status: 4, direction: 5, amount: 6 });
    expect(cols.layout).toBe('card');
    expect(mappingLooksRight(cols.table, cols.mapping, r)).toBe(true);
    expect(r.removed.columns).toContain('card numbers');
    expect(r.removed.pending).toBe(1);
    expect(rows.map((x) => x.amount)).toEqual([40000, -525, 1500, -3210]);
    for (const x of rows) expect(looksIdentifying(x.payee), x.payee).toBe(false);
  });

  it('reads the same files saved by mobile Excel as .xlsx, with real dates and numbers', async () => {
    for (const [header, data, acct] of [
      [CHEQUING_HEADER, CHEQUING, 'chq'],
      [CARD_HEADER, CARD, 'visa'],
    ] as const) {
      const fromCsv = await importRows(base(), await readBankFile(bytes(toCsv([header, ...data]))), acct);
      const fromXlsx = await importRows(base(), await readBankFile(await xlsx(toCells(header, data))), acct);
      expect(fromXlsx.rows).toEqual(fromCsv.rows);
      expect(mappingLooksRight(fromXlsx.cols.table, fromXlsx.cols.mapping, fromXlsx.r)).toBe(true);
    }
  });

  it('importing the CSV and then the same rows as .xlsx adds nothing', async () => {
    for (const [header, data, acct] of [
      [CHEQUING_HEADER, CHEQUING, 'chq'],
      [CARD_HEADER, CARD, 'visa'],
    ] as const) {
      const s = base();
      const first = await commitTo(s, await readBankFile(bytes(toCsv([header, ...data]))), acct);
      expect(first.fresh.length).toBeGreaterThan(0);
      const again = await commitTo(s, await readBankFile(await xlsx(toCells(header, data), { inline: true })), acct);
      expect(again.fresh).toEqual([]);
      expect(again.duplicates.length).toBe(first.fresh.length);
    }
  });

  it('handles BOM, quoted commas, CRLF, LF and a title row above the header', async () => {
    const rows = [CHEQUING_HEADER, ['', '2026-12-05', 'FAKE "SHOP", LTD', 'A, B', 'Debit', '-1,234.50', '9.00']];
    for (const eol of ['\r\n', '\n']) {
      const f = csvFile(await readBankFile(bytes(toCsv(rows, eol))));
      const cols = findColumns(base(), f);
      expect(csvToRows(cols.table, cols.mapping).rows).toEqual([{ date: '2026-12-05', amount: -123450, payee: expect.stringMatching(/^Fake "?Shop"?/i) }]);
    }
    const titled = csvFile(await readBankFile(bytes(toCsv([['Account activity'], ['', ''], ...rows]))));
    expect(findHeaderRow(titled.table)).toBe(1);
    const cols = findColumns(base(), titled);
    expect(cols.table[0]).toEqual(CHEQUING_HEADER);
    expect(mappingLooksRight(cols.table, cols.mapping, csvToRows(cols.table, cols.mapping))).toBe(true);
  });

  it('finds headers in any case, spacing or common wording', () => {
    expect(guessMapping(['  DATE ', 'TRANSACTION_DETAILS', 'Amount (CAD)'])).toMatchObject({ date: 0, payee: 1, amount: 2, hasHeader: true });
    expect(guessMapping(['Posted Date', 'Payee', 'Withdrawals', 'Deposits'])).toMatchObject({ date: 0, payee: 1, debit: 2, credit: 3 });
    expect(guessMapping(['date', 'description', 'debits', 'credits'])).toMatchObject({ debit: 2, credit: 3 });
    expect(guessMapping(['Date', 'Description', 'Sub - Description', 'Type  of  Transaction', 'Amount'])).toMatchObject({ memo: 2, direction: 3 });
    expect(layoutKind(CARD_HEADER)).toBe('card');
    expect(layoutKind(CHEQUING_HEADER)).toBe('bank');
    expect(layoutKind(['Date', 'Description', 'Amount'])).toBeNull();
  });

  it('still asks about columns when a file is unclear', async () => {
    const t = parseCSV('a,b,c\n1,2,3\n');
    const m = guessMapping(t[0]);
    expect(mappingLooksRight(t, m, csvToRows(t, m))).toBe(false);
    const half = parseCSV('Date,Description,Amount\n2026-12-01,A,1\nnot a date,B,2\n');
    const hm = guessMapping(half[0]);
    expect(mappingLooksRight(half, hm, csvToRows(half, hm))).toBe(false);
  });
});

// ------------------------------------------------------------------ privacy and rules

describe('card and account numbers inside text', () => {
  it('are removed from descriptions', () => {
    for (const raw of ['Pc To 4537 1234 5678 9012', '************4321', 'PAYMENT 4537-1234-5678-9012', 'FAKE DINER 4537123456789012', 'Ref ****9012 fake', 'MB-TRANSFER TO 00012 1234567']) {
      const out = scrubDescription(raw);
      expect(looksIdentifying(out), `${raw} -> ${out}`).toBe(false);
      expect(out).not.toMatch(/\d{4}/);
    }
    expect(scrubDescription('Pc To 4537 1234 5678 9012')).toBe('Pc To');
  });
});

describe('built-in rules on Scotiabank rows, after cleaning', () => {
  it('tags card payments, moves, cash advances and investments as transfers, and payroll as income', async () => {
    const s = base();
    await commitTo(s, await readBankFile(bytes(toCsv([CHEQUING_HEADER, ...CHEQUING]))), 'chq');
    await commitTo(s, await readBankFile(bytes(toCsv([CARD_HEADER, ...CARD]))), 'visa');
    const txns = Object.values(s.txns);
    const cat = (date: string, amount: number, acct = 'chq') => txns.find((t) => t.date === date && t.amount === amount && t.accountId === acct)?.categoryId;
    expect(cat('2026-12-15', 215000)).toBe('pay');
    expect(cat('2026-12-01', 215000)).toBe('pay');
    expect(cat('2026-12-14', -40000)).toBe('xfer'); // crd. card bill payment
    expect(cat('2026-12-12', -15000)).toBe('xfer'); // Mb-Credit Card/Loc Pay.
    expect(cat('2026-12-11', 30000)).toBe('xfer'); // Mb-Transfer
    expect(cat('2026-12-10', 20000)).toBe('xfer'); // Mb-Cash Advance
    expect(cat('2026-12-10', -20000)).toBe('xfer'); // its correction
    expect(cat('2026-12-09', -25000)).toBe('xfer'); // Wealthsimple
    expect(cat('2026-12-08', -5000)).toBe('xfer'); // customer transfer
    expect(cat('2026-12-05', -4567)).toBeNull(); // real spending
    expect(cat('2026-12-14', 40000, 'visa')).toBe('xfer'); // card side of the payment
    expect(cat('2026-12-12', -525, 'visa')).toBeNull();
  });

  it('matches the raw wording too', () => {
    const s = base();
    for (const p of ['crd. card bill payment', 'Mb-Credit Card/Loc Pay.', 'Mb-Transfer', 'Mb-Cash Advance', 'Mb-Cash Advance Correction', 'Wealthsimple', 'Customer Transfer'])
      expect(guessCategory(s, scrubDescription(p), 'chq', -100).categoryId, p).toBe('xfer');
    expect(guessCategory(s, scrubDescription('Payroll Dep.'), 'chq', 215000).categoryId).toBe('pay');
  });
});
