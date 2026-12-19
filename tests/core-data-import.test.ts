import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  commitImport,
  csvSignature,
  csvToRows,
  guessMapping,
  keyPayee,
  mappingFits,
  mappingFor,
  parseCSV,
  planImport,
  rememberMapping,
  savedMapping,
  toTxns,
  type ImportRow,
} from '../src/core/import';
import { rowImportKey } from '../src/core/ids';
import { materialize, openStore } from '../src/core/store';
import { formatHlc } from '../src/core/hlc';
import { world } from './core-helpers';

const dbName = () => `imp-data-${Math.random()}`;
const rows: ImportRow[] = [
  { date: '2026-12-15', amount: -685, payee: 'TIM HORTONS #1' },
  { date: '2026-12-16', amount: -8640, payee: 'LOBLAWS' },
  { date: '2026-12-17', amount: -1299, payee: 'NETFLIX.COM' },
];

describe('deleted imports stay deleted', () => {
  it('materialize keeps the importKey of a deleted txn; undelete releases it', () => {
    const add = { hlc: formatHlc(1, 0), device: 'a', entity: 'txns' as const, id: 't', value: { date: '2026-12-01', amount: -5, importKey: 'K' } };
    const del = { hlc: formatHlc(2, 0), device: 'a', entity: 'txns' as const, id: 't', value: { deleted: true } };
    const undel = { hlc: formatHlc(3, 0), device: 'b', entity: 'txns' as const, id: 't', value: { deleted: false } };
    expect(materialize([add]).deletedImportKeys).toEqual({});
    expect(materialize([del, add]).deletedImportKeys).toEqual({ K: ['t'] });
    expect(materialize([undel, del, add]).deletedImportKeys).toEqual({});
    // A deleted manual entry (no importKey) leaves nothing behind.
    expect(materialize([{ ...add, value: { date: '2026-12-01', amount: -5 } }, del]).deletedImportKeys).toEqual({});
  });

  it('re-importing the same file does not bring back a deleted transaction (store, end to end)', async () => {
    const store = await openStore({ dbName: dbName() });
    await commitImport(store, planImport(store.state(), await toTxns(rows, 'visa')));
    const loblaws = Object.values(store.state().txns).find((t) => t.payee === 'LOBLAWS')!;
    await store.remove('txns', loblaws.id);
    expect(store.state().deletedImportKeys).toEqual({ [loblaws.importKey!]: [loblaws.id] });

    const again = planImport(store.state(), await toTxns(rows, 'visa'));
    expect(again.fresh).toHaveLength(0);
    expect(again.duplicates).toHaveLength(3);

    // Survives a reopen and a backup round trip.
    const restored = await openStore({ dbName: dbName() });
    await restored.replaceAll(await store.exportAll());
    expect(planImport(restored.state(), await toTxns(rows, 'visa')).fresh).toHaveLength(0);

    // Undo of the delete: the txn is back and still not imported twice.
    await store.put('txns', { ...loblaws, deleted: false });
    expect(store.state().deletedImportKeys).toEqual({});
    expect(planImport(store.state(), await toTxns(rows, 'visa')).fresh).toHaveLength(0);
    store.close();
    restored.close();
  });

  it('a deleted manual entry that had absorbed a bank row stays deleted too', async () => {
    const store = await openStore({ dbName: dbName() });
    await store.put('txns', { id: 'm', date: '2026-12-16', amount: -8640, payee: 'Loblaws', accountId: 'visa', categoryId: null, reviewed: true });
    const plan = planImport(store.state(), await toTxns(rows, 'visa'));
    expect(plan.matched).toHaveLength(1);
    await commitImport(store, plan);
    await store.remove('txns', 'm');
    const again = planImport(store.state(), await toTxns(rows, 'visa'));
    expect(again.fresh.map((t) => t.payee)).toEqual([]);
    expect(again.matched).toHaveLength(0);
    store.close();
  });

  it('deleted manual entries are never matched', async () => {
    const s = world({ txns: [{ id: 'gone', date: '2026-12-16', amount: -8640, payee: 'Loblaws', accountId: 'visa', deleted: true }] });
    const p = planImport(s, await toTxns(rows, 'visa'));
    expect(p.matched).toHaveLength(0);
    expect(p.fresh).toHaveLength(3);
  });
});

describe('import keys are frozen', () => {
  it('keyPayee keeps the original normalisation, so old files still dedupe', async () => {
    expect(keyPayee('AMAZON.COM*AB12')).toBe('amazon com ab');
    expect(keyPayee('SQ *BLUE BOTTLE')).toBe('sq blue bottle');
    expect(keyPayee('Café Olé Inc.')).toBe('cafe ole');
    const [t] = await toTxns([{ date: '2026-12-17', amount: -1, payee: 'AMAZON.COM*AB12' }], 'visa');
    expect(t.importKey).toBe(await rowImportKey('visa', '2026-12-17', -1, 'amazon com ab', 0));
  });
});

