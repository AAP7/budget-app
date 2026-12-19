<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import MoneyField from '../components/MoneyField.svelte';
  import Icon from '../components/Icon.svelte';
  import PayScheduleFields from '../components/PayScheduleFields.svelte';
  import { formFromPlan, planPatchFromForm } from '../lib/payForm';
  import { detectPay, payMatchesPlan, payWords, planFromDetection } from '../../core/autofill';
  import { app, store } from '../session.svelte';
  import { router, href } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, dollars } from '../lib/fmt';
  import { downloadBackup, parseBackup, openBackup, NeedsCode, type BackupFile } from '../lib/backup';
  import { plainError, syncService } from '../lib/sync.svelte';
  import { activeCategories, accountBalances, resolveCategory } from '../../core/money';
  import { normalizeRecoveryCode } from '../../core/crypto';
  import { randomId } from '../../core/ids';
  import type { AccountKind, Category, CategoryGroup } from '../../core/types';

  const section = router.current.query.get('section');

  // ---- plan
  let payForm = $state(formFromPlan(app.state.plan, app.today));
  let payError = $state('');
  async function savePlan(e: SubmitEvent) {
    e.preventDefault();
    const r = planPatchFromForm(payForm, app.today);
    if ('error' in r) { payError = r.error; return; }
    payError = '';
    await store().patch('plan', 'singleton', r.patch);
    payForm = formFromPlan(app.state.plan, app.today);
    toast.show('Pay saved.');
  }
  // What the bank history shows, offered when it differs from the saved pay. Fills the form only.
  const bankPay = $derived(detectPay(app.state, app.today));
  let bankUsed = $state(false);
  const bankHint = $derived(bankPay && !bankUsed && !payMatchesPlan(bankPay, app.state.plan) ? payWords(bankPay, app.state.settings.currency || 'CAD', app.state.settings.locale || 'en-CA') : '');
  function useBankPay() {
    if (!bankPay) return;
    payForm = formFromPlan(planFromDetection(bankPay), app.today);
    bankUsed = true;
  }

  // ---- categories
  const GROUPS: { id: CategoryGroup; label: string }[] = [
    { id: 'everyday', label: 'Everyday' },
    { id: 'bills', label: 'Fixed bills' },
    { id: 'savings', label: 'Savings' },
    { id: 'income', label: 'Income' },
    { id: 'transfer', label: 'Transfers' },
  ];
  let editCat = $state<{ id: string; name: string; group: CategoryGroup; monthlyBudget: number; dueDay: number; isNew: boolean } | null>(null);
  function startEdit(c: Category | null, group: CategoryGroup = 'everyday') {
    editCat = c
      ? { id: c.id, name: c.name, group: c.group, monthlyBudget: c.monthlyBudget, dueDay: c.dueDay ?? 1, isNew: false }
      : { id: randomId(), name: '', group, monthlyBudget: 0, dueDay: 1, isNew: true };
  }
  async function saveCat(e: SubmitEvent) {
    e.preventDefault();
    if (!editCat || !editCat.name.trim()) return;
    const c = editCat;
    const row: Record<string, unknown> = { id: c.id, name: c.name.trim(), group: c.group, monthlyBudget: c.monthlyBudget };
    if (c.group === 'bills') row.dueDay = Math.min(31, Math.max(1, Math.trunc(c.dueDay) || 1));
    await store().put('categories', row as { id: string });
    toast.show(c.isNew ? `Added ${c.name.trim()}.` : 'Saved.');
    editCat = null;
  }
  async function archiveCat() {
    if (!editCat || editCat.isNew) return;
    const id = editCat.id;
    await store().patch('categories', id, { archived: true });
    toast.show(`${editCat.name} hidden. Past transactions keep it.`, { label: 'Undo', run: () => store().patch('categories', id, { archived: false }) });
    editCat = null;
  }

  // ---- rules
  const rules = $derived(Object.values(app.state.rules).sort((a, b) => a.match.localeCompare(b.match)));
  async function removeRule(id: string) {
    const r = app.state.rules[id];
    await store().remove('rules', id);
    toast.show('Rule removed.', { label: 'Undo', run: () => store().put('rules', { ...r, deleted: false }) });
  }

  // ---- accounts
  const accts = $derived(accountBalances(app.state));
  let editAcct = $state<{ id: string; name: string; kind: AccountKind; amount: number; owed: boolean; isNew: boolean } | null>(null);
  function startAcct(id: string | null) {
    const a = id ? accts.find((x) => x.account.id === id) : null;
    editAcct = a
      ? { id: a.account.id, name: a.account.name, kind: a.account.kind, amount: Math.abs(a.balance), owed: a.balance < 0, isNew: false }
      : { id: randomId(), name: '', kind: 'chequing', amount: 0, owed: false, isNew: true };
  }
  async function saveAcct(e: SubmitEvent) {
    e.preventDefault();
    if (!editAcct || !editAcct.name.trim()) return;
    const a = editAcct;
    const current = accts.find((x) => x.account.id === a.id);
    const balance = a.owed ? -a.amount : a.amount;
    const row: Record<string, unknown> = { id: a.id, name: a.name.trim(), kind: a.kind, last4: undefined }; // card digits are never kept
    // A changed balance becomes the new starting point as of today.
    if (a.isNew || !current || current.balance !== balance) {
      row.openingBalance = balance;
      row.balanceDate = app.today;
    }
    await store().put('accounts', row as { id: string });
    toast.show(a.isNew ? `Added ${a.name.trim()}.` : 'Saved.');
    editAcct = null;
  }
  async function archiveAcct() {
    if (!editAcct || editAcct.isNew) return;
    const id = editAcct.id;
    await store().patch('accounts', id, { archived: true });
    toast.show('Account hidden.', { label: 'Undo', run: () => store().patch('accounts', id, { archived: false }) });
    editAcct = null;
  }

  // ---- region
  let currency = $state(app.state.settings.currency);
  let locale = $state(app.state.settings.locale);
  async function saveRegion(e: SubmitEvent) {
    e.preventDefault();
    try {
      new Intl.NumberFormat(locale, { style: 'currency', currency });
    } catch {
      toast.show("That currency or language code isn't recognised.");
      return;
    }
    await store().setSettings({ currency: currency.toUpperCase(), locale });
    toast.show('Saved.');
  }

  // ---- backup / restore
  let restoreFile = $state<BackupFile | null>(null);
  let restoreCode = $state('');
  let restoreNeedsCode = $state(false);
  let restoreError = $state('');
  let restoreConfirm = $state(false);
  async function backupNow() {
    try {
      await downloadBackup(store(), app.key!);
      toast.show('Backup saved.');
    } catch (e) {
      toast.show(plainError(e));
    }
  }
  async function pickRestore(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0];
    restoreError = '';
    restoreNeedsCode = false;
    restoreConfirm = false;
    if (!f) return;
    try {
      restoreFile = parseBackup(await f.text());
    } catch (err) {
      restoreError = plainError(err);
    }
  }
  async function doRestore() {
    if (!restoreFile) return;
    restoreError = '';
    try {
      const ops = await openBackup(restoreFile, app.key!, restoreNeedsCode ? restoreCode : undefined);
      await store().replaceAll(ops);
      // The sync cursors described the old log: start over so changes from other devices
      // since the backup are downloaded again instead of being skipped as already seen.
      await syncService.resetAfterRestore();
      toast.show(`Restored the backup from ${restoreFile.createdAt.slice(0, 10)}.`);
      restoreFile = null;
      restoreConfirm = false;
    } catch (err) {
      if (err instanceof NeedsCode) restoreNeedsCode = true;
      restoreError = plainError(err);
    }
  }

  // ---- wipe
  let wipeStep = $state(0);
  let wipeText = $state('');
