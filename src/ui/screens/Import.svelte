<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import { app, store } from '../session.svelte';
  import { go } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, date } from '../lib/fmt';
  import { setImportInfo } from '../lib/importInfo';
  import { loadPrivacyWords, savePrivacyWords, parseWordsInput } from '../lib/privacyWords';
  import { accountBalances } from '../../core/money';
  import {
    orientCardRows, readBankFile, findColumns, mappingLooksRight, rememberMapping, csvToRows, parseOFXDetailed, toTxns, planImport, commitImport,
    removedText, cleanStoredTxns,
    type CsvMapping, type ImportRow, type ImportPlan, type DateFormat, type RemovedSummary,
  } from '../../core/import';
  import { SheetFileError } from '../../core/xlsx';

  const accounts = $derived(accountBalances(app.state).map((a) => a.account));
  let accountId = $state('');
  $effect(() => {
    if (!accountId && accounts.length) accountId = accounts[0].id;
  });

  /** The owner's words to always remove (this device only, encrypted). */
  let ownerWords = $state.raw<string[]>([]);
  let wordsText = $state('');
  let wordsMsg = $state('');
  loadPrivacyWords(store()).then((w) => { ownerWords = w; wordsText = w.join(', '); if (ofxText) parseOfx(); }).catch(() => {});

  async function saveWords() {
    wordsMsg = '';
    try {
      ownerWords = await savePrivacyWords(store(), parseWordsInput(wordsText));
      wordsText = ownerWords.join(', ');
      if (ofxText) parseOfx();
      plan = null;
      const n = ownerWords.length ? await cleanStoredTxns(store(), ownerWords) : 0;
      wordsMsg = `Saved.${n ? ` Cleaned ${n} saved ${n === 1 ? 'transaction' : 'transactions'}.` : ''}`;
    } catch {
      wordsMsg = "Couldn't save the words.";
    }
  }

  let fileRead = $state(false);
  /** Raw OFX text, kept in memory only while this screen is open, to re-clean if the words change. */
  let ofxText = '';
  let ofxRemoved = $state.raw<RemovedSummary | null>(null);
  let kind = $state<'csv' | 'ofx' | null>(null);
  let table = $state.raw<string[][]>([]);
  let mapping = $state<CsvMapping | null>(null);
  /** The columns came from the mapping saved for this bank's file layout. */
  let usingSaved = $state(false);
  /** Column matching is only shown when the file isn't clear, or the person asks for it. */
  let showColumns = $state(false);
  let ofxRows = $state.raw<ImportRow[]>([]);
  let error = $state('');
  let plan = $state.raw<ImportPlan | null>(null);
  let busy = $state(false);

  const headers = $derived(table[0] ?? []);
  // Column labels for the pickers. Headerless files show a short sample with long numbers masked.
  const mask = (v: string) => v.replace(/\p{Nd}(?:[\s.\-/]?\p{Nd}){3,}/gu, '••••').replace(/\S+@\S+/g, '•••@•••').slice(0, 16);
  const colNames = $derived(headers.map((h, i) => (mapping?.hasHeader ? mask(h) || `Column ${i + 1}` : `Column ${i + 1} (${mask(h)})`)));
  const csv = $derived(kind === 'csv' && mapping ? csvToRows(table, mapping, { ownerWords }) : null);
  // Card CSVs whose signs come the wrong way round are flipped so purchases count as spending.
  const oriented = $derived(
    orientCardRows(kind === 'ofx' ? ofxRows : (csv?.rows ?? []), {
      isCard: kind === 'csv' && app.state.accounts[accountId]?.kind === 'credit',
      signSetByColumn: !!mapping && ((mapping.direction ?? -1) >= 0 || ((mapping.debit ?? -1) >= 0 && (mapping.credit ?? -1) >= 0)),
    }),
  );
  const rows = $derived<ImportRow[]>(oriented.rows);
  const removed = $derived<RemovedSummary | null>(kind === 'ofx' ? ofxRemoved : (csv?.removed ?? null));
  const removedLine = $derived(removed ? removedText(removed) : '');

  function parseOfx() {
    const r = parseOFXDetailed(ofxText, { ownerWords });
    ofxRows = r.rows;
    ofxRemoved = r.removed;
  }
  const amountMode = $derived(mapping && mapping.debit !== undefined && mapping.credit !== undefined ? 'split' : 'single');

  async function pick(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    error = '';
    plan = null;
    kind = null;
    fileRead = false;
    ofxText = '';
    table = [];
    if (!f) return;
    if (f.size > 20 * 1024 * 1024) { error = 'That file is too big for a bank export.'; return; }
    // The file name is never shown or kept: bank file names can hold account numbers.
    // Files are read by content: phones often hand over Excel (.xlsx) even for a saved CSV.
    try {
      const file = await readBankFile(new Uint8Array(await f.arrayBuffer()), f.name);
      (e.target as HTMLInputElement).value = '';
      fileRead = true;
      if (file.kind === 'ofx') {
        ofxText = file.text;
        parseOfx();
        kind = 'ofx';
        if (!ofxRows.length) error = 'No transactions found in that file.';
      } else {
        if (file.table.length < 1) { error = 'That file looks empty.'; return; }
        const found = findColumns(app.state, file);
        table = found.table;
        mapping = found.mapping;
        usingSaved = found.saved;
        showColumns = !mappingLooksRight(found.table, found.mapping, csvToRows(found.table, found.mapping, { ownerWords }));
        // A card file goes to a card account, a bank file to a bank account.
        const isCard = app.state.accounts[accountId]?.kind === 'credit';
        const other = found.layout && accounts.find((a) => (a.kind === 'credit') === (found.layout === 'card'));
        if (other && isCard !== (found.layout === 'card')) accountId = other.id;
        kind = 'csv';
      }
    } catch (err) {
      fileRead = true;
      // Only our own plain messages are shown; never a parser's, which could quote the file.
      error = err instanceof SheetFileError ? err.message : "Couldn't read that file.";
    }
  }

  function setCol(field: 'date' | 'payee' | 'amount' | 'debit' | 'credit' | 'memo' | 'status', v: string) {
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
    } catch {
      error = "Couldn't prepare the import.";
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
      ofxText = '';
      table = [];
    } catch {
      error = "Import failed. Try again; rows that did get saved won't be imported twice.";
    } finally {
      busy = false;
    }
  }
