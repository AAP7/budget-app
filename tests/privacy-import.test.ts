// End to end: Scotiabank-style files (invented people and numbers) through parse → plan →
// commit → saved mapping, then every string in the stored state and op log is checked.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  cleanStoredTxns,
  commitImport,
  csvToRows,
  guessMapping,
  mappingFor,
  parseCSV,
  parseOFXDetailed,
  planImport,
  rememberMapping,
  removedText,
  toTxns,
} from '../src/core/import';
import { openStore, type Store } from '../src/core/store';

const OWNER = ['Zoë Ångström-Dubé'];

const CHEQUING = `Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount,Balance
All,12/15/2026,Point of Sale Purchase,TIM HORTONS #4471 TORONTO ON,Posted,Debit,6.85,3210.55
All,12/15/2026,Point of Sale Purchase,TIM HORTONS #4471 TORONTO ON,Posted,Debit,6.85,3203.70
All,12/15/2026,Interac e-Transfer sent,ZORAN KOVALENKO-PIETRS,Posted,Debit,120.00,3083.70
All,12/14/2026,e-Transfer - Autodeposit,Quillon Barnaby-Thistlewood CA9xT4mQ2z,Posted,Credit,45.00,3128.70
All,12/14/2026,Payroll Deposit,NORTHWIND TRADING ZOE ANGSTROM DUBE,Posted,Credit,2380.00,5508.70
All,12/13/2026,Customer Transfer Dr.,MB-TRANSFER 0012345 TO ACCT ****9876,Posted,Debit,500.00,5008.70
All,12/12/2026,Bill Payment,ROGERS WIRELESS 5550199123,Posted,Debit,85.00,4923.70
All,12/11/2026,Interac e-Transfer sent,refund fakeperson@example.org 416-555-0142,Posted,Debit,10.00,4913.70
All,12/10/2026,Point of Sale Purchase,SHELL 8812 FAKEVIEW RD MISSISSAUGA ON L5B 9Z9,Posted,Debit,61.20,4852.50
All,12/16/2026,Point of Sale Purchase,LOBLAWS 1001 MISSISSAUGA ON,Pending,Debit,40.00,4812.50
All,12/16/2026,Interac e-Transfer sent,ILSE MARCHETTI,Authorized,Debit,20.00,4792.50
`;

const CREDIT = `Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount,Associated card number
All,2026-12-15,AMAZON.CA*2K3LZ0 AMAZON.CA ON,,Posted,Debit,34.99,4537 12** **** 9012
All,2026-12-14,PAYMENT FROM - THANK YOU,,Posted,Credit,500.00,4537 12** **** 9012
All,2026-12-13,NETFLIX.COM 866-555-0199,REF 77QX81,Posted,Debit,16.49,************9012
All,2026-12-12,UBER* TRIP HELP.UBER.COM,4537120000009012,Posted,Debit,23.10,************9012
`;

const OFX = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
<BANKACCTFROM><BANKID>00012<BRANCHID>98765<ACCTID>0012345678901<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261217<TRNAMT>-6.85<FITID>0012345678901-20261217-001<CHECKNUM>4471<NAME>TIM HORTONS #4471<MEMO>4520 1234 5678 9012</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261216<TRNAMT>75.00<FITID>0012345678901-20261216-002<NAME>INTERAC E-TRANSFER<MEMO>BEX ARKWRIGHT CA7pQ2rT9m</STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>3210.55<DTASOF>20261217</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

/** Every identifying value invented above. None may appear anywhere after an import. */
const SECRETS = [
  'KOVALENKO', 'PIETRS', 'ZORAN', 'Quillon', 'Barnaby', 'Thistlewood', 'CA9xT4mQ2z', 'ANGSTROM', 'Ångström', 'DUBE', 'Dubé', 'ZOE', 'Zoë',
  '0012345', '9876', '5550199123', 'fakeperson', 'example.org', '416', '0142', '8812', 'FAKEVIEW', 'L5B', '9Z9', 'ILSE', 'MARCHETTI',
  '4537', '9012', '2K3LZ0', '77QX81', '866', '0199', 'BEX', 'ARKWRIGHT', 'CA7pQ2rT9m', '0012345678901', '98765', '3210.55', '321055',
  '5508.70', '550870', 'MISSISSAUGA', 'TORONTO',
];

