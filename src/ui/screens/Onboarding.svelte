<script lang="ts">
  import PinPad from '../components/PinPad.svelte';
  import MoneyField from '../components/MoneyField.svelte';
  import Icon from '../components/Icon.svelte';
  import RecoveryKit from '../components/RecoveryKit.svelte';
  import { app } from '../session.svelte';
  import { go } from '../router.svelte';
  import { createVault, markRecoveryChecked, NEW_PIN_MIN, PIN_MAX } from '../lib/vault';
  import { joinWithRepo, syncService, plainError, guessDeviceName } from '../lib/sync.svelte';
  import { NEW_TOKEN_URL } from '../../core/sync/github';
  import { normalizeRecoveryCode } from '../../core/crypto';
  import { randomId } from '../../core/ids';
  import { addMonths, monthOf } from '../../core/dates';
  import { loadExample } from '../../core/example';
  import type { AccountKind, CategoryGroup } from '../../core/types';

  type Path = 'example' | 'setup' | 'join';
  type Step = 'welcome' | 'pay' | 'bills' | 'everyday' | 'goals' | 'accounts' | 'join' | 'pin' | 'pin2' | 'kit' | 'confirm';

  let path = $state<Path>('setup');
  let step = $state<Step>('welcome');
  let busy = $state(false);
  let error = $state('');

  // ---- setup answers
  let monthlyPay = $state(0);
  let payPreset = $state<'15-31' | '1-15' | 'monthly' | 'custom'>('15-31');
  let customDays = $state('15, 31');
  let bills = $state([
    { name: 'Rent', amount: 0, due: 1 },
    { name: 'Phone', amount: 0, due: 12 },
    { name: 'Hydro', amount: 0, due: 19 },
    { name: 'Internet', amount: 0, due: 22 },
  ]);
  let everyday = $state([
    { name: 'Groceries', amount: 0 },
    { name: 'Eating out', amount: 0 },
    { name: 'Transport', amount: 0 },
    { name: 'Shopping', amount: 0 },
    { name: 'Health', amount: 0 },
    { name: 'Fun', amount: 0 },
  ]);
  let goals = $state<{ name: string; target: number; saved: number; month: string; monthly: number }[]>([
    { name: 'Emergency fund', target: 0, saved: 0, month: addMonths(monthOf(app.today), 12), monthly: 0 },
  ]);
  let accounts = $state<{ name: string; kind: AccountKind; balance: number; owed: boolean }[]>([
    { name: 'Chequing', kind: 'chequing', balance: 0, owed: false },
    { name: 'Savings', kind: 'savings', balance: 0, owed: false },
    { name: 'Credit card', kind: 'credit', balance: 0, owed: true },
  ]);

  // ---- join answers
  let owner = $state('');
  let repo = $state('');
  let token = $state('');
  let joinCode = $state('');
  let joinedKey: CryptoKey | null = null;

  // ---- PIN + kit
  let pin = $state('');
  let firstPin = $state('');
  let code = $state('');
  let confirmGroup = $state(0);
  let confirmText = $state('');

  const SETUP_STEPS: Step[] = ['pay', 'bills', 'everyday', 'goals', 'accounts'];
  const stepNo = $derived(SETUP_STEPS.indexOf(step) + 1);

  function payDays(): number[] {
    if (payPreset === '15-31') return [15, 31];
    if (payPreset === '1-15') return [1, 15];
    if (payPreset === 'monthly') return [parseInt(customDays, 10) || 31].map((d) => Math.min(31, Math.max(1, d)));
    const ds = customDays.split(/[,\s]+/).map((d) => parseInt(d, 10)).filter((d) => d >= 1 && d <= 31);
    return [...new Set(ds)].sort((a, b) => a - b);
  }

  function next() {
    error = '';
    if (step === 'pay') {
      if (monthlyPay <= 0) { error = 'Enter your take-home pay per month.'; return; }
      if (!payDays().length) { error = 'Enter at least one pay day (1–31).'; return; }
    }
    const i = SETUP_STEPS.indexOf(step);
    step = i >= 0 && i < SETUP_STEPS.length - 1 ? SETUP_STEPS[i + 1] : 'pin';
  }
  function prev() {
    error = '';
    const i = SETUP_STEPS.indexOf(step);
    if (step === 'pin') step = path === 'setup' ? 'accounts' : path === 'join' ? 'join' : 'welcome';
    else if (step === 'join' || i === 0) step = 'welcome';
    else step = SETUP_STEPS[i - 1];
  }

  function start(p: Path) {
    path = p;
    error = '';
    step = p === 'setup' ? 'pay' : p === 'join' ? 'join' : 'pin';
  }

  async function checkJoin(ev: SubmitEvent) {
    ev.preventDefault();
    busy = true;
    error = '';
    try {
      joinedKey = await joinWithRepo(owner, repo, token, joinCode);
      code = normalizeRecoveryCode(joinCode);
      step = 'pin';
    } catch (e) {
      error = plainError(e);
    } finally {
      busy = false;
    }
  }

  function onPin(p: string) {
    if (step === 'pin') { firstPin = p; pin = ''; step = 'pin2'; error = ''; return; }
    if (p !== firstPin) { error = "Those PINs don't match. Try again."; pin = ''; firstPin = ''; step = 'pin'; return; }
    void createEverything(p);
  }

  async function writeSetup() {
    const s = app.store!;
    const today = app.today;
    await s.batch(async () => {
      await s.setPlan({ monthlyPay, payDays: payDays() });
      const cat = (name: string, group: CategoryGroup, monthlyBudget: number, dueDay?: number) =>
        s.put('categories', { id: randomId(), name, group, monthlyBudget, ...(dueDay ? { dueDay } : {}) });
      for (const b of bills) if (b.name.trim() && b.amount > 0) await cat(b.name.trim(), 'bills', b.amount, Math.min(31, Math.max(1, b.due || 1)));
      for (const e of everyday) if (e.name.trim()) await cat(e.name.trim(), 'everyday', e.amount);
      await cat('Pay', 'income', 0);
      await cat('To savings', 'savings', 0);
      await cat('Transfer', 'transfer', 0);
      for (const g of goals) {
        if (!g.name.trim() || g.target <= 0) continue;
        await s.put('goals', { id: randomId(), name: g.name.trim(), target: g.target, saved: g.saved, targetMonth: g.month, monthly: g.monthly });
      }
      for (const a of accounts) {
        if (!a.name.trim()) continue;
        const bal = a.kind === 'credit' && a.owed ? -Math.abs(a.balance) : a.balance;
        await s.put('accounts', { id: randomId(), name: a.name.trim(), kind: a.kind, openingBalance: bal, balanceDate: today });
      }
    });
  }

  async function createEverything(p: string) {
    busy = true;
    error = '';
    try {
      const { key, code: c, vault } = await createVault(p, joinedKey ? { key: joinedKey, code } : undefined);
      code = c;
      await app.openWith(key, vault.deviceId);
      try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
      if (path === 'example') await loadExample(app.store!);
      else if (path === 'setup') await writeSetup();
      else {
        await syncService.saveConfig({ owner: owner.trim(), repo: repo.trim(), token: token.trim(), deviceName: guessDeviceName() });
        await syncService.syncNow();
        if (syncService.error) error = syncService.error;
      }
      if (path !== 'join') await app.store!.setSettings({ onboarded: true });
      await app.refreshVault();
      if (path === 'join') {
        await markRecoveryChecked();
        finish();
      } else {
        step = 'kit';
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Something went wrong.';
      pin = '';
      step = 'pin';
    } finally {
      busy = false;
    }
  }

  function toConfirm() {
    const groups = code.split('-').length;
    confirmGroup = 1 + Math.floor(Math.random() * (groups - 1)); // never the first group
    confirmText = '';
    error = '';
    step = 'confirm';
  }

  async function checkConfirm(ev: SubmitEvent) {
    ev.preventDefault();
    const want = code.split('-')[confirmGroup];
    if (normalizeRecoveryCode(confirmText).replace(/-/g, '') !== want) {
      error = "That doesn't match. Look at your copy again, or go back to see the code.";
      return;
    }
    await markRecoveryChecked();
    await app.refreshVault();
    finish();
  }

  function finish() {
    go('/', true);
    app.enter();
  }

  const ordinal = (n: number) => ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth'][n] ?? `#${n + 1}`;
</script>

<main class="screen ob">
  {#if step === 'welcome'}
    <div class="hero">
      <span class="logo"><Icon name="lock" size={28} stroke="#FFFFFF" weight={2.2} /></span>
      <h1 class="display big">A budget that stays yours.</h1>
      <p class="muted2">See what's safe to spend, check before you buy, and know where every paycheck goes. Your data lives on your devices, locked with a key only you hold.</p>
    </div>
    <ul class="points">
      <li><Icon name="tick" size={18} stroke="#1E7A4C" weight={2.4} />No account, no ads, no tracking</li>
      <li><Icon name="tick" size={18} stroke="#1E7A4C" weight={2.4} />Works offline</li>
      <li><Icon name="tick" size={18} stroke="#1E7A4C" weight={2.4} />Optional sync through your own private GitHub repo, encrypted end to end</li>
    </ul>
    <div class="actions">
      <button type="button" class="btn blue lg full" onclick={() => start('setup')}>Set up my budget</button>
      <button type="button" class="btn lg full" onclick={() => start('example')}>Try it with example data</button>
      <button type="button" class="btn ghost full" onclick={() => start('join')}>I already use it on another device</button>
    </div>

  {:else if step === 'pay'}
    {@render header('Your pay', 'What lands in your account after tax. A rough number is fine; you can change it later.')}
    <section class="card stack">
      <MoneyField bind:cents={monthlyPay} label="Take-home pay per month" />
      <fieldset class="stack0">
        <legend class="small muted">When does it arrive?</legend>
        <div class="chips">
          <button type="button" class="chip" aria-pressed={payPreset === '15-31'} onclick={() => (payPreset = '15-31')}>15th and last day</button>
          <button type="button" class="chip" aria-pressed={payPreset === '1-15'} onclick={() => (payPreset = '1-15')}>1st and 15th</button>
          <button type="button" class="chip" aria-pressed={payPreset === 'monthly'} onclick={() => { payPreset = 'monthly'; customDays = '31'; }}>Once a month</button>
          <button type="button" class="chip" aria-pressed={payPreset === 'custom'} onclick={() => (payPreset = 'custom')}>Other days</button>
        </div>
      </fieldset>
      {#if payPreset === 'monthly' || payPreset === 'custom'}
        <label class="field">
          <span>{payPreset === 'monthly' ? 'Day of the month (31 = last day)' : 'Days of the month, separated by commas'}</span>
          <input class="input" inputmode="numeric" bind:value={customDays} />
        </label>
      {/if}
    </section>
    {@render footer()}

  {:else if step === 'bills'}
    {@render header('Fixed bills', 'Things that cost about the same each month. Bills left at $0 are skipped.')}
    <section class="card stack">
      {#each bills as b, i}
        <div class="line bill">
          <label class="field grow"><span>Bill</span><input class="input" bind:value={b.name} /></label>
          <div class="amt"><MoneyField bind:cents={b.amount} label="Per month" /></div>
          <label class="field due"><span>Due day</span><input class="input" type="number" min="1" max="31" inputmode="numeric" bind:value={b.due} /></label>
          <button type="button" class="x" aria-label="Remove {b.name || 'bill'}" onclick={() => bills.splice(i, 1)}>×</button>
        </div>
      {/each}
      <button type="button" class="btn ghost" onclick={() => bills.push({ name: '', amount: 0, due: 1 })}>+ Add a bill</button>
    </section>
    {@render footer()}

  {:else if step === 'everyday'}
    {@render header('Everyday spending', 'A monthly budget for each. Safe to spend is built from these.')}
    <section class="card stack">
      {#each everyday as c, i}
        <div class="line pair">
          <label class="field grow"><span>Category</span><input class="input" bind:value={c.name} /></label>
          <div class="amt"><MoneyField bind:cents={c.amount} label="Per month" /></div>
          <button type="button" class="x" aria-label="Remove {c.name || 'category'}" onclick={() => everyday.splice(i, 1)}>×</button>
        </div>
      {/each}
      <button type="button" class="btn ghost" onclick={() => everyday.push({ name: '', amount: 0 })}>+ Add a category</button>
    </section>
    {@render footer()}

  {:else if step === 'goals'}
    {@render header('Savings goals', 'Optional. Add what you are saving for and how much goes in each month.')}
    {#each goals as g, i}
      <section class="card stack">
        <div class="line">
          <label class="field grow"><span>Goal</span><input class="input" bind:value={g.name} /></label>
          <button type="button" class="x" aria-label="Remove {g.name || 'goal'}" onclick={() => goals.splice(i, 1)}>×</button>
        </div>
        <div class="form-grid">
          <MoneyField bind:cents={g.target} label="Target" />
          <MoneyField bind:cents={g.saved} label="Saved so far" />
          <label class="field"><span>By</span><input class="input" type="month" bind:value={g.month} /></label>
          <MoneyField bind:cents={g.monthly} label="Per month" />
        </div>
      </section>
    {/each}
    <button type="button" class="btn ghost" onclick={() => goals.push({ name: '', target: 0, saved: 0, month: addMonths(monthOf(app.today), 12), monthly: 0 })}>+ Add a goal</button>
    {@render footer()}

  {:else if step === 'accounts'}
    {@render header('Account balances', "What your bank shows today. Imports and entries keep them current.")}
    <section class="card stack">
      {#each accounts as a, i}
        <div class="line pair">
          <label class="field grow"><span>Account</span><input class="input" bind:value={a.name} /></label>
          <div class="amt"><MoneyField bind:cents={a.balance} label={a.kind === 'credit' ? 'You owe' : 'Balance'} /></div>
          <button type="button" class="x" aria-label="Remove {a.name || 'account'}" onclick={() => accounts.splice(i, 1)}>×</button>
        </div>
      {/each}
      <div class="chips">
        <button type="button" class="chip" onclick={() => accounts.push({ name: 'Cash', kind: 'cash', balance: 0, owed: false })}>+ Cash</button>
        <button type="button" class="chip" onclick={() => accounts.push({ name: 'Savings', kind: 'savings', balance: 0, owed: false })}>+ Savings</button>
        <button type="button" class="chip" onclick={() => accounts.push({ name: 'Credit card', kind: 'credit', balance: 0, owed: true })}>+ Credit card</button>
      </div>
    </section>
    {@render footer('Next: lock it')}

  {:else if step === 'join'}
    {@render header('Add this device', 'Use the same repo, a sync key (token) and your Recovery Kit.')}
    <form class="card stack" onsubmit={checkJoin}>
      <div class="form-grid">
        <label class="field"><span>Repo owner</span><input class="input" bind:value={owner} autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
        <label class="field"><span>Repo name</span><input class="input" bind:value={repo} autocomplete="off" autocapitalize="off" spellcheck="false" /></label>
      </div>
      <label class="field"><span>Sync key (GitHub token)</span><input class="input" type="password" bind:value={token} autocomplete="off" spellcheck="false" /></label>
      <p class="xs muted">Make one at <a href={NEW_TOKEN_URL} target="_blank" rel="noopener noreferrer">GitHub's token page</a> for the same repo, with Contents: Read and write.</p>
      <label class="field"><span>Recovery Kit code</span>
        <input class="input mono" bind:value={joinCode} onblur={() => (joinCode = normalizeRecoveryCode(joinCode))} autocomplete="off" autocapitalize="characters" spellcheck="false" />
      </label>
      <p class="error" role="alert">{error}</p>
      <button class="btn dark lg" type="submit" disabled={busy || !owner || !repo || !token || joinCode.length < 20}>{busy ? 'Checking…' : 'Unlock my budget'}</button>
    </form>
    <button type="button" class="btn ghost" onclick={prev}>Back</button>

  {:else if step === 'pin' || step === 'pin2'}
    <div class="center-col">
      <h1 class="h1">{step === 'pin' ? 'Create a PIN' : 'Type it again'}</h1>
      <p class="muted small">{step === 'pin' ? 'At least 8 digits. It unlocks your budget on this device only and never leaves it.' : 'Just to be sure.'}</p>
      <p class="error" role="alert">{error}</p>
      {#if busy}
        <p class="muted" aria-live="polite">Locking your budget with your PIN… this takes a moment on purpose.</p>
      {:else}
        {#key step}<PinPad bind:value={pin} min={NEW_PIN_MIN} max={PIN_MAX} onsubmit={onPin} label={step === 'pin' ? 'New PIN' : 'Confirm PIN'} />{/key}
        <button type="button" class="btn ghost" onclick={prev}>Back</button>
      {/if}
    </div>

  {:else if step === 'kit'}
    {@render header('Your Recovery Kit', 'Write this code on paper and keep it somewhere safe. It is the only way back in if you forget your PIN or lose this device. Nobody, including us, can recover it for you.')}
    <RecoveryKit {code} />
    <div class="notice amber">Don't screenshot it or save it in your email. Paper in a drawer is best.</div>
    <div class="actions">
      <button type="button" class="btn dark lg full" onclick={toConfirm}>I wrote it down</button>
    </div>

  {:else if step === 'confirm'}
    {@render header('Check your copy', `Type the ${ordinal(confirmGroup)} group of 4 characters from your Recovery Kit.`)}
    <form class="card stack" onsubmit={checkConfirm}>
      <label class="field"><span>Group {confirmGroup + 1}</span>
        <input class="input mono big-code" bind:value={confirmText} maxlength="5" autocomplete="off" autocapitalize="characters" spellcheck="false" />
      </label>
      <p class="error" role="alert">{error}</p>
      <button class="btn dark lg" type="submit" disabled={confirmText.trim().length < 4}>Done</button>
    </form>
    <button type="button" class="btn ghost" onclick={() => { step = 'kit'; error = ''; }}>Show the code again</button>
  {/if}
</main>

{#snippet header(title: string, sub: string)}
  <div class="stack0">
    {#if stepNo > 0}<span class="small muted">Step {stepNo} of {SETUP_STEPS.length}</span>{/if}
    <h1 class="h1">{title}</h1>
    <p class="muted2 small">{sub}</p>
  </div>
{/snippet}

{#snippet footer(label = 'Next')}
  <p class="error" role="alert">{error}</p>
  <div class="nav">
    <button type="button" class="btn lg" onclick={prev}>Back</button>
    <button type="button" class="btn dark lg grow" onclick={next}>{label}</button>
  </div>
{/snippet}

<style>
  .ob { gap: 16px; }
  .hero { display: flex; flex-direction: column; gap: 12px; padding-top: 28px; }
  .logo { width: 56px; height: 56px; border-radius: 18px; background: var(--hero); display: flex; align-items: center; justify-content: center; }
  .big { font-size: 34px; line-height: 1.1; }
  .points { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 10px; font-size: 14px; }
  .points li { display: flex; gap: 10px; align-items: flex-start; }
  .actions { margin-top: auto; display: flex; flex-direction: column; gap: 8px; }
  .stack { display: flex; flex-direction: column; gap: 12px; }
  .stack0 { display: flex; flex-direction: column; gap: 6px; border: 0; padding: 0; margin: 0; }
  .line { display: flex; gap: 8px; align-items: flex-end; }
  .grow { flex: 1; min-width: 0; }
  .amt { flex: 0 1 120px; min-width: 96px; }
  .due { width: 76px; flex: none; }
  /* A bill: name and remove on top, amount and due day under it. */
  .line.bill { display: grid; grid-template-columns: minmax(0, 1fr) 76px 44px; grid-template-areas: 'name name x' 'amt due .'; gap: 8px; align-items: end; }
  .line.bill + .line.bill { border-top: 1px solid var(--line2); padding-top: 12px; }
  .line.bill > .grow { grid-area: name; }
  .line.bill > .amt { grid-area: amt; min-width: 0; }
  .line.bill > .due { grid-area: due; width: auto; }
  .line.bill > .x { grid-area: x; }
  /* Narrow phones: name on its own line, amount under it. */
  @media (max-width: 379px) {
    .line.pair { display: grid; grid-template-columns: minmax(0, 1fr) 44px; grid-template-areas: 'name x' 'amt .'; gap: 8px; align-items: end; }
    .line.pair + .line.pair { border-top: 1px solid var(--line2); padding-top: 12px; }
    .line.pair > .grow { grid-area: name; }
    .line.pair > .amt { grid-area: amt; min-width: 0; }
    .line.pair > .x { grid-area: x; }
  }
  .x { width: 44px; height: 48px; border: 0; background: transparent; font-size: 22px; color: var(--muted); flex: none; border-radius: 10px; }
  .nav { display: flex; gap: 8px; margin-top: auto; }
  .nav .grow { flex: 1; }
  .center-col { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px; padding-top: 40px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0.04em; }
  .big-code { font-size: 24px; text-align: center; text-transform: uppercase; }
</style>
