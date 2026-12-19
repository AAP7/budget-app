import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  commitLedgerImport,
  ledgerBudgetOf,
  ledgerGroup,
  ledgerPay,
  ledgerSetup,
  parseLedgerBackup,
  planLedgerImport,
  type LedgerData,
  type LedgerOptions,
} from '../src/core/ledger';
import { csvToRows, guessMapping, orientCardRows, parseCSV, planImport, toTxns, commitImport } from '../src/core/import';
import { looksIdentifying } from '../src/core/privacy';
import { matchingRule, ruleTextMatches } from '../src/core/rules';
import { emptyState, openStore } from '../src/core/store';
import { world } from './core-helpers';
import { ledgerBackup, ledgerText } from './ledger-fixture';

const TODAY = '2026-12-18';
const dbName = () => `ledger-${Math.random()}`;

function parse(over: Record<string, unknown> = {}): LedgerData {
  const r = parseLedgerBackup(ledgerText(over));
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
const opts = (o: Partial<LedgerOptions> = {}): LedgerOptions => ({ today: TODAY, ...o });
const byName = <T extends { name: string }>(xs: T[], n: string) => xs.find((x) => x.name === n);

describe('reading a Ledger backup', () => {
  it('reads the real shape: categories, rules, budgets, accounts, txns, overrides, bills, spreads, goals, pay', () => {
    const d = parse();
    expect(d.cats.map((c) => c.name)).toContain('Driving');
    expect(d.cats.find((c) => c.name === 'Driving')!.oneoff).toBe(true);
    expect(d.rules).toHaveLength(15);
    expect(d.rules[4]).toMatchObject({ text: 'e-transfer', limited: true, acct: 'bank', dir: 'out', max: 49.99, dow: 4 });
    expect(d.accounts.map((a) => a.type)).toEqual(['bank', 'credit']);
    expect(d.txns).toHaveLength(12);
    expect(d.overrides.get('c7')).toMatchObject({ kind: 'spend', cat: 'Groceries', reviewed: true });
    expect(d.bills).toHaveLength(2);
    expect(d.once[0]).toMatchObject({ name: 'Driving lessons', amt: 600, month: '2026-11', months: 3, tx: ['t-drive'] });
    expect(d.saveLines.map((l) => l.kind)).toEqual(['save', 'payback', 'save']);
    expect(d.pay).toEqual({ amount: 1650, next: '2026-12-26', freq: 'biweekly' });
    expect(d.extras).toEqual({ rollover: false, netWorth: true });
  });

  it('never reads card digits, file history or Ledger ids into the parsed accounts', () => {
    const d = parse();
    for (const a of d.accounts) {
      expect(Object.keys(a).sort()).toEqual(['balance', 'key', 'name', 'type']);
      expect(JSON.stringify(a)).not.toMatch(/last4|files|Scotia_/);
    }
  });

  it("recognises this app's own encrypted backup and says to use Restore", () => {
    const r = parseLedgerBackup(JSON.stringify({ format: 'budget-backup', v: 1, createdAt: '2026-12-01T00:00:00.000Z', recovery: {}, data: { iv: 'x', ct: 'y' } }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.ownBackup).toBe(true);
      expect(r.error).toMatch(/Use Restore/);
    }
  });

  it('turns away other files with a plain message that never quotes the file', () => {
    for (const text of ['', 'not json at all SECRET', '[]', '{"txns":[]}', '{"txns":{},"cats":[],"accounts":{},"rules":[]}', 'Date,Description,Amount\n2026-12-01,SECRET,-1']) {
      const r = parseLedgerBackup(text);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toMatch(/SECRET/);
    }
  });
});

describe('malicious files', () => {
  it('prototype keys are dropped and never pollute objects', () => {
    const text =
      '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"txns":[{"a":"x","d":"2026-12-01","amt":1,"__proto__":{"polluted":3}}],' +
      '"cats":[{"name":"Food","__proto__":{"oneoff":true}}],"accounts":{"__proto__":{"name":"Evil","type":"bank"},"x":{"name":"Chq","type":"bank"}},' +
      '"rules":[],"overrides":{"__proto__":{"cat":"Evil"},"constructor":{"cat":"Evil"}},"budgets":{"__proto__":{"Food":1}}}';
    const r = parseLedgerBackup(text);
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    if (r.ok) {
      expect(r.data.accounts.map((a) => a.name)).toEqual(['Chq']);
      expect(r.data.cats).toEqual([{ name: 'Food', oneoff: false }]);
      expect(r.data.overrides.size).toBe(0);
      expect(r.data.budgets.size).toBe(0);
      expect(r.data.txns).toHaveLength(1);
    }
  });

  it('size and count limits', () => {
    expect(parseLedgerBackup(' '.repeat(20 * 1024 * 1024 + 1) + '{}').ok).toBe(false);
    const many = ledgerBackup({ txns: Array.from({ length: 50_001 }, (_, i) => ({ id: `t${i}`, a: 'bk-4821', d: '2026-12-01', desc: 'X', sub: '', amt: -1 })) });
    const r1 = parseLedgerBackup(JSON.stringify(many));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toMatch(/50,000/);
    const rules = ledgerBackup({ rules: Array.from({ length: 2001 }, () => ({ text: 'abc', kind: 'spend', cat: 'Groceries' })) });
    expect(parseLedgerBackup(JSON.stringify(rules)).ok).toBe(false);
  });

  it('huge strings are cut to 500 characters', () => {
    const big = 'A'.repeat(1_000_000);
    const d = parse({
      cats: [{ name: big }],
      accounts: { k: { name: big, type: 'bank' } },
      txns: [{ id: 'x', a: 'k', d: '2026-12-01', desc: big, sub: big, amt: -1 }],
      rules: [{ text: big, kind: 'spend', cat: big }],
    });
    expect(d.cats[0].name.length).toBe(500);
    expect(d.accounts[0].name.length).toBe(500);
    expect(d.txns[0].desc.length).toBe(500);
    expect(d.rules[0].text.length).toBe(500);
  });

  it('wrong types, bad dates and NaN amounts are skipped, not trusted', () => {
    const d = parse({
      txns: [
        1, 'x', null, [],
        { a: 'bk-4821', d: 5, amt: 1 },
        { a: 'bk-4821', d: '2026-02-30', amt: 1 },
        { a: 'bk-4821', d: '2026-13-01', amt: 1 },
        { a: 'bk-4821', d: '2026-12-01', amt: 'NaN' },
        { a: 'bk-4821', d: '2026-12-01', amt: '1e400' },
        { a: 'bk-4821', d: '2026-12-01', amt: 1e400 },
        { a: 'bk-4821', d: '2026-12-01', amt: { valueOf: 1 } },
        { a: 'bk-4821', d: '2026-12-01', amt: 1e12 },
        { a: 'nope', d: '2026-12-01', amt: 1 },
        { a: 'bk-4821', d: '2026-12-01', amt: '12.50', desc: { evil: true }, sub: ['x'] },
      ],
      cats: [null, 5, { name: 7 }, { name: '' }, { name: 'Ok', oneoff: 'yes' }],
      budgets: { '2026-12': { Ok: 'lots', Bad: NaN, Neg: -5 }, 'not-a-month': { Ok: 1 }, '2026-12-01': { Ok: 1 } },
      cashflow: { payAmount: 'NaN', nextPayday: '2026-12-26', frequency: 'hourly', bills: [{ name: 'x', amount: -5 }, 'bill', { amount: 9, day: 99 }] },
      saveLines: [5, { kind: 'save', target: 'big', by: '2027-99' }],
      budgetOnce: [{ amt: 100, month: 'soon' }, { amt: 'x', month: '2026-12' }],
      accounts: { 'bk-4821': { name: 42, type: 'pirate' } },
      acctBal: { 'bk-4821': { v: 'NaN', asOf: 'yesterday' } },
    });
    expect(d.txns).toHaveLength(1);
    expect(d.txns[0]).toMatchObject({ amt: 12.5, desc: '', sub: '' });
    expect(d.unreadable).toBe(13);
    expect(d.cats).toEqual([{ name: '7', oneoff: false }, { name: 'Ok', oneoff: false }]);
    expect([...d.budgets.keys()]).toEqual(['2026-12']);
    expect([...d.budgets.get('2026-12')!]).toEqual([['Neg', 0]]);
    expect(d.pay).toBeNull();
    expect(d.bills).toEqual([{ name: '', amount: 9, day: 31, cat: '' }]);
    expect(d.saveLines[0]).toMatchObject({ target: 0, by: null });
    expect(d.once).toEqual([]);
    expect(d.accounts[0]).toMatchObject({ name: '42', type: 'bank', balance: null });
  });

  it('deep nesting is an error or ignored, never a crash', () => {
    const deep = '['.repeat(200_000) + ']'.repeat(200_000);
    const text = `{"txns":[],"cats":[],"accounts":{},"rules":[],"x":${deep}}`;
    expect(() => parseLedgerBackup(text)).not.toThrow();
    const deepObj = '{"a":'.repeat(100_000) + '1' + '}'.repeat(100_000);
    expect(() => parseLedgerBackup(deepObj)).not.toThrow();
    expect(parseLedgerBackup(deepObj).ok).toBe(false);
  });
});

describe('mapping', () => {
  it('category groups follow Ledger: Rent and Bills are bills, income, card payment, savings moves', () => {
    expect(ledgerGroup('Rent')).toBe('bills');
    expect(ledgerGroup('Bills')).toBe('bills');
    expect(ledgerGroup('Groceries')).toBe('everyday');
    expect(ledgerGroup('Tax owing')).toBe('everyday');
    expect(ledgerGroup('Pay')).toBe('income');
    expect(ledgerGroup('Benefits')).toBe('income');
    expect(ledgerGroup('Card payment')).toBe('transfer');
    expect(ledgerGroup('Savings transfer')).toBe('savings');
    expect(ledgerGroup('Investments')).toBe('savings');
    expect(ledgerGroup('Uncategorized')).toBeNull();
  });

  it('budgets carry forward to this month; future changes and Uncategorized stay behind', async () => {
    const d = parse();
    expect(ledgerBudgetOf(d, '2026-12', 'Groceries')).toBe(450);
    expect(ledgerBudgetOf(d, '2026-05', 'Groceries')).toBe(400);
    expect(ledgerBudgetOf(d, '2027-03', 'Groceries')).toBe(500);
    const p = await planLedgerImport(emptyState(), d, opts());
    const c = p.categories.create;
    expect(byName(c, 'Groceries')).toMatchObject({ group: 'everyday', monthlyBudget: 45000 });
    expect(byName(c, 'Eating out & delivery')!.monthlyBudget).toBe(15000);
    expect(byName(c, 'Rent')).toMatchObject({ group: 'bills', monthlyBudget: 150000 });
    expect(byName(c, 'Pay')!.group).toBe('income');
    expect(byName(c, 'Card payment')!.group).toBe('transfer');
    expect(byName(c, 'Uncategorized')).toBeUndefined();
    expect(byName(c, 'Driving')!.group).toBe('everyday');
    expect(p.staysBehind.map((x) => x.what).join(' | ')).toMatch(/future months \(1\)/);
  });

  it("each of Ledger's separate bills becomes its own bills category; Bills only keeps what's left", async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts());
    expect(byName(p.categories.create, 'Phone')).toMatchObject({ group: 'bills', monthlyBudget: 5500, dueDay: 12 });
    expect(byName(p.categories.create, 'Hydro')).toMatchObject({ group: 'bills', monthlyBudget: 9000, dueDay: 19 });
    // No budget left over and no past payment in it: no empty "Bills" category.
    expect(byName(p.categories.create, 'Bills')).toBeUndefined();
    // A Ledger budget bigger than its bills leaves the rest in Bills.
    const left = await planLedgerImport(emptyState(), parse({ budgets: { '2026-01': { Bills: 200 } } }), opts());
    expect(byName(left.categories.create, 'Bills')).toMatchObject({ group: 'bills', monthlyBudget: 5500 });
    expect(byName(left.categories.create, 'Bills')!.dueDay).toBeUndefined();
    // A bill named like its category stays part of it (its amount when there's no budget, its due day).
    const rent = await planLedgerImport(emptyState(), parse({ budgets: {}, cashflow: { bills: [{ name: 'rent', amount: 1200, day: 2, cat: 'Rent' }, { name: 'Phone', amount: 55, day: 12, cat: 'Bills' }, { name: 'phone', amount: 60, day: 14, cat: 'Bills' }] } }), opts());
    expect(byName(rent.categories.create, 'Rent')).toMatchObject({ monthlyBudget: 120000, dueDay: 2 });
    // Two bills with the same name make one category.
    expect(rent.categories.create.filter((c) => c.name.toLowerCase() === 'phone')).toHaveLength(1);
    // Bill names are cleaned like any name from the file.
    const named = await planLedgerImport(emptyState(), parse({ cashflow: { bills: [{ name: 'Visa 4500123456787788', amount: 30, day: 3, cat: 'Bills' }, { name: 'Gym jo@example.com 5551234', amount: 20, day: 4, cat: 'Bills' }] } }), opts());
    const billNames = named.categories.create.filter((c) => c.group === 'bills').map((c) => c.name);
    expect(billNames).toEqual(['Rent', 'Visa', 'Gym']);
  });

  it('an active spread purchase becomes an everyday category for its months, less what was paid', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts());
    // $600 over Nov-Jan, $200 paid in Nov: $400 left over Dec and Jan.
    expect(byName(p.categories.create, 'Driving lessons')).toMatchObject({ group: 'everyday', monthlyBudget: 20000, startMonth: '2026-11', endMonth: '2027-01' });
    const ended = await planLedgerImport(emptyState(), parse({ budgetOnce: [{ name: 'Old', amt: 100, month: '2026-01', months: 2, tx: [] }] }), opts());
    expect(byName(ended.categories.create, 'Old')).toBeUndefined();
  });

  it('rules: split on |, history check, and every drop has a reason', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts());
    const kept = p.rules.create.map((r) => r.match);
    expect(kept).toEqual(['freshco', 'uber eats', 'uber', 'payroll', 'maple property', 'card bill payment', 'payment from']);
    const why = Object.fromEntries(p.rules.dropped.map((d) => [d.what, d.why]));
    expect(why['"e-transfer"']).toMatch(/some amounts or days/);
    expect(why['"7-eleven"']).toMatch(/numbers/);
    expect(why['"qq"']).toMatch(/too short/);
    expect(why['"shell"']).toMatch(/somewhere else/); // Ledger moved a Shell payment to Groceries
    expect(why['"mobile plan"']).toMatch(/isn't coming over/); // Bills is split into its separate bills
    expect(why['"mystery shop"']).toMatch(/uncategorized/);
    // Rules that never matched a past payment stay behind.
    for (const t of ['corner grocer', 'ubereats', 'metrobus', 'pizza']) expect(why[`"${t}"`]).toMatch(/no past payment/);
    // Each text is listed once.
    expect(new Set(p.rules.dropped.map((d) => d.what)).size).toBe(p.rules.dropped.length);
    // Every rule points at a category the plan creates.
    const ids = new Set(p.categories.create.map((c) => c.id));
    expect(p.rules.create.every((r) => ids.has(r.categoryId))).toBe(true);
    // Limited by account or direction but every past match agrees: kept.
    expect(kept).toContain('payroll');
  });

  it('a plain rule that some past payment contradicts is dropped, longest match wins as here', async () => {
    const d = parse({
      rules: [{ text: 'coffee', kind: 'spend', cat: 'Eating out & delivery' }, { text: 'coffee beans', kind: 'spend', cat: 'Groceries' }],
      txns: [
        { id: 'a', a: 'bk-4821', d: '2026-12-01', desc: 'COFFEE BEANS CO', sub: '', amt: -20 },
        { id: 'b', a: 'bk-4821', d: '2026-12-02', desc: 'COFFEE HUT', sub: '', amt: -4 },
      ],
      overrides: {},
    });
    const p = await planLedgerImport(emptyState(), d, opts());
    // Ledger: first rule wins, so the beans went to Eating out. Here "coffee beans" would win
    // and disagree with Ledger, so it is dropped; "coffee" then wins both and agrees.
    expect(p.rules.create.map((r) => r.match)).toEqual(['coffee']);
  });

  it('goals: saved = Ledger starting amount, target month, monthly; no target stays behind', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts());
    expect(p.goals.create).toHaveLength(1);
    const g = p.goals.create[0];
    expect(g).toMatchObject({ name: 'Emergency fund', target: 500000, saved: 120000, targetMonth: '2027-12' });
    // Ledger works the monthly amount out from target and date: 3,800 over 13 months.
    expect(g.monthly).toBe(Math.ceil(380000 / 13));
    expect(p.staysBehind.find((x) => x.what === 'Someday')!.why).toMatch(/no target/);
    const noBy = await planLedgerImport(emptyState(), parse({ saveLines: [{ name: 'Trip', kind: 'save', target: 1000, base: 0, amts: { '2026-10': 50 }, fixed: true }] }), opts());
    expect(noBy.goals.create[0]).toMatchObject({ targetMonth: '2027-12', monthly: 5000 });
  });

  it('payback becomes borrowed on the first goal with the same destination', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts());
    expect(p.goals.borrowed).toEqual([{ goalId: p.goals.create[0].id, borrowed: { amount: 90000, monthly: 15000, reason: 'Car repair', start: '2026-12' } }]);
    const other = await planLedgerImport(emptyState(), parse({ saveLines: [{ name: 'Fix', kind: 'payback', dest: 'inv1', start: '2026-12', target: 300, by: '2027-02', base: 0 }] }), opts());
    expect(other.goals.borrowed).toEqual([]);
    expect(other.staysBehind.find((x) => x.what === 'Pay-back "Fix"')!.why).toMatch(/no goal/);
  });

  it('pay: biweekly and weekly keep the next payday; monthly is that day; twice a month is 1 and 15 or 15 and last', () => {
    const pay = (frequency: string, nextPayday: string) => ledgerPay(parse({ cashflow: { payAmount: 1000, nextPayday, frequency, bills: [] } }))!;
    expect(pay('biweekly', '2026-12-26').schedule).toEqual({ kind: 'biweekly', anchor: '2026-12-26' });
    expect(pay('biweekly', '2026-12-26').paycheck).toBe(100000);
    expect(pay('weekly', '2026-12-24').schedule).toEqual({ kind: 'weekly', anchor: '2026-12-24' });
    expect(pay('monthly', '2026-12-28').schedule).toEqual({ kind: 'monthlyDays', days: [28] });
    expect(pay('monthly', '2026-12-28').patch).toMatchObject({ monthlyPay: 100000, paycheck: 100000, payDays: [28] });
    expect(pay('semimonthly', '2027-01-01').schedule).toEqual({ kind: 'monthlyDays', days: [1, 15] });
    expect(pay('semimonthly', '2026-12-15').schedule).toEqual({ kind: 'monthlyDays', days: [15, 31] });
    expect(pay('semimonthly', '2026-12-15').patch).toMatchObject({ monthlyPay: 200000, paycheck: null, payDays: [15, 31] });
    expect(ledgerPay(parse({ cashflow: { payAmount: 0, nextPayday: '', bills: [] } }))).toBeNull();
  });

  it('accounts: names lose card digits; new ones open at the latest Ledger balance, cards below zero', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts({ transactions: true }));
    expect(p.accounts.lines.map((a) => [a.name, a.kind, a.txns, a.target])).toEqual([
      ['Everyday chequing', 'chequing', 7, 'new'],
      ['Visa', 'credit', 5, 'new'],
    ]);
    expect(p.accounts.create.map((a) => [a.name, a.openingBalance, a.balanceDate])).toEqual([
      ['Everyday chequing', 48770, '2026-12-11'],
      ['Visa', -31240, '2026-12-10'],
    ]);
    // An account already here with the same name is matched.
    const s = world({ accounts: [{ id: 'mine', name: 'Everyday Chequing', kind: 'chequing' }] });
    const m = await planLedgerImport(s, parse(), opts({ transactions: true }));
    expect(m.accounts.lines[0].target).toBe('mine');
    expect(m.accounts.create.map((a) => a.name)).toEqual(['Visa']);
  });
});