const dbName = () => `privacy-${Math.random()}`;

/** Every string anywhere in a value (keys included). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out); }
  return out;
}

/** Fields that are the app's own ids, hashes or dates: digits there are not from the file. */
const OWN_FIELDS = new Set(['id', 'importKey', 'accountId', 'categoryId', 'date', 'hlc', 'device', 'balanceDate']);
function fileStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => fileStrings(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      if (OWN_FIELDS.has(k)) continue;
      // Record keys are the app's own ids (UUIDs) and deletedImportKeys keys are hashes.
      if (!/^[0-9a-f]{64}$/.test(k) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(k)) out.push(k);
      fileStrings(x, out);
    }
  return out;
}

async function importCsv(store: Store, text: string, accountId: string, ownerWords = OWNER) {
  const table = parseCSV(text);
  const { mapping } = mappingFor(store.state(), table);
  const r = csvToRows(table, mapping, { ownerWords });
  const plan = planImport(store.state(), await toTxns(r.rows, accountId));
  const res = await commitImport(store, plan);
  await rememberMapping(store, table, mapping);
  return { r, plan, res, mapping };
}

async function everything(store: Store) {
  return { state: store.state(), ops: await store.exportAll() };
}

function expectClean(all: unknown) {
  const json = JSON.stringify(fileStrings(all));
  for (const s of SECRETS) expect(json.toLowerCase(), `"${s}" leaked`).not.toContain(s.toLowerCase());
  for (const s of fileStrings(all)) {
    expect(s, `digit run in "${s}"`).not.toMatch(/\p{Nd}(?:[\s.\-/]?\p{Nd}){3,}/u);
    expect(s).not.toContain('@');
  }
}

