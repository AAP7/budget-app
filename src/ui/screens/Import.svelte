<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import { app, store } from '../app.svelte';
  import { go } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, date } from '../lib/fmt';
  import { setImportInfo } from '../lib/importInfo';
  import { accountBalances } from '../../core/money';
  import {
    parseCSV, mappingFor, rememberMapping, csvToRows, parseOFX, toTxns, planImport, commitImport,
    type CsvMapping, type ImportRow, type ImportPlan, type DateFormat,
  } from '../../core/import';

  const accounts = $derived(accountBalances(app.state).map((a) => a.account));
  let accountId = $state('');
  $effect(() => {
    if (!accountId && accounts.length) accountId = accounts[0].id;
  });

  let fileName = $state('');
  let kind = $state<'csv' | 'ofx' | null>(null);
  let table = $state.raw<string[][]>([]);
  let mapping = $state<CsvMapping | null>(null);
  /** The columns came from the mapping saved for this bank's file layout. */
  let usingSaved = $state(false);
  let ofxRows = $state.raw<ImportRow[]>([]);
  let error = $state('');
  let plan = $state.raw<ImportPlan | null>(null);
  let busy = $state(false);

  const headers = $derived(table[0] ?? []);
  const colNames = $derived(headers.map((h, i) => (mapping?.hasHeader ? h || `Column ${i + 1}` : `Column ${i + 1} (${h.slice(0, 16)})`)));
  const csv = $derived(kind === 'csv' && mapping ? csvToRows(table, mapping) : null);
  const rows = $derived<ImportRow[]>(kind === 'ofx' ? ofxRows : (csv?.rows ?? []));
  const amountMode = $derived(mapping && mapping.debit !== undefined && mapping.credit !== undefined ? 'split' : 'single');

  async function pick(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    error = '';
    plan = null;
    kind = null;
    if (!f) return;
    if (f.size > 20 * 1024 * 1024) { error = 'That file is too big for a bank export.'; return; }
    fileName = f.name;
    const text = await f.text();
    try {
      if (/\.(ofx|qfx)$/i.test(f.name) || /<OFX>|OFXHEADER/i.test(text.slice(0, 2000))) {
        ofxRows = parseOFX(text);
        kind = 'ofx';
        if (!ofxRows.length) error = 'No transactions found in that file.';
      } else {
        const t = parseCSV(text).filter((r) => r.some((c) => c.trim() !== ''));
        if (t.length < 1) { error = 'That file looks empty.'; return; }
        table = t;
        const found = mappingFor(app.state, t);
        mapping = found.mapping;
        usingSaved = found.saved;
        kind = 'csv';
      }
    } catch (err) {
      error = err instanceof Error ? err.message : "Couldn't read that file.";
    }
  }

  function setCol(field: 'date' | 'payee' | 'amount' | 'debit' | 'credit', v: string) {
    if (!mapping) return;
    mapping = { ...mapping, [field]: v === '' ? undefined : Number(v) };
    plan = null;
    usingSaved = false;
  }
  function setAmountMode(mode: 'single' | 'split') {
    if (!mapping) return;
    plan = null;
    usingSaved = false;
    if (mode === 'single') mapping = { ...mapping, amount: mapping.amount ?? mapping.debit ?? 0, debit: undefined, credit: undefined };
    else mapping = { ...mapping, amount: undefined, debit: mapping.debit ?? mapping.amount ?? 0, credit: mapping.credit ?? 0 };
  }

  async function check() {
    error = '';
    if (!accountId) { error = 'Pick the account this file is from.'; return; }
    if (!rows.length) { error = 'No readable rows. Check the columns above.'; return; }
    busy = true;
    try {
      const txns = await toTxns(rows, accountId);
      plan = planImport(app.state, txns);
    } catch (err) {
      error = err instanceof Error ? err.message : "Couldn't prepare the import.";
    } finally {
      busy = false;
    }
  }

  async function commit() {
    if (!plan) return;
    busy = true;
    try {
      const res = await commitImport(store(), plan);
      if (kind === 'csv' && mapping) {
        // Remember the columns the person confirmed, for the next file from this bank.
        // Never let a failure here undo a successful import.
        await rememberMapping(store(), table, $state.snapshot(mapping) as CsvMapping).catch(() => {});
      }
      const newest = rows.reduce((d, r) => (r.date > d ? r.date : d), '');
      await setImportInfo({ date: newest || app.today, added: res.added, duplicates: plan.duplicates.length, matched: res.merged });
      toast.show(`Imported ${res.added} new${res.merged ? `, matched ${res.merged}` : ''}.`);
      go(res.added ? '/review' : '/');
    } catch (err) {
      error = err instanceof Error ? err.message : 'Import failed.';
    } finally {
      busy = false;
    }
  }
</script>