describe('transactions', () => {
  it('card purchases come out negative and payments positive; categories, one-offs, review flags and notes come over', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts({ transactions: true }));
    const t = (payee: string) => p.txns.plan.fresh.find((x) => x.payee === payee)!;
    expect(t('Uber Eats Toronto').amount).toBe(-2350);
    expect(t('Payment From - Thank You').amount).toBe(20000);
    expect(t('Maple Property MGMT').amount).toBe(-150000);
    expect(t('E-transfer sent').amount).toBe(-4000);
    const cats = new Map(p.categories.create.map((c) => [c.id, c.name]));
    expect(cats.get(t('Shell').categoryId!)).toBe('Groceries'); // Ledger's override wins
    expect(cats.get(t('Driving School').categoryId!)).toBe('Driving lessons'); // part of the spread
    expect(t('Driving School').oneOff).toBe(true);
    expect(t('Big Electronics')).toMatchObject({ categoryId: null, reviewed: false });
    expect(t('Freshco').reviewed).toBe(true);
    expect(t('Driving School').note).toBe('Lesson 1, call or');
    expect(p.txns).toMatchObject({ count: 12, accounts: 2, from: '2026-11-15', to: '2026-12-12' });
  });

  it('identical repeated rows both come over, once', async () => {
    const p = await planLedgerImport(emptyState(), parse(), opts({ transactions: true }));
    const fresh = p.txns.plan.fresh.filter((x) => x.payee === 'Freshco');
    expect(fresh).toHaveLength(2);
    expect(new Set(fresh.map((x) => x.importKey)).size).toBe(2);
  });

  it('no payee or note that looks identifying is stored, no names, and card digits never are', async () => {
    const store = await openStore({ dbName: dbName() });
    const p = await planLedgerImport(store.state(), parse(), opts({ transactions: true, pay: true }));
    await commitLedgerImport(store, p);
    const s = store.state();
    for (const t of Object.values(s.txns)) {
      expect(looksIdentifying(t.payee)).toBe(false);
      if (t.note) expect(looksIdentifying(t.note)).toBe(false);
    }
    // Random ids and hashed import keys are hex and can hold any digits: leave them out.
    const json = JSON.stringify(s).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64}/g, '');
    expect(json).not.toMatch(/4821|7788|last4|Scotia_|john|smith|jo@example|555/i);
    for (const a of Object.values(s.accounts)) expect(a.last4).toBeUndefined();
    const ops = JSON.stringify(await store.exportAll());
    expect(ops).not.toMatch(/last4|john|smith|Scotia_/i);
    store.close();
  });

  it('a Ledger import followed by a CSV of the same rows adds 0', async () => {
    const store = await openStore({ dbName: dbName() });
    const p = await planLedgerImport(store.state(), parse(), opts({ transactions: true }));
    const res = await commitLedgerImport(store, p);
    expect(res.txns).toBe(12);
    const [chq, visa] = p.accounts.create.map((a) => a.id);

    const bank = 'Date,Description,Sub-description,Amount\n' +
      '2026-12-11,SHELL C12345,,-48.00\n2026-12-09,CRD. CARD BILL PAYMENT,VISA 4500 1234 5678 7788,-200.00\n' +
      '2026-12-05,POS PURCHASE,FRESHCO #1234 HALIFAX NS,-62.15\n2026-12-05,POS PURCHASE,FRESHCO #1234 HALIFAX NS,-62.15\n' +
      '2026-12-03,Interac e-Transfer sent,JOHN SMITH,-40.00\n2026-12-01,MAPLE PROPERTY MGMT,,-1500.00\n2026-11-28,PAYROLL DEPOSIT,NORTHWIND LTD,1650.00\n';
    const t1 = parseCSV(bank);
    const bankRows = csvToRows(t1, guessMapping(t1[0])).rows;
    expect(bankRows).toHaveLength(7);
    expect(planImport(store.state(), await toTxns(bankRows, chq)).fresh).toHaveLength(0);

    // The card file has purchases as positive amounts; the CSV path flips it, as Ledger did.
    const card = 'Date,Description,Sub-description,Amount\n2026-12-12,BIG ELECTRONICS,,899.00\n2026-12-08,PAYMENT FROM - THANK YOU,,-200.00\n' +
      '2026-12-04,UBER TRIP,HELP.UBER.COM,14.20\n2026-12-02,UBER EATS TORONTO,,23.50\n2026-11-15,DRIVING SCHOOL,,200.00\n';
    const t2 = parseCSV(card);
    const m2 = guessMapping(t2[0]);
    const cardRows = orientCardRows(csvToRows(t2, m2).rows, { isCard: true, signSetByColumn: false }).rows;
    const again = planImport(store.state(), await toTxns(cardRows, visa));
    expect(again.fresh).toHaveLength(0);
    await commitImport(store, again);
    expect(Object.keys(store.state().txns)).toHaveLength(12);
    store.close();
  });
});