describe('Scotiabank chequing CSV', () => {
  it('guesses the columns and never maps card, balance or filter columns', () => {
    const m = guessMapping(parseCSV(CHEQUING)[0]);
    expect(m).toEqual({ date: 1, payee: 2, memo: 3, status: 4, direction: 5, amount: 6, hasHeader: true });
  });

  it('keeps only date, amount and a cleaned description; skips pending rows', () => {
    const t = parseCSV(CHEQUING);
    const r = csvToRows(t, guessMapping(t[0]), { ownerWords: OWNER });
    expect(r.errors).toEqual([]);
    expect(r.removed.pending).toBe(2);
    expect(r.rows).toEqual([
      { date: '2026-12-15', amount: -685, payee: 'Tim Hortons' },
      { date: '2026-12-15', amount: -685, payee: 'Tim Hortons' },
      { date: '2026-12-15', amount: -12000, payee: 'E-transfer sent' },
      { date: '2026-12-14', amount: 4500, payee: 'E-transfer received' },
      { date: '2026-12-14', amount: 238000, payee: 'Payroll Deposit Northwind Trading' },
      { date: '2026-12-13', amount: -50000, payee: 'Transfer out' },
      { date: '2026-12-12', amount: -8500, payee: 'Bill Payment Rogers Wireless' },
      { date: '2026-12-11', amount: -1000, payee: 'E-transfer sent' },
      { date: '2026-12-10', amount: -6120, payee: 'Shell' },
    ]);
    for (const row of r.rows) expect(Object.keys(row).sort()).toEqual(['amount', 'date', 'payee']);
    expect(removedText(r.removed)).toBe(
      'account or reference numbers, card numbers, 2 names, your words (1 row), emails, phone numbers, addresses, postal codes, reference codes, balances'
        .split(', ')
        .sort((a, b) => order(a) - order(b))
        .join(', '),
    );
  });

  it('nothing identifying is stored anywhere: txns, settings, saved mapping, op log', async () => {
    const store = await openStore({ dbName: dbName() });
    await store.put('accounts', { id: 'chq', name: 'Chequing', kind: 'chequing', openingBalance: 0, balanceDate: '2026-12-01' });
    await store.put('accounts', { id: 'visa', name: 'Visa', kind: 'credit', openingBalance: 0, balanceDate: '2026-12-01' });
    const a = await importCsv(store, CHEQUING, 'chq');
    const b = await importCsv(store, CREDIT, 'visa');
    expect(a.res.added).toBe(9);
    expect(b.res.added).toBe(4);
    expect(Object.values(store.state().txns).every((t) => t.note === undefined)).toBe(true);
    // Saved layouts hold column numbers only, keyed by known header words.
    const maps = store.state().settings.csvMappings!;
    for (const m of Object.values(maps)) for (const v of Object.values(m)) expect(['number', 'boolean', 'string'].includes(typeof v)).toBe(true);
    for (const m of Object.values(maps)) expect(m.account).toBeUndefined();
    expect(Object.keys(maps)).toContain('filter|date|description|sub description|status|type of transaction|amount|balance');
    expectClean(await everything(store));
    store.close();
  });

  it('re-importing the same files adds nothing (dedupe still works on cleaned text)', async () => {
    const store = await openStore({ dbName: dbName() });
    await importCsv(store, CHEQUING, 'chq');
    await importCsv(store, CREDIT, 'visa');
    const again1 = await importCsv(store, CHEQUING, 'chq');
    const again2 = await importCsv(store, CREDIT, 'visa');
    expect(again1.plan.fresh).toHaveLength(0);
    expect(again1.plan.duplicates).toHaveLength(9);
    expect(again2.plan.fresh).toHaveLength(0);
    // The two identical coffees both stay imported once each.
    expect(Object.values(store.state().txns).filter((t) => t.payee === 'Tim Hortons')).toHaveLength(2);
    store.close();
  });

  it('two different people e-transferred the same amount on the same day: both import', async () => {
    const text = `Date,Description,Sub-description,Amount
12/15/2026,Interac e-Transfer sent,ODILE BRASK,-20.00
12/15/2026,Interac e-Transfer sent,PELL HADLEY,-20.00
`;
    const store = await openStore({ dbName: dbName() });
    expect((await importCsv(store, text, 'chq')).res.added).toBe(2);
    expect((await importCsv(store, text, 'chq')).res.added).toBe(0);
    store.close();
  });

  it('adding words later: cleaning stored txns keeps re-imports from duplicating', async () => {
    const store = await openStore({ dbName: dbName() });
    await importCsv(store, CHEQUING, 'chq', []);
    const payroll = Object.values(store.state().txns).find((t) => t.amount === 238000)!;
    expect(payroll.payee).toBe('Payroll Deposit Northwind Trading Zoe Angstrom Dube');
    expect(await cleanStoredTxns(store, OWNER)).toBe(1);
    expect(store.state().txns[payroll.id].payee).toBe('Payroll Deposit Northwind Trading');
    const again = await importCsv(store, CHEQUING, 'chq', OWNER);
    expect(again.plan.fresh).toHaveLength(0);
    expect(Object.keys(store.state().txns)).toHaveLength(9);
    store.close();
  });

  it('cleanStoredTxns also cleans older raw imports and typed notes', async () => {
    const store = await openStore({ dbName: dbName() });
    await store.put('txns', { id: 'old', date: '2026-11-01', amount: -2000, payee: 'Interac e-Transfer sent ZORAN KOVALENKO', accountId: 'chq', categoryId: null, reviewed: true, importKey: 'k', note: 'card 4520 1234 5678 9012' });
    await store.put('txns', { id: 'typed', date: '2026-11-02', amount: -1500, payee: 'Rent 1500', accountId: 'chq', categoryId: null, reviewed: true, note: 'paid by Zoë' });
    expect(await cleanStoredTxns(store, OWNER)).toBe(2);
    expect(store.state().txns.old).toMatchObject({ payee: 'E-transfer sent', note: 'card' });
    expect(store.state().txns.typed).toMatchObject({ payee: 'Rent 1500', note: 'paid by' });
    expect(await cleanStoredTxns(store, OWNER)).toBe(0);
    store.close();
  });
});

