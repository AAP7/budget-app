// Card payments and moves between your own accounts must never count as spending twice,
// and card files with flipped signs must still count purchases as spending.
// All names and numbers below are made up.
import { describe, expect, it } from 'vitest';
import { builtinGuess, guessCategory } from '../src/core/rules';
import { csvToRows, guessMapping, orientCardRows, parseCSV, planImport, toTxns, type ImportRow } from '../src/core/import';
import { monthSummary } from '../src/core/money';
import { world } from './core-helpers';
import type { State, Txn } from '../src/core/types';

const base = () =>
  world({
    monthlyPay: 400000,
    accounts: [
      { id: 'chq', kind: 'chequing' },
      { id: 'sav', kind: 'savings' },
      { id: 'visa', kind: 'credit' },
    ],
    categories: [
      { id: 'food', group: 'everyday', monthlyBudget: 50000 },
      { id: 'xfer', group: 'transfer' },
      { id: 'pay', group: 'income' },
    ],
  });

describe('built-in transfer rules (from Ledger)', () => {
  const s = base();
  const g = (payee: string, acct: string, amount = -100) => guessCategory(s, payee, acct, amount).categoryId;

  it('tags the chequing side of a card payment', () => {
    for (const p of ['CRD. Card Bill Payment', 'Credit Card/Loc pay', 'PC To', 'MB-Cash Advance', 'Visa payment']) expect(g(p, 'chq'), p).toBe('xfer');
  });
  it('tags the card side of the same payment', () => {
    for (const p of ['Payment received', 'Payment - Thank You', 'Paiement - Merci', 'Scotiabank Transit', 'Cash Advance To Chequing'])
      expect(g(p, 'visa', 10000), p).toBe('xfer');
  });
  it('tags moves between your own accounts and investments', () => {
    expect(g('Transfer out', 'chq')).toBe('xfer');
    expect(g('Customer transfer', 'sav', 5000)).toBe('xfer');
    expect(g('Wealthsimple Investments', 'chq')).toBe('xfer');
  });
  it('tags pay only when money comes in', () => {
    expect(g('Payroll Dep Acme', 'chq', 200000)).toBe('pay');
    expect(g('Payroll Dep Acme', 'chq', -500)).toBeNull();
  });
  it('keeps bank-only and card-only wording on its own side', () => {
    expect(g('Payment received', 'chq', 10000)).toBeNull();
    expect(g('CRD. Card Bill Payment', 'visa')).toBeNull();
  });
  it('leaves real spending and e-transfers to people alone', () => {
    for (const p of ['Tim Hortons', 'E-transfer sent', 'Loblaws', 'Paypal Spotify']) expect(g(p, 'chq'), p).toBeNull();
  });
  it('needs the account, and a transfer category to exist', () => {
    expect(guessCategory(s, 'PC To').categoryId).toBeNull();
    const noXfer = base();
    delete noXfer.categories.xfer;
    expect(builtinGuess(noXfer, 'PC To', 'chq', -100)).toBeNull();
  });
  it('your own rules and history win', () => {
    const t = base();
    t.rules.r1 = { id: 'r1', match: 'pc to', categoryId: 'food' } as State['rules'][string];
    expect(guessCategory(t, 'PC To', 'chq', -100).categoryId).toBe('food');
    const h = base();
    h.txns.old = { id: 'old', date: '2026-11-01', amount: -100, payee: 'PC To', accountId: 'chq', categoryId: 'food', reviewed: true } as Txn;
    expect(guessCategory(h, 'PC To', 'chq', -100).categoryId).toBe('food');
  });
  it('says why, and is a guess the person still reviews', () => {
    expect(guessCategory(s, 'PC To', 'chq', -100)).toMatchObject({ source: 'builtin', reason: 'Looks like a credit card payment' });
  });
});