describe('bank files first, then Ledger', () => {
  it('rows already imported and waiting in Review take Ledger\'s category; rows you checked stay; rules guess the rest', async () => {
    const store = await openStore({ dbName: dbName() });
    await store.put('accounts', { id: 'chq', name: 'Chequing', kind: 'chequing', openingBalance: 0 });
    const bank = 'Date,Description,Sub-description,Amount\n' +
      '2026-12-11,SHELL C12345,,-48.00\n2026-12-05,POS PURCHASE,FRESHCO #1234 HALIFAX NS,-62.15\n2026-12-05,POS PURCHASE,FRESHCO #1234 HALIFAX NS,-62.15\n' +
      '2026-12-01,MAPLE PROPERTY MGMT,,-1500.00\n2026-12-15,FRESHCO 99,,-10.00\n';
    const t = parseCSV(bank);
    await commitImport(store, planImport(store.state(), await toTxns(csvToRows(t, guessMapping(t[0])).rows, 'chq')));
    const before = Object.values(store.state().txns);
    expect(before).toHaveLength(5);
    expect(before.every((x) => !x.reviewed && !x.categoryId)).toBe(true);
    // You already checked the Shell one yourself, into a category of your own.
    await store.put('categories', { id: 'car', name: 'Car', group: 'everyday', monthlyBudget: 0 });
    const shell = before.find((x) => x.payee.startsWith('Shell'))!;
    await store.patch('txns', shell.id, { categoryId: 'car', reviewed: true });

    const p = await planLedgerImport(store.state(), parse(), opts({ transactions: true, accountMap: { 'bk-4821': 'chq' } }));
    expect(p.txns.fill + p.txns.fillNew).toBe(3);
    const res = await commitLedgerImport(store, p);
    const s = store.state();
    const cat = (id: string | null | undefined) => (id ? s.categories[id]?.name : null);
    const rows = Object.values(s.txns).filter((x) => x.accountId === 'chq' && !x.deleted);
    const fresh = rows.filter((x) => x.payee.startsWith('Freshco') && x.amount === -6215);
    expect(fresh).toHaveLength(2);
    for (const x of fresh) expect([cat(x.categoryId), x.reviewed]).toEqual(['Groceries', true]);
    const rent = rows.find((x) => x.amount === -150000)!;
    expect([cat(rent.categoryId), rent.reviewed]).toEqual(['Rent', true]);
    expect(s.txns[shell.id]).toMatchObject({ categoryId: 'car', reviewed: true });
    // A December row Ledger never saw: a Ledger rule guesses it, and it still waits for a check.
    const late = rows.find((x) => x.amount === -1000)!;
    expect([cat(late.categoryId), late.reviewed]).toEqual(['Groceries', false]);
    expect(res.filled).toBe(3);
    expect(res.guessed).toBe(1);
    // No bank row came in twice.
    expect(rows.filter((x) => x.amount === -150000)).toHaveLength(1);
    // Planning again: nothing left to sort.
    expect((await planLedgerImport(store.state(), parse(), opts({ transactions: true, accountMap: { 'bk-4821': 'chq' } }))).txns.fill).toBe(0);
    store.close();
  });
});

