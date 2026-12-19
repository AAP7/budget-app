<script lang="ts">
  import Keypad from '../components/Keypad.svelte';
  import { isISODate } from '../../core/dates';
  import { app, store } from '../session.svelte';
  import { router, go, href, backPath } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, dollars, date } from '../lib/fmt';
  import { guessCategory, ruleOfferAfterEdit } from '../../core/rules';
  import { activeCategories, resolveCategory, monthSummary, accountBalances } from '../../core/money';
  import { randomId } from '../../core/ids';
  import { guardTyped } from '../../core/privacy';
  import { loadPrivacyWords } from '../lib/privacyWords';
  import { defaultSpendAccount, recentPayees as recentPayeesOf } from '../../core/quicklog';
  import type { Rule, Txn } from '../../core/types';

  // Typed text is guarded too: no card/account/phone numbers, emails or the owner's words are saved.
  let ownerWords: string[] = [];
  loadPrivacyWords(store()).then((w) => (ownerWords = w)).catch(() => {});

  const q = router.current.query;
  // #/txn/:id edits a saved txn with this same sheet (from the month screen); #/add makes a new one.
  const editId = router.current.name === 'txn' ? router.current.param : null;
  const orig: Txn | null = editId && app.state.txns[editId] && !app.state.txns[editId].deleted ? { ...app.state.txns[editId] } : null;
  const editing = editId !== null;
  const back = backPath(q.get('back'), editing ? '/month' : '/');

  let cents = $state(orig ? Math.abs(orig.amount) : Math.max(0, parseInt(q.get('amount') ?? '0', 10) || 0));
  let kind = $state<'spent' | 'got'>(orig && orig.amount > 0 ? 'got' : 'spent');
  let payee = $state(orig?.payee ?? q.get('payee') ?? '');
  let typing = $state(false);
  let categoryId = $state<string | null>(orig ? (resolveCategory(app.state, orig.categoryId)?.id ?? null) : null);
  // A saved txn keeps its category until the person picks another (or changes who it was).
  let catTouched = $state(!!orig);
  let pickingCat = $state(false);
  /** A split txn stays split until a category is picked, or the amount changes. */
  let keepSplit = $state(!!orig?.splits?.length);
  let txnDate = $state(orig?.date ?? app.today);
  let editingDate = $state(false);
  let note = $state(orig?.note ?? '');
  let editingNote = $state(false);
  let busy = $state(false);

  const accounts = $derived(accountBalances(app.state).map((a) => a.account));
  let accountId = $state(orig?.accountId ?? '');
  $effect(() => {
    // Default: the account used most recently for spending, else the first.
    // An edited transaction keeps its own account, even one that's gone.
    if (editing && accountId === orig?.accountId) return;
    if (!accountId || !app.state.accounts[accountId]) accountId = defaultSpendAccount(app.state) ?? '';
  });
  const acct = $derived(app.state.accounts[accountId]);

  // Recent payees, most recent first, for this direction of money.
  const recentPayees = $derived(recentPayeesOf(app.state, kind));

  const guess = $derived(payee.trim() ? guessCategory(app.state, payee) : null);
  $effect(() => {
    if (!catTouched) categoryId = guess?.categoryId ?? null;
  });
  const cat = $derived(resolveCategory(app.state, categoryId));
  const catChoices = $derived(
    activeCategories(app.state).filter(
      (c) =>
        c.id === categoryId ||
        (kind === 'spent'
          ? c.group === 'everyday' || c.group === 'bills' || c.group === 'savings' || (editing && c.group === 'transfer')
          : c.group === 'income' || c.group === 'transfer' || c.group === 'savings'),
    ),
  );

  const m = $derived(monthSummary(app.state, app.today));
  const afterText = $derived.by(() => {
    if (!cents || editing) return '';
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

  async function saveEdit() {
    if (!orig || !cents || !accountId) return;
    busy = true;
    try {
      const amount = kind === 'spent' ? -cents : cents;
      const split = keepSplit && amount === orig.amount;
      const next: Record<string, unknown> = {
        date: txnDate,
        amount,
        accountId,
        // A split that no longer fits goes to its biggest part's category, unless one was picked.
        categoryId: split || !keepSplit ? categoryId : biggestSplit(orig),
        splits: split ? orig.splits : null,
        payee: payee.trim() === orig.payee ? orig.payee : guardTyped(payee, ownerWords) || orig.payee,
        note: note.trim() === (orig.note ?? '').trim() ? (orig.note ?? null) : guardTyped(note, ownerWords) || null,
        reviewed: true,
      };
      const changed = Object.keys(next).filter((k) => JSON.stringify(next[k] ?? null) !== JSON.stringify((orig as unknown as Record<string, unknown>)[k] ?? null));
      if (changed.length) {
        const s = store();
        const patch = Object.fromEntries(changed.map((k) => [k, next[k]]));
        const before = Object.fromEntries(changed.map((k) => [k, (orig as unknown as Record<string, unknown>)[k] ?? null]));
        await s.patch('txns', orig.id, patch);
        const undo = async () => { await s.patch('txns', orig.id, before); };
        // Changed the category by hand: offer "Always do this?" as Review does.
        if (changed.includes('categoryId')) {
          const after = { payee: next.payee as string, categoryId: next.categoryId as string | null, splits: next.splits as Txn['splits'] };
          const rule = ruleOfferAfterEdit(app.state, orig, after, ownerWords);
          if (rule) {
            offer = { rule, payee: after.payee, catName: resolveCategory(app.state, rule.categoryId)?.name ?? '', undo };
            return;
          }
        }
        toast.show('Saved.', { label: 'Undo', run: undo });
      }
      go(back);
    } finally {
      busy = false;
    }
  }

  // "Always do this?" after changing a category, the same offer Review makes.
  let offer = $state<{ rule: Rule; payee: string; catName: string; undo: () => Promise<void> } | null>(null);

  function noThanks() {
    if (!offer) return;
    toast.show('Saved.', { label: 'Undo', run: offer.undo });
    offer = null;
    go(back);
  }

  async function saveRule() {
    if (!offer) return;
    const r = offer.rule;
    await store().put('rules', { id: r.id, match: r.match, categoryId: r.categoryId });
    toast.show(`Done. ${offer.payee} will go in ${offer.catName} from now on.`);
    offer = null;
    go(back);
  }

  function biggestSplit(t: Txn): string | null {
    const parts = [...(t.splits ?? [])].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    return resolveCategory(app.state, parts[0]?.categoryId)?.id ?? null;
  }

  async function remove() {
    if (!orig) return;
    busy = true;
    try {
      const s = store();
      await s.remove('txns', orig.id);
      toast.show(`Deleted ${orig.payee || 'it'}.`, { label: 'Undo', run: () => s.patch('txns', orig.id, { deleted: false }) });
      go(back);
    } finally {
      busy = false;
    }
  }

  async function save() {
    if (editing) return saveEdit();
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
  const maxDate = orig && orig.date > app.today ? orig.date : app.today;
  const splitCount = orig?.splits?.length ?? 0;
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') (offer ? noThanks() : go(back)); }} />

<div class="sheet">
    <div class="top">
      {#if offer}
        <button type="button" class="cancel link-btn" onclick={noThanks}>Done</button>
      {:else}
        <a href={href(back)} class="cancel">Cancel</a>
      {/if}
      <h1 class="title">{offer ? 'Saved' : editing ? 'Edit transaction' : 'New transaction'}</h1>
      <span aria-hidden="true"></span>
    </div>
    {#if editing && !orig}
      <p class="small muted gone">This transaction isn't here any more. It may have been deleted.</p>
    {:else if offer}
      <section class="notice offer" aria-live="polite">
        <span>Always put <b>{offer.payee}</b> in <b>{offer.catName}</b>?</span>
        <div class="offer-btns">
          <button type="button" class="btn sm" onclick={noThanks}>No thanks</button>
          <button type="button" class="btn blue sm" onclick={saveRule}>Always do this</button>
        </div>
      </section>
    {:else}
    <div role="group" aria-label="Type" class="seg">
      <button type="button" aria-pressed={kind === 'spent'} onclick={() => { kind = 'spent'; catTouched = false; }}>Spent</button>
      <button type="button" aria-pressed={kind === 'got'} onclick={() => { kind = 'got'; catTouched = false; }}>Got money</button>
    </div>

    <div class="amount display num" class:long={amountText.length > 10} class:longer={amountText.length > 12} aria-live="polite" aria-label="Amount {amountText}">{amountText}</div>

    <button type="button" class="catline" aria-expanded={pickingCat} onclick={() => (pickingCat = !pickingCat)}>
      {#if keepSplit}
        Split across {splitCount} categories
      {:else if cat}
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
            onclick={() => { categoryId = c.id; catTouched = true; keepSplit = false; pickingCat = false; }}>{c.name}</button>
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
        <input id="d" type="date" class="input small-in" bind:value={txnDate} max={maxDate} onchange={() => (editingDate = false)} onblur={() => (editingDate = false)} />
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

    <Keypad bind:cents replaceFirst={editing} />

    <div class="actions">
      {#if editing}
        <button type="button" class="check danger" onclick={remove} disabled={busy} aria-label="Delete transaction">Delete</button>
      {:else if kind === 'spent'}
        <a href={checkHref} class="check" aria-disabled={!cents} tabindex={cents ? undefined : -1}>Just check</a>
      {/if}
      <button type="button" class="save" onclick={save} disabled={busy || !cents || !accountId || !isISODate(txnDate)}>
        {editing ? 'Save' : `Add ${amountText}`}
      </button>
    </div>
    {#if !accounts.length}
      <p class="error small">Add an account in Settings first.</p>
    {/if}
    <div class="after num" aria-live="polite">{afterText}</div>
    {/if}
</div>

<style>
  .sheet {
    background: var(--bg); padding: calc(8px + env(safe-area-inset-top)) 16px calc(20px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 12px; min-height: 100vh; min-height: 100dvh;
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
  .check.danger { background: none; color: var(--red); border-color: color-mix(in srgb, var(--red) 35%, transparent); }
  .gone { padding: 12px 0; }
  .offer { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }
  .offer-btns { display: flex; gap: 8px; justify-content: flex-end; }
  .save { flex: 1; height: 54px; border: 0; border-radius: 14px; background: var(--blue-bg); color: #fff; font-size: 17px; font-weight: 600; }
  .after { text-align: center; font-size: 13px; color: var(--muted2); min-height: 18px; }
</style>
