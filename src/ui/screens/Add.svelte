<script lang="ts">
  import Keypad from '../components/Keypad.svelte';
  import { app, store } from '../session.svelte';
  import { router, go, href } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, dollars, date } from '../lib/fmt';
  import { guessCategory } from '../../core/rules';
  import { activeCategories, resolveCategory, monthSummary, accountBalances } from '../../core/money';
  import { randomId } from '../../core/ids';
  import { guardTyped } from '../../core/privacy';
  import { loadPrivacyWords } from '../lib/privacyWords';

  // Typed text is guarded too: no card/account/phone numbers, emails or the owner's words are saved.
  let ownerWords: string[] = [];
  loadPrivacyWords(store()).then((w) => (ownerWords = w)).catch(() => {});

  const q = router.current.query;
  let cents = $state(Math.max(0, parseInt(q.get('amount') ?? '0', 10) || 0));
  let kind = $state<'spent' | 'got'>('spent');
  let payee = $state(q.get('payee') ?? '');
  let typing = $state(false);
  let categoryId = $state<string | null>(null);
  let catTouched = $state(false);
  let pickingCat = $state(false);
  let txnDate = $state(app.today);
  let editingDate = $state(false);
  let note = $state('');
  let editingNote = $state(false);
  let busy = $state(false);

  const accounts = $derived(accountBalances(app.state).map((a) => a.account));
  let accountId = $state('');
  $effect(() => {
    if (!accountId || !app.state.accounts[accountId]) {
      // Default: the account used most recently for spending, else the first.
      const recent = Object.values(app.state.txns).filter((t) => t.amount < 0).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
      accountId = (recent && app.state.accounts[recent.accountId] ? recent.accountId : accounts[0]?.id) ?? '';
    }
  });
  const acct = $derived(app.state.accounts[accountId]);

  // Recent payees, most recent first, for this direction of money.
  const recentPayees = $derived.by(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const list = Object.values(app.state.txns)
      .filter((t) => (kind === 'spent' ? t.amount < 0 : t.amount > 0) && t.payee)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    for (const t of list) {
      const k = t.payee.trim().toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t.payee.trim());
      if (out.length >= 4) break;
    }
    return out;
  });

  const guess = $derived(payee.trim() ? guessCategory(app.state, payee) : null);
  $effect(() => {
    if (!catTouched) categoryId = guess?.categoryId ?? null;
  });
  const cat = $derived(resolveCategory(app.state, categoryId));
  const catChoices = $derived(
    activeCategories(app.state).filter((c) =>
      kind === 'spent' ? c.group === 'everyday' || c.group === 'bills' || c.group === 'savings' : c.group === 'income' || c.group === 'transfer' || c.group === 'savings',
    ),
  );

  const m = $derived(monthSummary(app.state, app.today));
  const afterText = $derived.by(() => {
    if (!cents) return '';
    if (kind === 'got') return `${money(cents)} in. It won't change safe to spend.`;
    if (cat && cat.group !== 'everyday') return cat.group === 'bills' ? `Counts toward Fixed bills, not safe to spend.` : '';
    const left = m.safeToSpend - cents;
    return left >= 0
      ? `Safe to spend goes to ${dollars(left)} until ${date(m.monthEnd)}`
      : `That is ${dollars(-left)} more than is safe to spend this month`;
  });

  function pickPayee(p: string) {
    payee = p;
    catTouched = false;
    typing = false;
  }

  async function save() {
    if (!cents || !accountId) return;
    busy = true;
    try {
      const id = randomId();
      const s = store();
      const cleanPayee = guardTyped(payee, ownerWords);
      const cleanNote = guardTyped(note, ownerWords);
      await s.put('txns', {
        id,
        date: txnDate,
        amount: kind === 'spent' ? -cents : cents,
        payee: cleanPayee || (kind === 'spent' ? 'Spending' : 'Money in'),
        accountId,
        categoryId,
        reviewed: true,
        ...(cleanNote ? { note: cleanNote } : {}),
      });
      const msg = kind === 'spent' && acct?.kind === 'credit' ? `Added. Put aside for your ${acct.name} bill.` : 'Added.';
      toast.show(msg, { label: 'Undo', run: () => s.remove('txns', id) });
      go('/');
    } finally {
      busy = false;
    }
  }

  const checkHref = $derived(href(`/afford?${new URLSearchParams({ amount: String(cents), ...(payee.trim() ? { what: payee.trim() } : {}) })}`));
  const amountText = $derived(money(cents, { cents: 'always' }));
  const dateLabel = $derived(txnDate === app.today ? 'Today' : date(txnDate, 'weekdayShort'));
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') go('/'); }} />