describe('conflicts and running twice', () => {
  it('categories merge by name and keep your group and budget; one toggle uses Ledger budgets where they differ', async () => {
    const s = world({ categories: [{ id: 'mine', name: 'groceries', group: 'everyday', monthlyBudget: 30000 }, { id: 'rent', name: 'RENT', group: 'bills', monthlyBudget: 150000 }] });
    const p = await planLedgerImport(s, parse(), opts());
    expect(p.categories.kept).toBe(2);
    expect(byName(p.categories.create, 'Groceries')).toBeUndefined();
    expect(p.categories.differ).toEqual([{ id: 'mine', name: 'groceries', yours: 30000, ledger: 45000 }]);
    // Rules into Groceries point at your category.
    expect(p.rules.create.find((r) => r.match === 'freshco')!.categoryId).toBe('mine');

    const store = await openStore({ dbName: dbName() });
    await store.put('categories', { id: 'mine', name: 'groceries', group: 'everyday', monthlyBudget: 30000 });
    const keep = await planLedgerImport(store.state(), parse(), opts());
    await commitLedgerImport(store, keep);
    expect(store.state().categories.mine.monthlyBudget).toBe(30000);
    const use = await planLedgerImport(store.state(), parse(), opts({ useLedgerBudgets: true }));
    // After the first run there is nothing else to add, only the budget.
    expect(use.categories.create).toEqual([]);
    const r = await commitLedgerImport(store, use);
    expect(r).toMatchObject({ categories: 0, rules: 0, goals: 0, budgets: 1 });
    expect(store.state().categories.mine.monthlyBudget).toBe(45000);
    store.close();
  });

  it('rules with the same text and goals with the same name are skipped; a pay-back goes onto your goal', async () => {
    const s = world({
      categories: [{ id: 'g', name: 'Groceries' }],
      goals: [{ id: 'ef', name: 'Emergency Fund', target: 100000 }],
    });
    s.rules.r = { id: 'r', match: 'FreshCo', categoryId: 'g' };
    const p = await planLedgerImport(s, parse(), opts());
    expect(p.rules.already).toBe(1);
    expect(p.rules.create.map((r) => r.match)).not.toContain('freshco');
    expect(p.goals.create).toEqual([]);
    expect(p.goals.skipped).toEqual(['Emergency fund']);
    expect(p.goals.borrowed[0].goalId).toBe('ef');
  });

  it('running it twice changes nothing: the same plan, and a fresh plan of the same file', async () => {
    const store = await openStore({ dbName: dbName() });
    const o = opts({ transactions: true, pay: true });
    const p = await planLedgerImport(store.state(), parse(), o);
    const first = await commitLedgerImport(store, p);
    expect(first).toMatchObject({ categories: 10, rules: 7, goals: 1, accounts: 2, txns: 12, pay: true });
    const snap = JSON.stringify(store.state());
    const ops = store.opCount();

    expect(await commitLedgerImport(store, p)).toEqual({ categories: 0, budgets: 0, rules: 0, goals: 0, accounts: 0, txns: 0, matched: 0, pay: false, filled: 0, guessed: 0 });
    const again = await planLedgerImport(store.state(), parse(), o);
    expect(again.txns.plan.fresh).toEqual([]);
    expect(again.accounts.create).toEqual([]);
    expect(await commitLedgerImport(store, again)).toEqual({ categories: 0, budgets: 0, rules: 0, goals: 0, accounts: 0, txns: 0, matched: 0, pay: false, filled: 0, guessed: 0 });
    expect(JSON.stringify(store.state())).toBe(snap);
    expect(store.opCount()).toBe(ops);
    // The pay-back landed once.
    const goal = Object.values(store.state().goals)[0];
    expect(goal.borrowed).toMatchObject({ amount: 90000, monthly: 15000 });
    expect(store.state().plan).toMatchObject({ monthlyPay: 357500, schedule: { kind: 'biweekly', anchor: '2026-12-26' }, paycheck: 165000 });
    store.close();
  });

  it('switched-off parts are not written', async () => {
    const store = await openStore({ dbName: dbName() });
    const p = await planLedgerImport(store.state(), parse(), opts({ categories: false, rules: true, goals: false, transactions: false, pay: false }));
    const r = await commitLedgerImport(store, p);
    // No categories here and none coming, so no rule has a category to point at.
    expect(r).toMatchObject({ categories: 0, rules: 0, goals: 0, txns: 0, pay: false });
    expect(Object.keys(store.state().categories)).toHaveLength(0);
    store.close();
  });
});

