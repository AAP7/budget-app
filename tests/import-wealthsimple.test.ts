// Wealthsimple exports (synthetic rows): read with no column matching, no names, no account ids.
import { describe, expect, it } from 'vitest';
import { csvToRows, findColumns, parseCSV } from '../src/core/import';
import { world } from './core-helpers';

const read = (text: string) => {
  const f = findColumns(world({}), { table: parseCSV(text), excel: false, date1904: false });
  return csvToRows(f.table, f.mapping, {});
};

describe('Wealthsimple files', () => {
  it('monthly statement: uses Description, not the short Transaction code, and drops Balance', () => {
    const r = read('date,transaction,description,amount,balance,currency\n2026-11-03,DEP,Deposit from Fake Bank,500.00,1500.00,CAD\n2026-11-15,WD,Withdrawal to Fake Bank,-100.00,1400.00,CAD\n');
    expect(r.rows).toEqual([
      { date: '2026-11-03', amount: 50000, payee: 'Deposit from Fake Bank' },
      { date: '2026-11-15', amount: -10000, payee: 'Withdrawal to Fake Bank' },
    ]);
    expect(r.removed.columns).toContain('balances');
  });

  it('chequing activity: e-transfer names and emails are never read; account numbers dropped', () => {
    const r = read('transaction_date,account_number,account_type,transaction_type,transaction_subtype,status,payee,payee_email,amount,currency,notes\n' +
      '2026-11-03 10:00:00,WK1234ABCD,Chequing,Purchase,Card,completed,FAKE CAFE,,-4.50,CAD,\n' +
      '2026-11-04 09:00:00,WK1234ABCD,Chequing,E-transfer,Incoming,completed,Jane Doe,jane@example.com,50.00,CAD,lunch\n' +
      '2026-11-05 09:00:00,WK1234ABCD,Chequing,Purchase,Card,pending,FAKE SHOP,,-9.00,CAD,\n');
    expect(r.rows).toEqual([
      { date: '2026-11-03', amount: -450, payee: 'Fake Cafe' },
      { date: '2026-11-04', amount: 5000, payee: 'E-transfer received' },
    ]);
    expect(r.removed.pending).toBe(1);
    const more = read('date,type,payee,amount\n2026-11-06,E_TRANSFER,Jane Doe,-20.00\n2026-11-07,P2P,John Roe,-5.00\n2026-11-08,INTERAC,Fake Grocer,-30.00\n');
    expect(more.rows.map((x) => x.payee)).toEqual(['E-transfer sent', 'E-transfer sent', 'Fake Grocer']);
    expect(JSON.stringify(r.rows)).not.toMatch(/jane|doe|WK1234|lunch/i);
    expect(r.removed.columns).toContain('account numbers');
  });

  it('investment activity: reads the net cash amount', () => {
    const r = read('transaction_date,settlement_date,account_id,account_type,activity_type,activity_sub_type,direction,symbol,name,currency,quantity,unit_price,commission,net_cash_amount\n' +
      '2026-11-03,2026-11-03,HQ1234,TFSA,MoneyMovement,EFT,,,,CAD,,,,500.00\n2026-11-05,2026-11-06,HQ1234,TFSA,Trade,BUY,LONG,XEQT,Fake Equity Fund,CAD,10,30.00,0,-300.00\n');
    expect(r.rows.map((x) => [x.date, x.amount])).toEqual([['2026-11-03', 50000], ['2026-11-05', -30000]]);
    expect(JSON.stringify(r.rows)).not.toMatch(/HQ1234/);
  });
});