</script>

<div class="screen">
  <TopBar title="Import" back="/settings" />
  <p class="small muted2">Download a CSV, Excel, OFX or QFX file from your bank's website and pick it here. It's read on this device only; nothing is uploaded.</p>
  <p class="small muted2">Only the date, the amount and a cleaned description are kept. Card and account numbers, balances, names in e-transfers, emails, phone numbers and reference codes are taken out before anything is saved.</p>

  <section class="card stack">
    <label class="field"><span>Which account is this file from?</span>
      <select class="input" bind:value={accountId} onchange={() => (plan = null)}>
        {#each accounts as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
      </select>
    </label>
    <label class="field"><span>Bank file</span>
      <input type="file" accept=".csv,.xlsx,.xls,.numbers,.txt,.ofx,.qfx,text/csv,text/plain,application/x-ofx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" onchange={pick} class="file" />
    </label>
    {#if fileRead && kind}<p class="xs muted">File read · {rows.length} {rows.length === 1 ? 'row' : 'rows'}</p>{/if}
  </section>

  <section class="card stack" aria-label="Words to always remove">
    <label class="field"><span>Words to always remove (like your name)</span>
      <input class="input" bind:value={wordsText} placeholder="e.g. your first and last name" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="2000" />
    </label>
    <p class="xs muted">Separate with commas. Case and accents don't matter. Kept on this device only, locked with your PIN.</p>
    <div class="row-end">
      {#if wordsMsg}<span class="xs muted" role="status">{wordsMsg}</span>{/if}
      <button type="button" class="btn sm" onclick={saveWords}>Save words</button>
    </div>
  </section>

  {#if kind === 'csv' && mapping && showColumns}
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
      <label class="field"><span>Extra description (optional)</span>
        <select class="input" value={String(mapping.memo ?? '')} onchange={(e) => setCol('memo', e.currentTarget.value)}>
          <option value="">None</option>
          {#each colNames as n, i}<option value={String(i)}>{n}</option>{/each}
        </select>
      </label>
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
      <p class="xs muted">Columns you don't pick here are never read or saved.</p>
    </section>
  {/if}

  {#if rows.length}
    <section class="card preview" aria-label="Preview">
      <h2 class="h2">Preview</h2>
      <p class="small removed" role="status">
        {#if removedLine}Removed from this file: {removedLine}.{:else}Nothing personal found to remove.{/if}
        {#if oriented.flipped} This card file had purchases as positive amounts, so they were flipped to count as spending.{/if}
        {#if removed?.pending} {removed.pending} pending {removed.pending === 1 ? 'row' : 'rows'} skipped (they'll come in once posted).{/if}
      </p>
      <p class="xs muted">This is exactly what will be saved:</p>
      {#each rows.slice(0, 5) as r, i (i)}
        <div class="p-row">
          <span class="xs muted p-date">{date(r.date)}</span>
          <span class="p-payee">{r.payee}</span>
          <b class="num">{money(r.amount, { cents: 'always' })}</b>
        </div>
      {/each}
      {#if rows.length > 5}<p class="xs muted">and {rows.length - 5} more</p>{/if}
      {#if kind === 'csv' && !showColumns}<button type="button" class="link-btn xs cols-link" onclick={() => (showColumns = true)}>Columns look wrong?</button>{/if}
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
  .removed { padding: 8px 0; }
  .cols-link { align-self: flex-start; }
  .row-end { display: flex; gap: 10px; align-items: center; justify-content: flex-end; }
  .summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; text-align: center; }
  .s { display: flex; flex-direction: column; gap: 2px; }
  .s b { font-family: var(--display); font-size: 24px; }
</style>