describe('onboarding pre-fill', () => {
  it('fills the pay, bills, everyday, goals and accounts steps', async () => {
    const a = await ledgerSetup(emptyState(), parse(), TODAY);
    expect(a.pay).toMatchObject({ monthlyPay: 357500, schedule: { kind: 'biweekly', anchor: '2026-12-26' }, paycheck: 165000 });
    expect(a.bills).toEqual([{ name: 'Rent', amount: 150000, due: 1 }, { name: 'Phone', amount: 5500, due: 12 }, { name: 'Hydro', amount: 9000, due: 19 }]);
    // Only budgeted categories that aren't one-off: Transport has no budget, Driving is one-off.
    expect(a.everyday).toEqual([
      { name: 'Groceries', amount: 45000 },
      { name: 'Eating out & delivery', amount: 15000 },
    ]);
    expect(a.goals).toEqual([{ name: 'Emergency fund', target: 500000, saved: 120000, month: '2027-12', monthly: 29231 }]);
    expect(a.accounts).toEqual([
      { name: 'Everyday chequing', kind: 'chequing', balance: 48770, owed: false },
      { name: 'Visa', kind: 'credit', balance: 31240, owed: true },
    ]);
  });

  it('after setup, the rest comes over: income and transfer categories, spreads, rules and the pay-back', async () => {
    const store = await openStore({ dbName: dbName() });
    // What setup writes from the pre-filled steps (the person removed "Eating out & delivery").
    await store.put('categories', { id: 'gro', name: 'Groceries', group: 'everyday', monthlyBudget: 45000 });
    await store.put('categories', { id: 'rent', name: 'Rent', group: 'bills', monthlyBudget: 150000, dueDay: 1 });
    await store.put('categories', { id: 'pay', name: 'Pay', group: 'income', monthlyBudget: 0 });
    await store.put('goals', { id: 'ef', name: 'Emergency fund', target: 500000, saved: 120000, targetMonth: '2027-12', monthly: 29231 });
    const p = await planLedgerImport(store.state(), parse(), opts({ goals: false, paybacks: true, onlyGroups: ['income', 'savings', 'transfer'], unlistedEveryday: true }));
    await commitLedgerImport(store, p);
    const names = Object.values(store.state().categories).map((c) => c.name).sort();
    // The everyday categories the step didn't show (no budget, one-off) come at $0; the one removed doesn't.
    expect(names).toEqual(['Card payment', 'Driving', 'Driving lessons', 'Groceries', 'Pay', 'Rent', 'Transport']);
    expect(Object.values(store.state().categories).find((c) => c.name === 'Transport')!.monthlyBudget).toBe(0);
    expect(Object.values(store.state().rules).find((r) => r.match === 'freshco')!.categoryId).toBe('gro');
    expect(Object.values(store.state().rules).some((r) => r.match === 'uber eats')).toBe(false); // Eating out wasn't kept
    expect(store.state().goals.ef.borrowed).toMatchObject({ amount: 90000, reason: 'Car repair' });
    expect(Object.keys(store.state().goals)).toEqual(['ef']);
    store.close();
  });
});