</script>

<div class="screen">
  <TopBar title="Settings" />

  <details class="card sec" open={section === 'plan'}>
    <summary class="h2">Pay</summary>
    <form class="stack" onsubmit={savePlan}>
      {#if bankHint}<p class="small muted2 bank-hint">Your bank history shows {bankHint}. <button type="button" class="link-btn small" onclick={useBankPay}>Use it</button></p>{/if}
      <PayScheduleFields bind:form={payForm} today={app.today} />
      <p class="error" role="alert">{payError}</p>
      <button class="btn dark" type="submit">Save pay</button>
    </form>
  </details>

  <details class="card sec" open={section === 'categories'}>
    <summary class="h2">Categories and budgets</summary>
    <div class="stack">
      {#each GROUPS as g}
        {@const cats = activeCategories(app.state, g.id)}
        <div class="grp">
          <div class="grp-head"><h3 class="small muted">{g.label}</h3><button type="button" class="link-btn small" onclick={() => startEdit(null, g.id)}>+ Add</button></div>
          {#each cats as c (c.id)}
            <button type="button" class="row as-btn" onclick={() => startEdit(c)}>
              <span class="grow">{c.name}</span>
              {#if g.id === 'bills' || g.id === 'everyday'}<span class="small muted num">{dollars(c.monthlyBudget)}{g.id === 'bills' ? ` · due ${c.dueDay ?? 1}` : ''}</span>{/if}
              <Icon name="chevron" size={16} stroke="#59616A" />
            </button>
          {:else}
            <p class="xs muted">None</p>
          {/each}
        </div>
      {/each}
    </div>
  </details>

  {#if editCat}
    <form class="card stack" onsubmit={saveCat} aria-label="Edit category">
      <h2 class="h2">{editCat.isNew ? 'New category' : `Edit ${editCat.name}`}</h2>
      <label class="field"><span>Name</span><input class="input" bind:value={editCat.name} maxlength="40" /></label>
      <label class="field"><span>Kind</span>
        <select class="input" bind:value={editCat.group}>
          {#each GROUPS as g}<option value={g.id}>{g.label}</option>{/each}
        </select>
      </label>
      {#if editCat.group === 'everyday' || editCat.group === 'bills'}
        <div class="form-grid">
          <MoneyField bind:cents={editCat.monthlyBudget} label={editCat.group === 'bills' ? 'Usual amount per month' : 'Budget per month'} />
          {#if editCat.group === 'bills'}
            <label class="field"><span>Due day</span><input class="input" type="number" min="1" max="31" bind:value={editCat.dueDay} /></label>
          {/if}
        </div>
      {/if}
      <div class="two">
        <button type="button" class="btn" onclick={() => (editCat = null)}>Cancel</button>
        <button type="submit" class="btn dark">Save</button>
      </div>
      {#if !editCat.isNew}<button type="button" class="btn ghost red" onclick={archiveCat}>Hide this category</button>{/if}
    </form>
  {/if}

  <details class="card sec" open={section === 'accounts'}>
    <summary class="h2">Accounts</summary>
    <div class="stack0">
      {#each accts as a (a.account.id)}
        <button type="button" class="row as-btn" onclick={() => startAcct(a.account.id)}>
          <span class="grow">{a.account.name}</span>
          <span class="small muted num">{money(a.balance)}</span>
          <Icon name="chevron" size={16} stroke="#59616A" />
        </button>
      {/each}
      <button type="button" class="link-btn" onclick={() => startAcct(null)}>+ Add an account</button>
    </div>
  </details>

  {#if editAcct}
    <form class="card stack" onsubmit={saveAcct} aria-label="Edit account">
      <h2 class="h2">{editAcct.isNew ? 'New account' : `Edit ${editAcct.name}`}</h2>
      <label class="field"><span>Name</span><input class="input" bind:value={editAcct.name} maxlength="40" /></label>
      <div class="form-grid">
        <label class="field"><span>Kind</span>
          <select class="input" bind:value={editAcct.kind}>
            <option value="chequing">Chequing</option><option value="savings">Savings</option>
            <option value="credit">Credit card</option><option value="cash">Cash</option>
          </select>
        </label>
      </div>
      <MoneyField bind:cents={editAcct.amount} label={editAcct.owed ? 'You owe today' : 'Balance today'} />
      <label class="check"><input type="checkbox" bind:checked={editAcct.owed} /> This is money I owe (below zero)</label>
      <div class="two">
        <button type="button" class="btn" onclick={() => (editAcct = null)}>Cancel</button>
        <button type="submit" class="btn dark">Save</button>
      </div>
      {#if !editAcct.isNew}<button type="button" class="btn ghost red" onclick={archiveAcct}>Hide this account</button>{/if}
    </form>
  {/if}

  <details class="card sec" open={section === 'rules'}>
    <summary class="h2">Rules</summary>
    <div class="stack0">
      <p class="xs muted">Payees that always go in the same category. Made when you say "Always do this" in Review.</p>
      {#each rules as r (r.id)}
        <div class="row">
          <span class="grow"><span>"{r.match}"</span><span class="xs muted">→ {resolveCategory(app.state, r.categoryId)?.name ?? 'Missing category'}</span></span>
          <button type="button" class="link-btn" onclick={() => removeRule(r.id)} aria-label="Remove rule for {r.match}">Remove</button>
        </div>
      {:else}
        <p class="small muted">No rules yet.</p>
      {/each}
    </div>
  </details>

  <section class="card list">
    <a href={href('/import')} class="row"><span class="grow h2">Import a bank file <span class="muted xs nb">CSV, Excel, OFX</span></span><Icon name="chevron" size={16} stroke="#59616A" /></a>
    <a href={href('/sync')} class="row"><span class="grow h2">Sync and security</span><Icon name="chevron" size={16} stroke="#59616A" /></a>
  </section>

  <details class="card sec" open={section === 'backup'}>
    <summary class="h2">Backup file</summary>
    <div class="stack">
      <p class="small muted2">A single encrypted file with everything. It opens on this device, or anywhere with your Recovery Kit.</p>
      <button type="button" class="btn" onclick={backupNow}>Save a backup file</button>
      <label class="field"><span>Restore from a backup file</span><input type="file" accept=".json,application/json" onchange={pickRestore} class="file" /></label>
      {#if restoreFile}
        {#if syncService.configured}
          <p class="notice amber">
            Restoring replaces what's on this device with the backup from {restoreFile.createdAt.slice(0, 10)}. Sync is on, so
            it brings back anything in the backup that's missing, but it can't undo changes: everything saved in your sync repo
            since then, from this device or your others, comes back on the next sync. To start over from the backup alone,
            turn sync off on every device first.
          </p>
        {:else}
          <p class="notice amber">Restoring replaces everything on this device with the backup from {restoreFile.createdAt.slice(0, 10)}.</p>
        {/if}
        {#if restoreNeedsCode}
          <label class="field"><span>Recovery Kit code for that backup</span>
            <input class="input mono" bind:value={restoreCode} onblur={() => (restoreCode = normalizeRecoveryCode(restoreCode))} autocomplete="off" spellcheck="false" />
          </label>
        {/if}
        {#if !restoreConfirm}
          <button type="button" class="btn danger" onclick={() => (restoreConfirm = true)}>Restore this backup</button>
        {:else}
          <button type="button" class="btn dark" onclick={doRestore}>Yes, replace my data</button>
        {/if}
      {/if}
      <p class="error" role="alert">{restoreError}</p>
    </div>
  </details>

  <details class="card sec" open={section === 'region'}>
    <summary class="h2">Currency and language</summary>
    <form class="stack" onsubmit={saveRegion}>
      <div class="form-grid">
        <label class="field"><span>Currency (e.g. CAD, USD)</span><input class="input" bind:value={currency} maxlength="3" autocapitalize="characters" /></label>
        <label class="field"><span>Language (e.g. en-CA)</span><input class="input" bind:value={locale} maxlength="16" /></label>
      </div>
      <p class="xs muted">Example: {money(123456)}</p>
      <button class="btn dark" type="submit">Save</button>
    </form>
  </details>

  <details class="card sec">
    <summary class="h2 red">Wipe this device</summary>
    <div class="stack">
      <p class="small muted2">Deletes your budget, PIN and sync settings from this device. Other synced devices and your GitHub repo are not touched. Without a backup or sync, this can't be undone.</p>
      {#if wipeStep === 0}
        <button type="button" class="btn danger" onclick={() => (wipeStep = 1)}>Wipe this device…</button>
      {:else}
        <label class="field"><span>Type WIPE to confirm</span><input class="input" bind:value={wipeText} autocomplete="off" /></label>
        <div class="two">
          <button type="button" class="btn" onclick={() => { wipeStep = 0; wipeText = ''; }}>Cancel</button>
          <button type="button" class="btn danger" disabled={wipeText.trim().toUpperCase() !== 'WIPE'} onclick={() => app.wipe()}>Wipe now</button>
        </div>
      {/if}
    </div>
  </details>
</div>

<style>
  .bank-hint { margin: 0; line-height: 1.45; }
  /* Inline link with a full-size tap area that doesn't stretch the line. */
  .bank-hint .link-btn { min-height: 0; padding: 12px 4px; margin: -12px 0; }
  .sec { padding: 0 14px; }
  .sec summary { min-height: 52px; display: flex; align-items: center; cursor: pointer; list-style: none; }
  .sec summary::-webkit-details-marker { display: none; }
  .sec summary::after { content: '▾'; margin-left: auto; color: var(--muted); font-weight: 400; }
  .sec[open] summary::after { content: '▴'; }
  .sec[open] { padding-bottom: 14px; }
  .stack { display: flex; flex-direction: column; gap: 12px; }
  .stack0 { display: flex; flex-direction: column; }
  .grp-head { display: flex; justify-content: space-between; align-items: center; }
  .as-btn { width: 100%; border: 0; border-bottom: 1px solid var(--line2); background: transparent; text-align: left; padding: 0; font-size: 15px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .red { color: var(--red); }
  .h2 .nb { font-weight: 400; margin-left: 4px; }
  .row .grow.h2 { display: block; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .file { min-height: 44px; }
  .check { display: flex; gap: 10px; align-items: center; min-height: 44px; font-size: 14px; }
  .check input { width: 20px; height: 20px; }
</style>
