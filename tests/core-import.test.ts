import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  commitImport,
  csvToRows,
  detectDateFormat,
  guessMapping,
  parseAmount,
  parseCSV,
  parseDateValue,
  parseOFX,
  planImport,
  toTxns,
} from '../src/core/import';
import { openStore } from '../src/core/store';
import { world } from './core-helpers';

describe('parseCSV', () => {
  it('quotes, escaped quotes, commas and newlines in quotes, CRLF, BOM, blank lines', () => {
    const text = '\uFEFFDate,Description,Amount\r\n2026-12-17,"Loblaws, #12",-86.40\r\n\r\n2026-12-17,"Say ""hi""\nthere",5\n';
    expect(parseCSV(text)).toEqual([
      ['Date', 'Description', 'Amount'],
      ['2026-12-17', 'Loblaws, #12', '-86.40'],
      ['2026-12-17', 'Say "hi"\nthere', '5'],
    ]);
  });

  it('semicolon / tab delimiters, no trailing newline, empty cells', () => {
    expect(parseCSV('a;b;c\n1;;3')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', '3'],
    ]);
    expect(parseCSV('a\tb\n"x"\t y ')).toEqual([
      ['a', 'b'],
      ['x', 'y'],
    ]);
    expect(parseCSV('a,b\r1,2\r')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});

describe('values', () => {
  it.each([
    ['$1,234.56', 123456],
    ['-12.30', -1230],
    ['(12.30)', -1230],
    ['12.30-', -1230],
    ['−6.85', -685],
    ['+5', 500],
    ['1 234,56', 123456],
    ['1.234,56', 123456],
    ['12,5', 1250],
    ['.5', 50],
    ['10.005', 1001],
    ['45.00 DR', -4500],
    ['45.00 CR', 4500],
    ['CAD 9.99', 999],
  ])('parseAmount(%s) = %d', (raw, cents) => expect(parseAmount(raw)).toBe(cents));

  it('parseAmount rejects garbage', () => {
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
    expect(parseAmount('1.2.3')).toBeNull();
  });

  it('dates in many forms', () => {
    expect(parseDateValue('2026-12-17')).toBe('2026-12-17');
    expect(parseDateValue('2026/12/7')).toBe('2026-12-07');
    expect(parseDateValue('20261217')).toBe('2026-12-17');
    expect(parseDateValue('12/17/2026', 'mdy')).toBe('2026-12-17');
    expect(parseDateValue('17/12/2026', 'dmy')).toBe('2026-12-17');
    expect(parseDateValue('12/17/26', 'mdy')).toBe('2026-12-17');
    expect(parseDateValue('Dec 17, 2026')).toBe('2026-12-17');
    expect(parseDateValue('December 7 2026')).toBe('2026-12-07');
    expect(parseDateValue('17 Dec 2026')).toBe('2026-12-17');
    expect(parseDateValue('17-Dec-26')).toBe('2026-12-17');
    expect(parseDateValue('13/13/2026', 'mdy')).toBeNull();
    expect(parseDateValue('Feb 30, 2026')).toBeNull();
    expect(parseDateValue('hello')).toBeNull();
  });

  it('detects DD/MM vs MM/DD from values > 12', () => {
    expect(detectDateFormat(['01/02/2026', '17/12/2026'])).toBe('dmy');
    expect(detectDateFormat(['01/02/2026', '12/17/2026'])).toBe('mdy');
    expect(detectDateFormat(['01/02/2026', '03/04/2026'])).toBe('mdy'); // ambiguous default
    expect(detectDateFormat(['2026-12-17'])).toBe('ymd');
  });
});

describe('guessMapping + csvToRows', () => {
  it('single amount column', () => {
    const t = parseCSV('Transaction Date,Description,Amount,Account\n12/17/2026,TIM HORTONS #12,-6.85,Visa\n12/16/2026,PAYROLL,"2,380.00",Chq');
    const m = guessMapping(t[0]);
    expect(m).toMatchObject({ date: 0, payee: 1, amount: 2, account: 3, hasHeader: true });
    const r = csvToRows(t, m);
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([
      { date: '2026-12-17', amount: -685, payee: 'TIM HORTONS #12', account: 'Visa' },
      { date: '2026-12-16', amount: 238000, payee: 'PAYROLL', account: 'Chq' },
    ]);
  });

  it('debit + credit columns, DD/MM dates, bad rows reported', () => {
    const t = parseCSV('Date,Payee,Debit,Credit\n17/12/2026,Loblaws,86.40,\n15/12/2026,Payroll,,2380\nnot a date,X,1,\n16/12/2026,Nothing,,');
    const m = guessMapping(t[0]);
    expect(m).toMatchObject({ date: 0, payee: 1, debit: 2, credit: 3 });
    const r = csvToRows(t, m);
    expect(r.dateFormat).toBe('dmy');
    expect(r.rows.map((x) => [x.date, x.amount])).toEqual([
      ['2026-12-17', -8640],
      ['2026-12-15', 238000],
    ]);
    expect(r.errors.map((e) => e.line)).toEqual([4, 5]);
  });

  it('headerless file', () => {
    const t = parseCSV('12/17/2026,TIM HORTONS,-6.85\n12/16/2026,LOBLAWS,-20.00');
    const m = guessMapping(t[0]);
    expect(m).toMatchObject({ date: 0, payee: 1, amount: 2, hasHeader: false });
    expect(csvToRows(t, m).rows).toHaveLength(2);
  });
});

describe('parseOFX', () => {
  it('SGML (OFX 1.x)', () => {
    const sgml = `OFXHEADER:100
DATA:OFXSGML
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261217120000[-5:EST]
<TRNAMT>-86.40
<FITID>9001
<NAME>LOBLAWS &amp; CO
<MEMO>Store 12
</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261215<TRNAMT>2380.00<FITID>9002<MEMO>PAYROLL</STMTTRN>
<STMTTRN><DTPOSTED>bad<TRNAMT>1<FITID>x</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(parseOFX(sgml)).toEqual([
      { date: '2026-12-17', amount: -8640, payee: 'LOBLAWS & CO', memo: 'Store 12', fitId: '9001' },
      { date: '2026-12-15', amount: 238000, payee: 'PAYROLL', fitId: '9002' },
    ]);
  });

  it('XML (OFX 2.x)', () => {
    const xml = `<?xml version="1.0"?><OFX><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261217</DTPOSTED><TRNAMT>-6.85</TRNAMT><FITID>A1</FITID><NAME>TIM HORTONS</NAME></STMTTRN></OFX>`;
    expect(parseOFX(xml)).toEqual([{ date: '2026-12-17', amount: -685, payee: 'TIM HORTONS', fitId: 'A1' }]);
  });
});

describe('toTxns + planImport', () => {
  const rows = [
    { date: '2026-12-17', amount: -500, payee: 'Tim Hortons #1' },
    { date: '2026-12-17', amount: -500, payee: 'TIM HORTONS #2' }, // same normalized payee: second coffee
    { date: '2026-12-17', amount: -8640, payee: 'Loblaws' },
  ];

  it('import keys: deterministic, k counts identical rows, FITID keys by account', async () => {
    const a = await toTxns(rows, 'visa');
    const b = await toTxns(rows, 'visa');
    expect(a.map((t) => t.importKey)).toEqual(b.map((t) => t.importKey));
    expect(new Set(a.map((t) => t.importKey)).size).toBe(3);
    expect(a.every((t) => t.reviewed === false && t.categoryId === null)).toBe(true);
    const c = await toTxns(rows, 'chq');
    expect(c[0].importKey).not.toBe(a[0].importKey);
    const f1 = await toTxns([{ date: '2026-12-17', amount: -1, payee: 'x', fitId: 'F' }], 'visa');
    const f2 = await toTxns([{ date: '2026-12-18', amount: -2, payee: 'y', fitId: 'F' }], 'visa');
    expect(f1[0].importKey).toBe(f2[0].importKey);
    expect(f1[0].importKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it('re-import skips duplicates; manual entry merges; fresh rows get a guess', async () => {
    const first = await toTxns(rows, 'visa');
    const s = world({
      categories: [{ id: 'eat', name: 'Eating out' }, { id: 'groc', name: 'Groceries' }, { id: 'fun', name: 'Fun' }],
      txns: [
        { ...first[0], id: 'imported', reviewed: true, categoryId: 'eat' },
        // Typed in by hand two days before the bank posted it, slightly different payee text.
        { id: 'manual', date: '2026-12-15', amount: -8640, payee: 'loblaws', accountId: 'visa', categoryId: 'fun', reviewed: true, note: 'party' },
        { id: 'manual-other-acct', date: '2026-12-17', amount: -8640, payee: 'Loblaws', accountId: 'chq', categoryId: 'groc', reviewed: true },
      ],
    });
    const again = await toTxns(rows, 'visa');
    const plan = planImport(s, again);
    expect(plan.duplicates.map((t) => t.payee)).toEqual(['Tim Hortons #1']);
    expect(plan.matched).toHaveLength(1);
    expect(plan.matched[0].merged).toMatchObject({ id: 'manual', categoryId: 'fun', note: 'party', importKey: again[2].importKey, date: '2026-12-15' });
    expect(plan.fresh).toHaveLength(1);
    expect(plan.fresh[0]).toMatchObject({ payee: 'TIM HORTONS #2', categoryId: 'eat', reviewed: false });

    // Same importKey twice in one batch → second is a duplicate.
    expect(planImport(world({}), [again[0], again[0]]).duplicates).toHaveLength(1);
  });

  it('manual match needs amount, ±4 days and similar payee', async () => {
    const s = world({
      txns: [
        { id: 'm1', date: '2026-12-10', amount: -1000, payee: 'Coffee', accountId: 'visa' },
        { id: 'm2', date: '2026-12-17', amount: -1000, payee: 'Bookstore', accountId: 'visa' },
      ],
    });
    const inc = await toTxns(
      [
        { date: '2026-12-17', amount: -1000, payee: 'COFFEE CO' }, // m1 is 7 days away; m2 payee differs
        { date: '2026-12-14', amount: -1000, payee: 'COFFEE' }, // m1 4 days away ✓
      ],
      'visa',
    );
    const p = planImport(s, inc);
    expect(p.matched.map((m) => [m.incoming.payee, m.existing.id])).toEqual([['COFFEE', 'm1']]);
    expect(p.fresh.map((t) => t.payee)).toEqual(['COFFEE CO']);
  });

  it('commitImport writes fresh rows and merges in one batch', async () => {
    const store = await openStore({ dbName: `imp-${Math.random()}` });
    await store.put('txns', { id: 'manual', date: '2026-12-16', amount: -8640, payee: 'Loblaws', accountId: 'visa', categoryId: null, reviewed: true });
    const plan = planImport(store.state(), await toTxns(rows, 'visa'));
    let calls = 0;
    store.subscribe(() => calls++);
    expect(await commitImport(store, plan)).toEqual({ added: 2, merged: 1 });
    expect(calls).toBe(2); // initial + one batch
    expect(Object.keys(store.state().txns)).toHaveLength(3);
    expect(store.state().txns.manual.importKey).toBe(plan.matched[0].merged.importKey);
    // Importing the same file again adds nothing.
    const again = planImport(store.state(), await toTxns(rows, 'visa'));
    expect(again.fresh).toHaveLength(0);
    expect(again.duplicates).toHaveLength(3);
    store.close();
  });
});