describe('your own setup is never overwritten', () => {
  type Row = Record<string, unknown>;
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  /** A budget someone already set up by hand, with names that clash with the Ledger file. */
  async function mySetup() {
    const store = await openStore({ dbName: dbName() });
    await store.batch(async () => {
      await store.put('categories', { id: 'gro', name: 'Groceries', group: 'everyday', monthlyBudget: 30000 });
      await store.put('categories', { id: 'rent', name: 'rent', group: 'bills', monthlyBudget: 140000, dueDay: 3 });
      await store.put('categories', { id: 'bills', name: 'Bills', group: 'bills', monthlyBudget: 9900, dueDay: 20 });
      // Same name as a Ledger everyday category, but this person keeps it under bills.
      await store.put('categories', { id: 'tr', name: 'Transport', group: 'bills', monthlyBudget: 8000, dueDay: 5 });
      await store.put('categories', { id: 'pet', name: 'Pet food', group: 'everyday', monthlyBudget: 6000 });
      await store.put('categories', { id: 'paycat', name: 'Pay', group: 'income', monthlyBudget: 0 });
      // Their own rule for a text Ledger also has, pointing somewhere else.
      await store.put('rules', { id: 'r1', match: 'freshco', categoryId: 'pet' });
      await store.put('rules', { id: 'r2', match: 'Shell', categoryId: 'tr' });
      await store.put('goals', { id: 'ef', name: 'Emergency Fund', target: 800000, saved: 250000, targetMonth: '2028-06', monthly: 10000 });
      await store.put('goals', { id: 'trip', name: 'Trip', target: 300000, saved: 42000, targetMonth: '2027-08', monthly: 25000, borrowed: { amount: 5000, monthly: 1000, reason: 'Tires', start: '2026-11' } });
      await store.put('accounts', { id: 'chq', name: 'Everyday chequing', kind: 'chequing', openingBalance: 100000, balanceDate: '2026-11-01', last4: '' });
      await store.put('accounts', { id: 'visa', name: 'Visa', kind: 'credit', openingBalance: -50000, balanceDate: '2026-11-01' });
      await store.put('txns', { id: 'mine1', date: '2026-12-01', amount: -150000, payee: 'Maple property', accountId: 'chq', categoryId: 'rent', reviewed: true, note: 'December' });
      await store.put('txns', { id: 'mine2', date: '2026-12-14', amount: -2500, payee: 'Coffee', accountId: 'chq', categoryId: 'gro', reviewed: false });
      await store.setPlan({ monthlyPay: 433333, schedule: { kind: 'biweekly', anchor: '2026-12-19' }, paycheck: 200000 });
      await store.setSettings({ onboarded: true, currency: 'CAD' });
    });
    return store;
  }

  const ALL = { categories: true, rules: true, goals: true, paybacks: true, transactions: true, useLedgerBudgets: true } as const;

  /**
   * Every row and field from `before` is still there with the same value. Allowed: Ledger budgets on
   * the listed categories, an import key on a txn that had none, a pay-back on a goal that had none.
   */
  function expectKept(before: ReturnType<typeof clone<import('../src/core/types').State>>, after: import('../src/core/types').State, budgetIds: string[]) {
    for (const entity of ['categories', 'rules', 'goals', 'accounts', 'txns'] as const) {
      for (const [id, was] of Object.entries(before[entity]) as [string, Row][]) {
        const now = (after[entity] as unknown as Record<string, Row>)[id];
        expect(now, `${entity}.${id} still there`).toBeDefined();
        for (const [f, v] of Object.entries(was)) {
          if (entity === 'categories' && f === 'monthlyBudget' && budgetIds.includes(id)) continue;
          expect(now[f], `${entity}.${id}.${f}`).toEqual(v);
        }
        for (const f of Object.keys(now)) {
          if (f in was) continue;
          const ok = (entity === 'txns' && f === 'importKey') || (entity === 'goals' && f === 'borrowed');
          expect(ok, `${entity}.${id} gained ${f}`).toBe(true);
        }
      }
    }
    expect(after.settings).toEqual(before.settings);
  }

  it('with every option on, none of your categories, rules, goals, accounts, transactions or settings change', async () => {
    const store = await mySetup();
    const before = clone(store.state());
    // Pay stays off when you already set pay, as on the Import screen.
    const p = await planLedgerImport(store.state(), parse(), opts({ ...ALL, pay: false }));
    // Ledger's Bills is split into its separate bills, so it has no budget to compare with yours.
    expect(p.categories.differ.map((d) => d.id).sort()).toEqual(['gro', 'rent']);
    const r = await commitLedgerImport(store, p);
    expect(r.categories + r.rules + r.txns).toBeGreaterThan(0); // it really brought things over
    const after = store.state();
    expectKept(before, after, p.categories.differ.map((d) => d.id));
    // The only budget change is "Use Ledger's budgets where they differ", and only on those.
    expect(after.categories.gro.monthlyBudget).toBe(45000);
    expect(after.categories.tr).toEqual(before.categories.tr); // group stays bills, budget stays
    expect(after.categories.pet).toEqual(before.categories.pet);
    // Your rule still sends freshco to Pet food; no second freshco rule.
    expect(Object.values(after.rules).filter((x) => x.match.toLowerCase() === 'freshco')).toEqual([before.rules.r1]);
    expect(Object.values(after.rules).filter((x) => x.match.toLowerCase() === 'shell')).toEqual([before.rules.r2]);
    // Your goal keeps its saved amount, target and month; your pay-back on Trip is not replaced.
    expect(after.goals.ef).toMatchObject({ saved: 250000, target: 800000, targetMonth: '2028-06', monthly: 10000 });
    expect(after.goals.trip).toEqual(before.goals.trip);
    expect(Object.values(after.goals).filter((g) => g.name.toLowerCase() === 'emergency fund')).toHaveLength(1);
    // Your accounts keep their balances; your typed txn only gains an import key.
    expect(after.accounts).toMatchObject(before.accounts);
    expect(Object.keys(after.accounts).sort()).toEqual(['chq', 'visa']);
    expect(after.txns.mine1).toMatchObject(before.txns.mine1);
    expect(after.plan).toEqual(before.plan);
    store.close();
  });

  it('without the budgets toggle, not even budgets change', async () => {
    const store = await mySetup();
    const before = clone(store.state());
    await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), opts({ ...ALL, useLedgerBudgets: false, pay: false })));
    expectKept(before, store.state(), []);
    store.close();
  });

  it('a pay-back only goes onto your goal when it has none, and nothing else on it changes', async () => {
    const store = await mySetup();
    const before = clone(store.state());
    await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), opts({ ...ALL, pay: false })));
    const ef = store.state().goals.ef;
    expect(ef.borrowed).toMatchObject({ amount: 90000, reason: 'Car repair' });
    const { borrowed: _b, ...rest } = ef;
    expect(rest).toEqual(before.goals.ef);
    store.close();
  });

  it('your pay is only replaced when you choose it, and then nothing else changes', async () => {
    const store = await mySetup();
    const before = clone(store.state());
    await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), opts({ ...ALL, useLedgerBudgets: false })));
    expect(store.state().plan).toEqual(before.plan); // pay option left at its default (off)
    await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), opts({ ...ALL, useLedgerBudgets: false, pay: true })));
    expect(store.state().plan).toMatchObject({ schedule: { kind: 'biweekly', anchor: '2026-12-26' }, paycheck: 165000 });
    expectKept(before, store.state(), []);
    store.close();
  });

  it('nothing is deleted, and committing twice (or planning again) is a no-op', async () => {
    const store = await mySetup();
    const o = opts({ ...ALL, pay: true });
    const p = await planLedgerImport(store.state(), parse(), o);
    await commitLedgerImport(store, p);
    const snap = JSON.stringify(store.state());
    const ops = store.opCount();
    const zero = { categories: 0, budgets: 0, rules: 0, goals: 0, accounts: 0, txns: 0, matched: 0, pay: false, filled: 0, guessed: 0 };
    expect(await commitLedgerImport(store, p)).toEqual(zero);
    expect(await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), o))).toEqual(zero);
    expect(JSON.stringify(store.state())).toBe(snap);
    expect(store.opCount()).toBe(ops);
    // No op the import wrote deletes anything.
    expect((await store.exportAll()).some((op) => op.value.deleted === true)).toBe(false);
    store.close();
  });

  it('your setup survives closing and reopening after the import', async () => {
    const name = dbName();
    const store = await openStore({ dbName: name });
    await store.put('categories', { id: 'gro', name: 'Groceries', group: 'everyday', monthlyBudget: 30000 });
    await store.put('goals', { id: 'ef', name: 'Emergency fund', target: 800000, saved: 250000, targetMonth: '2028-06', monthly: 10000 });
    await commitLedgerImport(store, await planLedgerImport(store.state(), parse(), opts({ ...ALL, useLedgerBudgets: false })));
    const snap = JSON.stringify(store.state());
    store.close();
    const again = await openStore({ dbName: name });
    expect(JSON.stringify(again.state())).toBe(snap);
    expect(again.state().categories.gro.monthlyBudget).toBe(30000);
    expect(again.state().goals.ef.saved).toBe(250000);
    again.close();
  });
});