describe('orientCardRows', () => {
  const r = (payee: string, dollars: number): ImportRow => ({ date: '2026-12-05', amount: Math.round(dollars * 100), payee });
  it('flips a card file whose payments are negative', () => {
    const rows = [r('Loblaws', 80), r('Esso', 40), r('Payment - Thank You', -500), r('Payment received', -200)];
    const out = orientCardRows(rows, { isCard: true, signSetByColumn: false });
    expect(out.flipped).toBe(true);
    expect(out.rows.map((x) => x.amount)).toEqual([-8000, -4000, 50000, 20000]);
  });
  it('flips a purchases-only card file that is almost all positive', () => {
    expect(orientCardRows([r('A', 1), r('B', 2), r('C', 3)], { isCard: true, signSetByColumn: false }).flipped).toBe(true);
  });
  it('leaves a card file that is already right', () => {
    const rows = [r('Loblaws', -80), r('Esso', -40), r('Payment - Thank You', 500), r('Payment received', 200)];
    expect(orientCardRows(rows, { isCard: true, signSetByColumn: false })).toEqual({ rows, flipped: false });
  });
  it('never flips bank files, or files whose Debit/Credit column set the sign', () => {
    const rows = [r('A', 1), r('B', 2), r('C', 3)];
    expect(orientCardRows(rows, { isCard: false, signSetByColumn: false }).flipped).toBe(false);
    expect(orientCardRows(rows, { isCard: true, signSetByColumn: true }).flipped).toBe(false);
  });
  it('leaves a mixed file alone rather than guess', () => {
    expect(orientCardRows([r('A', 1), r('B', -2), r('C', 3), r('D', -4)], { isCard: true, signSetByColumn: false }).flipped).toBe(false);
  });
});

describe('no double counting, end to end with Scotiabank-style files', () => {
  const chequingCsv = [
    'Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount,Balance',
    ',2026-12-03,Payroll Dep,ACME LTD,Posted,Credit,2000.00,2500.00',
    ',2026-12-10,PC TO 4537123412341234,,Posted,Debit,300.00,2200.00',
    ',2026-12-11,MB-TRANSFER TO 00012 1234567,,Posted,Debit,100.00,2100.00',
  ].join('\n');
  const cardCsv = [
    'Filter,Date,Description,Sub-description,Status,Type of Transaction,Amount,Associated card number',
    ',2026-12-05,LOBLAWS #1234,TORONTO ON,Posted,Debit,250.00,4537123412341234',
    ',2026-12-06,TIM HORTONS #55,TORONTO ON,Posted,Debit,50.00,4537123412341234',
    ',2026-12-10,PAYMENT FROM - *****12*3456,,Posted,Credit,300.00,4537123412341234',
  ].join('\n');

  async function load(s: State, csv: string, accountId: string) {
    const table = parseCSV(csv);
    const { rows } = csvToRows(table, guessMapping(table[0]));
    const plan = planImport(s, await toTxns(rows, accountId));
    for (const t of plan.fresh) s.txns[t.id] = t;
    return plan.fresh;
  }

  it('reads Scotia Debit/Credit right on both chequing and the card', async () => {
    const s = base();
    const chq = await load(s, chequingCsv, 'chq');
    const card = await load(s, cardCsv, 'visa');
    expect(chq.map((t) => t.amount)).toEqual([200000, -30000, -10000]);
    expect(card.map((t) => t.amount)).toEqual([-25000, -5000, 30000]);
  });

  it('counts the $300 of card purchases once, not again when the card is paid', async () => {
    const s = base();
    await load(s, chequingCsv, 'chq');
    await load(s, cardCsv, 'visa');
    const byPayee = Object.fromEntries(Object.values(s.txns).map((t) => [t.payee + '@' + t.accountId, t.categoryId]));
    expect(byPayee['PC To@chq']).toBe('xfer');
    expect(byPayee['Payment received@visa']).toBe('xfer');
    expect(byPayee['Transfer out@chq']).toBe('xfer');
    expect(byPayee['Payroll Dep Acme@chq'] ?? Object.values(s.txns).find((t) => t.amount === 200000)?.categoryId).toBe('pay');
    // Only the two card purchases (uncategorised, so everyday) are spending: $300, not $600 or $700.
    expect(monthSummary(s, '2026-12-18').everydaySpent).toBe(30000);
  });
});
