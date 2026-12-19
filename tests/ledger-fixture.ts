// A small synthetic Ledger backup (fake payees, fake amounts) in the shape Ledger's
// "Download backup" writes: JSON.stringify of its whole state. Not a test file itself.

type Obj = Record<string, unknown>;

const R = (text: string, kind: string, cat: string, o: Obj = {}) => ({
  id: Math.random().toString(36).slice(2, 9),
  text,
  kind,
  cat,
  acct: o.acct ?? 'any',
  dir: o.dir ?? 'any',
  min: o.min ?? null,
  max: o.max ?? null,
  dow: o.dow ?? null,
  oneoff: o.oneoff ?? null,
});

const T = (id: string, a: string, d: string, desc: string, sub: string, amt: number, bal: number | null = null) => ({ id, a, d, desc, sub, amt, bal });

export function ledgerBackup(over: Obj = {}): Obj {
  return {
    v: 2,
    plan: { hz: 18, basis: '12', floor: 1000, pool: ['sav'], scen: [], common: [], ious: [] },
    cats: [
      { name: 'Rent', color: '#2C679C', oneoff: false },
      { name: 'Bills', color: '#3896A3', oneoff: false },
      { name: 'Groceries', color: '#E0A42C', oneoff: false },
      { name: 'Eating out & delivery', color: '#D5513C', oneoff: false },
      { name: 'Transport', color: '#7A5AAE', oneoff: false },
      { name: 'Uncategorized', color: '#B9C6CF', oneoff: false },
      { name: 'Driving', color: '#C98618', oneoff: true },
    ],
    rules: [
      R('freshco|corner grocer', 'spend', 'Groceries'),
      R('ubereats|uber eats', 'spend', 'Eating out & delivery'),
      R('uber|metrobus', 'spend', 'Transport'),
      R('payroll', 'income', 'Pay', { acct: 'bank', dir: 'in' }),
      R('e-transfer', 'spend', 'Eating out & delivery', { acct: 'bank', dir: 'out', max: 49.99, dow: 4 }),
      R('7-eleven', 'spend', 'Groceries'),
      R('pizza', 'spend', 'Groceries'),
      R('pizza', 'spend', 'Eating out & delivery'),
      R('maple property', 'spend', 'Rent'),
      R('card bill payment', 'transfer', 'Card payment', { acct: 'bank' }),
      R('payment from', 'transfer', 'Card payment', { acct: 'credit' }),
      R('shell', 'spend', 'Transport'),
      R('qq', 'spend', 'Groceries'),
      R('mobile plan', 'spend', 'Bills', { dir: 'out' }),
      R('mystery shop', 'spend', 'Nope'),
    ],
    budgets: {
      '2026-01': { Groceries: 400, 'Eating out & delivery': 150, Rent: 1500 },
      '2026-06': { Groceries: 450 },
      '2027-02': { Groceries: 500 },
    },
    budgetRoll: {},
    accounts: {
      'bk-4821': { id: 'bk-4821', name: 'Everyday chequing ••4821', type: 'bank', last4: '4821', files: [{ name: 'Scotia_4821_Dec.csv', rows: 9 }] },
      'cc-7788': { id: 'cc-7788', name: 'Visa ••7788', type: 'credit', last4: '7788', files: [] },
    },
    acctBal: { 'cc-7788': { v: 312.4, asOf: '2026-12-10', at: 1 } },
    txns: [
      T('c1', 'bk-4821', '2026-11-28', 'PAYROLL DEPOSIT', 'NORTHWIND LTD', 1650, 2400),
      T('c2', 'bk-4821', '2026-12-01', 'MAPLE PROPERTY MGMT', '', -1500, 900),
      T('c3', 'bk-4821', '2026-12-03', 'Interac e-Transfer sent', 'JOHN SMITH', -40, 860),
      T('c4', 'bk-4821', '2026-12-05', 'POS PURCHASE', 'FRESHCO #1234 HALIFAX NS', -62.15, 797.85),
      T('c5', 'bk-4821', '2026-12-05', 'POS PURCHASE', 'FRESHCO #1234 HALIFAX NS', -62.15, 735.7),
      T('c6', 'bk-4821', '2026-12-09', 'CRD. CARD BILL PAYMENT', 'VISA 4500 1234 5678 7788', -200, 535.7),
      T('c7', 'bk-4821', '2026-12-11', 'SHELL C12345', '', -48, 487.7),
      T('v1', 'cc-7788', '2026-12-02', 'UBER EATS TORONTO', '', 23.5),
      T('v2', 'cc-7788', '2026-12-04', 'UBER TRIP', 'HELP.UBER.COM', 14.2),
      T('v3', 'cc-7788', '2026-12-08', 'PAYMENT FROM - THANK YOU', '', -200),
      T('t-drive', 'cc-7788', '2026-11-15', 'DRIVING SCHOOL', '', 200),
      T('v5', 'cc-7788', '2026-12-12', 'BIG ELECTRONICS', '', 899),
    ],
    overrides: {
      c7: { kind: 'spend', cat: 'Groceries', note: '', reviewed: true },
      't-drive': { kind: 'spend', cat: 'Driving', note: 'Lesson 1, call 902-555-0199 or jo@example.com', reviewed: true },
    },
    cashflow: {
      balance: 0,
      payAmount: 1650,
      nextPayday: '2026-12-26',
      frequency: 'biweekly',
      bills: [
        { id: 'bill-a', name: 'Phone', amount: 55, day: 12, cat: 'Bills' },
        { id: 'bill-b', name: 'Hydro', amount: 90, day: 19, cat: 'Bills' },
      ],
    },
    budgetOnce: [{ name: 'Driving lessons', amt: 600, month: '2026-11', months: 3, cat: 'Driving', find: 'driving', tx: ['t-drive'] }],
    saveLines: [
      { id: 's1', name: 'Emergency fund', kind: 'save', dest: 'sav', start: '2026-01', amts: { '2026-01': 200 }, target: 5000, by: '2027-12', base: 1200, manual: {}, borrowed: null },
      { id: 's2', name: 'Car repair', kind: 'payback', dest: 'sav', start: '2026-12', amts: {}, target: 900, by: '2027-05', base: 0, manual: {}, borrowed: { amt: 900, month: '2026-11', date: '2026-11-20' } },
      { id: 's3', name: 'Someday', kind: 'save', dest: 'sav', start: '2026-03', amts: { '2026-03': 25 }, target: 0, by: '', base: 0, manual: {}, borrowed: null },
    ],
    settings: { savings: 0, goal: 0, useSavAcct: true, bigMin: 300, etMin: 50, inMin: 50 },
    nw: { items: [{ id: 'n1', name: 'Car', v: 8000 }], snaps: [] },
    ov: { order: ['insights'], hidden: [] },
    stats: { dupes: 0 },
    backupAt: '2026-12-15',
    ...over,
  };
}

export const ledgerText = (over: Obj = {}) => JSON.stringify(ledgerBackup(over));