describe('review fixes', () => {
  const T = (id: string, d: string, desc: string, amt: number, a = 'bk-4821') => ({ id, a, d, desc, sub: '', amt });

  it('a rule with an e-transfer name, a code or a postal code is never stored or synced', async () => {
    const rules = [
      { text: 'e-transfer to robert brown|freshco', kind: 'spend', cat: 'Groceries' },
      { text: 'interac e-transfer jane doe', kind: 'spend', cat: 'Eating out & delivery' },
      { text: 'b3h zz9 market|b3h 4r2 market', kind: 'spend', cat: 'Groceries' },
    ];
    const txns = [
      T('a', '2026-12-01', 'Interac e-Transfer to ROBERT BROWN', -30),
      T('b', '2026-12-02', 'FRESHCO', -20),
      T('c', '2026-12-03', 'Interac e-Transfer JANE DOE', -15),
    ];
    const store = await openStore({ dbName: dbName() });
    const p = await planLedgerImport(store.state(), parse({ rules, txns, overrides: {} }), opts({ transactions: true }));
    expect(p.rules.create.map((r) => r.match)).toEqual(['freshco']);
    const why = Object.fromEntries(p.rules.dropped.map((d) => [d.what, d.why]));
    expect(why['"e-transfer to robert brown"']).toMatch(/name or code/);
    expect(why['"interac e-transfer jane doe"']).toMatch(/name or code/);
    await commitLedgerImport(store, p);
    const ops = JSON.stringify(await store.exportAll());
    expect(ops).not.toMatch(/robert|brown|jane|doe|4r2/i);
    store.close();
  });

  it('the same rule text in two categories: the first wins, later copies go quietly', async () => {
    const d = parse({
      rules: [{ text: 'pizza', kind: 'spend', cat: 'Eating out & delivery' }, { text: 'Pizza', kind: 'spend', cat: 'Groceries' }],
      txns: [T('a', '2026-12-01', 'PIZZA PLACE', -18)],
      overrides: {},
    });
    const p = await planLedgerImport(emptyState(), d, opts());
    expect(p.rules.create).toHaveLength(1);
    expect(p.rules.create[0].categoryId).toBe(byName(p.categories.create, 'Eating out & delivery')!.id);
    expect(p.rules.dropped).toEqual([]);
  });

  it("transfer and pay rules the built-in rules already cover aren't listed as staying behind", async () => {
    const d = parse({
      rules: [
        { text: 'mb-transfer|credit card payment', kind: 'transfer', cat: 'Savings transfer', acct: 'bank' },
        { text: 'gym club', kind: 'spend', cat: 'Transport' },
      ],
      txns: [T('a', '2026-12-01', 'GROCER', -5)],
      overrides: {},
    });
    const p = await planLedgerImport(emptyState(), d, opts());
    expect(p.rules.dropped.map((x) => x.what)).toEqual(['"gym club"']);
    const behind = p.staysBehind.map((x) => x.what).join(' | ');
    expect(behind).not.toMatch(/mb-transfer|credit card payment|colours|layout|Net worth/i);
  });

  it('with no pay set in Ledger, pay is worked out from its Pay deposits, as Ledger did', () => {
    const pays = ['2026-10-02', '2026-10-16', '2026-10-30', '2026-11-13', '2026-11-27', '2026-12-11'].map((d, i) => T(`p${i}`, d, 'PAYROLL DEPOSIT', i === 5 ? 1700 : 1600));
    const d = parse({ cashflow: { payAmount: 0, nextPayday: '', bills: [] }, txns: [...pays, T('x', '2026-12-15', 'FRESHCO', -10)], overrides: {} });
    const p = ledgerPay(d)!;
    expect(p.guessed).toBe(true);
    expect(p.schedule).toEqual({ kind: 'biweekly', anchor: '2026-12-11' });
    expect(p.paycheck).toBe(160000); // Ledger's median of the last 4 (upper middle)
    // Settings in Ledger win over a guess.
    expect(ledgerPay(parse())!.guessed).toBe(false);
    // Too few, or stopped long ago: no guess.
    expect(ledgerPay(parse({ cashflow: {}, txns: pays.slice(0, 2), overrides: {} }))).toBeNull();
    expect(ledgerPay(parse({ cashflow: {}, txns: [...pays, T('y', '2027-03-01', 'FRESHCO', -10)], overrides: {} }))).toBeNull();
  });

  it('short rule words only match whole words here, not inside other words', async () => {
    expect(ruleTextMatches('bus', 'metro bus pass', 'metro bus pass')).toBe(true);
    expect(ruleTextMatches('bus', 'business lunch', 'business lunch')).toBe(false);
    // A store number glued on is still a boundary; a letter glued on is not.
    expect(ruleTextMatches('esso', 'esso1234 toronto', 'toronto')).toBe(true);
    expect(ruleTextMatches('iga', 'iga8012', '')).toBe(true);
    expect(ruleTextMatches('uber', 'uber* eats', 'uber eats')).toBe(true);
    expect(ruleTextMatches('7', 'store 7a', 'store')).toBe(true);
    expect(ruleTextMatches('7', 'store 17', 'store')).toBe(false);
    expect(ruleTextMatches('uber', 'ubereats', 'ubereats')).toBe(false);
    expect(ruleTextMatches('grocer', 'corner grocery', 'corner grocery')).toBe(true);
    const s = world({ categories: [{ id: 'tr', name: 'Transport', group: 'everyday' }] });
    s.rules.r = { id: 'r', match: 'Bus', categoryId: 'tr' };
    expect(matchingRule(s, 'BUSINESS DEPOT')).toBeNull();
    expect(matchingRule(s, 'CITY BUS #12')!.id).toBe('r');
  });
});

describe('a crafted Ledger backup', () => {
  it('plans quickly even with thousands of rule texts and payments', async () => {
    const word = (i: number) => `shop${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}x`;
    const rules = Array.from({ length: 2000 }, (_, i) => ({
      id: `r${i}`, text: Array.from({ length: 100 }, (_, j) => word(i * 100 + j)).join('|'), kind: 'spend', cat: 'Groceries',
      acct: 'any', dir: 'any', min: null, max: null, dow: null, oneoff: null,
    }));
    const txns = Array.from({ length: 5000 }, (_, i) => ({ id: `x${i}`, a: 'bk-4821', d: '2026-12-01', desc: `FAKE STORE ${word(i)}`, sub: '', amt: -1, bal: null }));
    const d = parse({ rules, txns });
    const t0 = Date.now();
    const p = await planLedgerImport(emptyState(), d, opts());
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(p.rules.dropped.some((x) => x.why === 'too many to check')).toBe(true);
  }, 20000);
});