describe('saved CSV column mappings', () => {
  const bankA = 'Posted Date,Payee,Amount\n2026-12-15,Tim Hortons,-6.85\n2026-12-16,Loblaws,-86.40\n';
  // Columns the guesser gets wrong: it can't know "Txn" is the amount.
  const weird = 'When,Who,Txn,Bal\n12/15/2026,Tim,-6.85,100\n12/16/2026,Loblaws,-86.40,13.60\n';

  it('signature: header names for files with a header; row shape for headerless files', () => {
    expect(csvSignature(parseCSV(bankA))).toBe('posted date|payee|amount');
    const h1 = parseCSV('2026-12-15,Tim Hortons,-6.85\n');
    const h2 = parseCSV('2026-11-02,"Loblaws, Inc",-120.00\n');
    expect(csvSignature(h1)).toBe(csvSignature(h2));
    expect(csvSignature(h1)).toMatch(/^headerless:3:/);
    expect(csvSignature(parseCSV('2026-12-15,-6.85,Tim\n'))).not.toBe(csvSignature(h1));
  });

  it('remembers the confirmed mapping in synced settings and reuses it for the next file', async () => {
    const store = await openStore({ dbName: dbName() });
    const table = parseCSV(weird);
    const first = mappingFor(store.state(), table);
    expect(first.saved).toBe(false);
    const fixed = { ...first.mapping, hasHeader: true, date: 0, payee: 1, amount: 2, debit: undefined, credit: undefined, dateFormat: 'mdy' as const };
    await rememberMapping(store, table, fixed);
    // Header words that aren't known column names ("When", "Who") are never saved: only "?".
    expect(store.state().settings.csvMappings).toEqual({ '?|?|txn|bal': { date: 0, payee: 1, amount: 2, hasHeader: true, dateFormat: 'mdy' } });

    // Next month's file from the same bank: different rows, same layout.
    const next = parseCSV('When,Who,Txn,Bal\n01/02/2027,Hydro,-96.00,50\n');
    const again = mappingFor(store.state(), next);
    expect(again.saved).toBe(true);
    expect(csvToRows(next, again.mapping).rows).toEqual([{ date: '2027-01-02', amount: -9600, payee: 'Hydro' }]);

    // Synced: another device sees it after applying the ops.
    const other = await openStore({ dbName: dbName() });
    await other.applyRemote(await store.exportAll());
    expect(mappingFor(other.state(), next).saved).toBe(true);

    // Saving the same mapping again writes nothing.
    const n = store.opCount();
    await rememberMapping(store, next, again.mapping);
    expect(store.opCount()).toBe(n);
    store.close();
    other.close();
  });

  it('ignores a saved mapping that no longer fits the file, and never saves a broken one', async () => {
    const store = await openStore({ dbName: dbName() });
    const table = parseCSV(bankA);
    await store.setSettings({ csvMappings: { [csvSignature(table)]: { date: 0, payee: 1, amount: 9, hasHeader: true } } });
    expect(savedMapping(store.state(), table)).toBeNull();
    expect(mappingFor(store.state(), table)).toEqual({ mapping: guessMapping(table[0]), saved: false });
    const before = store.opCount();
    await rememberMapping(store, table, { date: -1, payee: 1, amount: 2, hasHeader: true });
    expect(store.opCount()).toBe(before);
    store.close();
  });

  it('mappingFits checks every column', () => {
    expect(mappingFits({ date: 0, payee: 1, amount: 2, hasHeader: true }, 3)).toBe(true);
    expect(mappingFits({ date: 0, payee: 1, debit: 2, credit: 3, hasHeader: false }, 4)).toBe(true);
    expect(mappingFits({ date: 0, payee: 1, debit: 2, hasHeader: false }, 4)).toBe(false);
    expect(mappingFits({ date: 0, payee: 1, amount: 2 }, 3)).toBe(false);
    expect(mappingFits({ date: 0.5, payee: 1, amount: 2, hasHeader: true }, 3)).toBe(false);
    expect(mappingFits({ date: 0, payee: 1, amount: 2, hasHeader: true, dateFormat: 'xyz' }, 3)).toBe(false);
    expect(mappingFits(null, 3)).toBe(false);
  });

  it('keeps at most 30 layouts, newest last', async () => {
    const store = await openStore({ dbName: dbName() });
    const layout = (i: number) => ['Date', 'Payee', 'Amount', ...Array(i).fill('Balance')];
    for (let i = 0; i < 32; i++) {
      const table = parseCSV(`${layout(i).join(',')}\n2026-12-15,x,-1${',5'.repeat(i)}\n`);
      await rememberMapping(store, table, guessMapping(table[0]));
    }
    const keys = Object.keys(store.state().settings.csvMappings!);
    expect(keys).toHaveLength(30);
    expect(keys[29]).toBe(layout(31).join('|').toLowerCase());
    expect(keys).not.toContain('date|payee|amount');
    store.close();
  });
});