describe('Scotiabank credit card CSV', () => {
  it('drops the card number column and card numbers inside descriptions', () => {
    const t = parseCSV(CREDIT);
    const m = guessMapping(t[0]);
    expect(Object.values(m)).not.toContain(7);
    const r = csvToRows(t, m);
    expect(r.rows.map((x) => [x.amount, x.payee])).toEqual([
      [-3499, 'Amazon.ca'],
      [50000, 'Payment From - Thank You'],
      [-1649, 'Netflix.com'],
      [-2310, 'Uber* Trip Help.uber.com'],
    ]);
    expect(r.removed.columns).toEqual(['card numbers']);
    expect(removedText(r.removed)).toContain('card numbers');
  });
});

describe('OFX', () => {
  it('reads only date, amount and a cleaned NAME + MEMO; never ACCTID, BANKID, FITID or CHECKNUM', async () => {
    const r = parseOFXDetailed(OFX, { ownerWords: OWNER });
    expect(r.rows).toEqual([
      { date: '2026-12-17', amount: -685, payee: 'Tim Hortons' },
      { date: '2026-12-16', amount: 7500, payee: 'E-transfer received' },
    ]);
    expect(r.removed.columns).toEqual(['account numbers', 'balances']);
    const store = await openStore({ dbName: dbName() });
    await commitImport(store, planImport(store.state(), await toTxns(r.rows, 'chq')));
    expectClean(await everything(store));
    // Same file again: nothing new.
    expect(planImport(store.state(), await toTxns(parseOFXDetailed(OFX, { ownerWords: OWNER }).rows, 'chq')).fresh).toHaveLength(0);
    store.close();
  });
});

describe('error messages and guards', () => {
  it('row errors never quote the cell', () => {
    const t = parseCSV('Date,Description,Amount\n4520 1234 5678 9012,SHOP,-1\n2026-12-01,SHOP,ZOE@EXAMPLE.ORG\n');
    const r = csvToRows(t, guessMapping(t[0]));
    expect(r.errors).toEqual([
      { line: 2, reason: "can't read the date" },
      { line: 3, reason: 'no amount' },
    ]);
  });

  it('toTxns guards text even from a caller that skipped the parser, and writes no note', async () => {
    const [t] = await toTxns([{ date: '2026-12-01', amount: -1, payee: 'SHOP 4520 1234 5678 9012 a@b.co' }], 'chq');
    expect(t.payee).toBe('SHOP');
    expect(t.note).toBeUndefined();
  });

  it('a header row holding a name or a number is never saved as a layout key', async () => {
    const store = await openStore({ dbName: dbName() });
    const table = parseCSV('Zoe Dube Chequing,Account 0012345,Amount\n2026-12-01,SHOP,-1\n');
    await rememberMapping(store, table, { date: 0, payee: 1, amount: 2, hasHeader: true });
    expect(Object.keys(store.state().settings.csvMappings!)).toEqual(['?|?|amount']);
    store.close();
  });
});

function order(k: string): number {
  const ORDER = ['card numbers', 'account or reference numbers', 'names', 'your words', 'emails', 'phone numbers', 'addresses', 'postal codes', 'reference codes'];
  const i = ORDER.findIndex((x) => k.includes(x));
  return i < 0 ? 99 : i;
}