<div class="backdrop">
  <!-- The dimmed strip above the sheet closes it, like any phone sheet. -->
  <a href={href('/')} class="scrim-close" aria-label="Close" tabindex="-1"></a>
  <div class="sheet">
    <div class="top">
      <a href={href('/')} class="cancel">Cancel</a>
      <h1 class="title">New transaction</h1>
      <span aria-hidden="true"></span>
    </div>
    <div role="group" aria-label="Type" class="seg">
      <button type="button" aria-pressed={kind === 'spent'} onclick={() => { kind = 'spent'; catTouched = false; }}>Spent</button>
      <button type="button" aria-pressed={kind === 'got'} onclick={() => { kind = 'got'; catTouched = false; }}>Got money</button>
    </div>

    <div class="amount display num" class:long={amountText.length > 10} class:longer={amountText.length > 12} aria-live="polite" aria-label="Amount {amountText}">{amountText}</div>

    <button type="button" class="catline" aria-expanded={pickingCat} onclick={() => (pickingCat = !pickingCat)}>
      {#if cat}
        {cat.name}{#if !catTouched && guess?.categoryId} · <span class="muted">{guess.reason.replace(/^./, (c) => c.toLowerCase())}</span>{/if}
      {:else}
        <span class="pickone">Pick a category</span>
      {/if}
      <span class="muted" aria-hidden="true"> ▾</span>
    </button>

    {#if pickingCat}
      <div class="chips center" role="group" aria-label="Category">
        {#each catChoices as c (c.id)}
          <button type="button" class="chip" aria-pressed={categoryId === c.id}
            onclick={() => { categoryId = c.id; catTouched = true; pickingCat = false; }}>{c.name}</button>
        {/each}
      </div>
    {:else if typing}
      <div class="payee-row">
        <label class="sr-only" for="payee">Who?</label>
        <!-- svelte-ignore a11y_autofocus -->
        <input id="payee" class="input" placeholder={kind === 'spent' ? 'Where did you spend it?' : 'Who paid you?'} bind:value={payee}
          oninput={() => (catTouched = false)} autofocus autocomplete="off" maxlength="80"
          onkeydown={(e) => { if (e.key === 'Enter') typing = false; }} />
        <button type="button" class="btn sm" onclick={() => (typing = false)}>Done</button>
      </div>
    {:else}
      <div class="chips center" role="group" aria-label="Payee">
        {#each recentPayees as p}
          <button type="button" class="chip" aria-pressed={payee.trim().toLowerCase() === p.toLowerCase()} onclick={() => pickPayee(p)}>{p}</button>
        {/each}
        {#if payee.trim() && !recentPayees.some((p) => p.toLowerCase() === payee.trim().toLowerCase())}
          <button type="button" class="chip" aria-pressed="true" onclick={() => (typing = true)}>{payee}</button>
        {/if}
        <button type="button" class="chip more" onclick={() => (typing = true)}>{recentPayees.length ? 'Other…' : 'Who? Type it'}</button>
      </div>
    {/if}

    <div class="meta">
      {#if editingDate}
        <label class="sr-only" for="d">Date</label>
        <input id="d" type="date" class="input small-in" bind:value={txnDate} max={app.today} onchange={() => (editingDate = false)} onblur={() => (editingDate = false)} />
      {:else}
        <button type="button" onclick={() => (editingDate = true)} aria-label="Date: {dateLabel}. Change">{dateLabel}</button>
      {/if}
      <label class="sr-only" for="acct">Account</label>
      <select id="acct" bind:value={accountId}>
        {#each accounts as a (a.id)}
          <option value={a.id}>{a.name}</option>
        {/each}
      </select>
      {#if editingNote}
        <label class="sr-only" for="note">Note</label>
        <input id="note" class="input small-in" bind:value={note} maxlength="200" onblur={() => (editingNote = false)} />
      {:else}
        <button type="button" onclick={() => (editingNote = true)}>{note.trim() ? note : 'Note'}</button>
      {/if}
    </div>

    <Keypad bind:cents />

    <div class="actions">
      {#if kind === 'spent'}
        <a href={checkHref} class="check" aria-disabled={!cents} tabindex={cents ? undefined : -1}>Just check</a>
      {/if}
      <button type="button" class="save" onclick={save} disabled={busy || !cents || !accountId}>
        Add {amountText}
      </button>
    </div>
    {#if !accounts.length}
      <p class="error small">Add an account in Settings first.</p>
    {/if}
    <div class="after num" aria-live="polite">{afterText}</div>
  </div>
</div>

<style>
  .backdrop { background: var(--scrim); min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; }
  .scrim-close { display: block; flex: none; height: calc(64px + env(safe-area-inset-top)); }
  .sheet {
    background: var(--bg); border-radius: 22px 22px 0 0; padding: 8px 16px calc(20px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 12px; min-height: calc(100dvh - 64px - env(safe-area-inset-top));
  }
  .top { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; min-height: 44px; }
  .title { margin: 0; font-size: 17px; font-weight: 600; text-align: center; }
  .cancel { height: 44px; display: flex; align-items: center; font-size: 15px; font-weight: 600; }
  .seg { display: flex; background: var(--line); border-radius: 12px; padding: 3px; }
  .seg button { flex: 1; height: 44px; border: 0; border-radius: 10px; background: transparent; font-size: 14px; color: var(--muted2); }
  .seg button[aria-pressed='true'] { background: var(--card); font-weight: 600; color: var(--ink); }
  .amount { text-align: center; font-size: 56px; line-height: 1.15; padding-top: 6px; white-space: nowrap; }
  .amount.long { font-size: 46px; padding-top: 12px; }
  .amount.longer { font-size: 38px; padding-top: 18px; }
  .chips .chip { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .catline { border: 0; background: none; text-align: center; font-size: 14px; color: var(--muted2); min-height: 44px; }
  .pickone { color: var(--amber-text); font-weight: 600; }
  .center { justify-content: center; }
  .more { color: var(--muted); }
  .payee-row { display: flex; gap: 8px; }
  .meta { display: flex; gap: 8px; font-size: 13px; }
  .meta > button, .meta select, .meta .small-in {
    flex: 1; min-width: 0; height: 44px; border: 0; border-radius: 10px; background: var(--card); font-size: 13px; text-align: center;
    padding: 0 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .meta select { appearance: none; -webkit-appearance: none; text-align-last: center; }
  .actions { display: flex; gap: 8px; }
  .check {
    height: 54px; padding: 0 16px; border-radius: 14px; border: 1px solid var(--blue); display: flex; align-items: center;
    font-size: 15px; font-weight: 600;
  }
  .check[aria-disabled='true'] { opacity: 0.5; pointer-events: none; }
  .save { flex: 1; height: 54px; border: 0; border-radius: 14px; background: var(--blue-bg); color: #fff; font-size: 17px; font-weight: 600; }
  .after { text-align: center; font-size: 13px; color: var(--muted2); min-height: 18px; }
</style>