<div class="screen">
  <TopBar title="Import" back="/settings" />
  <p class="small muted2">Download a CSV, OFX or QFX file from your bank's website and pick it here. It's read on this device only; nothing is uploaded.</p>

  <section class="card stack">
    <label class="field"><span>Which account is this file from?</span>
      <select class="input" bind:value={accountId} onchange={() => (plan = null)}>
        {#each accounts as a (a.id)}<option value={a.id}>{a.name}{a.last4 ? ` ••${a.last4}` : ''}</option>{/each}
      </select>
    </label>
    <label class="field"><span>Bank file</span>
      <input type="file" accept=".csv,.ofx,.qfx,text/csv,application/x-ofx" onchange={pick} class="file" />
    </label>
    {#if fileName && kind}<p class="xs muted">{fileName} · {rows.length} rows read</p>{/if}
  </section>

  {#if kind === 'csv' && mapping}
    <section class="card stack" aria-label="Columns">
      <h2 class="h2">Which column is which?</h2>
      {#if usingSaved}<p class="xs muted">Using the columns you picked last time for this kind of file.</p>{/if}
      <label class="check"><input type="checkbox" checked={mapping.hasHeader} onchange={(e) => { mapping = { ...mapping!, hasHeader: e.currentTarget.checked }; plan = null; }} /> First row is column names</label>
      <div class="form-grid">
        <label class="field"><span>Date</span>
          <select class="input" value={String(mapping.date)} onchange={(e) => setCol('date', e.currentTarget.value)}>
            {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
          </select>
        </label>
        <label class="field"><span>Payee / description</span>
          <select class="input" value={String(mapping.payee)} onchange={(e) => setCol('payee', e.currentTarget.value)}>
            {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
          </select>
        </label>
      </div>
      <div class="chips" role="group" aria-label="Amount columns">
        <button type="button" class="chip" aria-pressed={amountMode === 'single'} onclick={() => setAmountMode('single')}>One amount column</button>
        <button type="button" class="chip" aria-pressed={amountMode === 'split'} onclick={() => setAmountMode('split')}>Money out + money in</button>
      </div>
      {#if amountMode === 'single'}
        <label class="field"><span>Amount</span>
          <select class="input" value={String(mapping.amount ?? '')} onchange={(e) => setCol('amount', e.currentTarget.value)}>
            {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
          </select>
        </label>
      {:else}
        <div class="form-grid">
          <label class="field"><span>Money out</span>
            <select class="input" value={String(mapping.debit ?? '')} onchange={(e) => setCol('debit', e.currentTarget.value)}>
              {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
            </select>
          </label>
          <label class="field"><span>Money in</span>
            <select class="input" value={String(mapping.credit ?? '')} onchange={(e) => setCol('credit', e.currentTarget.value)}>
              {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
            </select>
          </label>
        </div>
      {/if}
      <div class="form-grid">
        <label class="field"><span>Date order</span>
          <select class="input" value={mapping.dateFormat ?? csv?.dateFormat ?? 'mdy'} onchange={(e) => { mapping = { ...mapping!, dateFormat: e.currentTarget.value as DateFormat }; plan = null; }}>
            <option value="ymd">2026-12-17</option><option value="mdy">12/17/2026</option><option value="dmy">17/12/2026</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" checked={!!mapping.negate} onchange={(e) => { mapping = { ...mapping!, negate: e.currentTarget.checked }; plan = null; }} /> Purchases show as positive</label>
      </div>
      {#if csv?.errors.length}
        <p class="notice amber small">{csv.errors.length} {csv.errors.length === 1 ? 'row' : 'rows'} couldn't be read (first: line {csv.errors[0].line}, {csv.errors[0].reason}). They'll be skipped.</p>
      {/if}
    </section>
  {/if}

  {#if rows.length}
    <section class="card preview" aria-label="Preview">
      <h2 class="h2">Preview</h2>
      {#each rows.slice(0, 5) as r, i (i)}
        <div class="p-row">
          <span class="xs muted p-date">{date(r.date)}</span>
          <span class="p-payee">{r.payee}</span>
          <b class="num">{money(r.amount, { cents: 'always' })}</b>
        </div>
      {/each}
      {#if rows.length > 5}<p class="xs muted">and {rows.length - 5} more</p>{/if}
    </section>
  {/if}

  <p class="error" role="alert">{error}</p>

  {#if plan}
    <section class="card summary" aria-live="polite">
      <div class="s"><b class="num">{plan.fresh.length}</b><span class="xs muted">new</span></div>
      <div class="s"><b class="num">{plan.duplicates.length}</b><span class="xs muted">already imported</span></div>
      <div class="s"><b class="num">{plan.matched.length}</b><span class="xs muted">matched to your entries</span></div>
    </section>
    <button type="button" class="btn blue lg" disabled={busy || (!plan.fresh.length && !plan.matched.length)} onclick={commit}>
      {plan.fresh.length || plan.matched.length ? `Import ${plan.fresh.length} new` : 'Nothing new to import'}
    </button>
  {:else if rows.length}
    <button type="button" class="btn dark lg" disabled={busy} onclick={check}>Check for duplicates</button>
  {/if}
</div>

<style>
  .stack { display: flex; flex-direction: column; gap: 12px; }
  .file { min-height: 44px; }
  .check { display: flex; gap: 10px; align-items: center; min-height: 44px; font-size: 14px; }
  .check input { width: 20px; height: 20px; }
  .preview { display: flex; flex-direction: column; }
  .p-row { display: flex; gap: 10px; align-items: center; min-height: 40px; border-top: 1px solid var(--line2); font-size: 14px; }
  .p-date { width: 48px; flex: none; }
  .p-payee { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; text-align: center; }
  .s { display: flex; flex-direction: column; gap: 2px; }
  .s b { font-family: var(--display); font-size: 24px; }
</style>
