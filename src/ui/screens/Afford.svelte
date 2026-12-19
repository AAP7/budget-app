<script lang="ts">
  // "Can I afford it?": the + button's flow. Amount on the keypad (and what, from recent payees),
  // then the answer, then "Log it" records the purchase pre-filled, or "Not now".
  import { tick } from 'svelte';
  import Keypad from '../components/Keypad.svelte';
  import { app, store } from '../session.svelte';
  import { router, go, href } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, dollars, date } from '../lib/fmt';
  import { reminders } from '../lib/reminders.svelte';
  import { affordCheck, type AffordAction, type AffordOption } from '../../core/afford';
  import { borrowedLeft, mainChequing, planBorrow, resolveCategory } from '../../core/money';
  import { randomId } from '../../core/ids';
  import { createSpread } from '../../core/spread';
  import { addMonths, monthOf } from '../../core/dates';
  import { guardTyped } from '../../core/privacy';
  import { purchaseTxn, recentPayees } from '../../core/quicklog';
  import { loadPrivacyWords } from '../lib/privacyWords';

  // Typed text is guarded before it is saved: no card/account/phone numbers, emails or the owner's words.
  let ownerWords: string[] = [];
  loadPrivacyWords(store()).then((w) => (ownerWords = w)).catch(() => {});

  const fromQuery = Math.max(0, parseInt(router.current.query.get('amount') ?? '', 10) || 0);
  let amount = $state(fromQuery);
  let what = $state(router.current.query.get('what') ?? '');
  // "Check again" and "Just check" arrive with an amount, so they go straight to the answer.
  let step = $state<'ask' | 'answer'>(fromQuery > 0 ? 'answer' : 'ask');
  let typing = $state(false);

  const r = $derived(affordCheck(app.state, app.today, amount));
  const chequing = $derived(mainChequing(app.state));
  const payees = $derived(recentPayees(app.state, 'spent'));
  const amountText = $derived(money(amount, { cents: 'always' }));
  const label = $derived(what.trim() || 'This purchase');

  // No option is picked until the person taps one; until then the main button is "Log it".
  let picked = $state<number | null>(null);
  const chosen = $derived<AffordOption | undefined>(picked === null ? undefined : r.options[picked]);
  const remindDate = $derived(r.options.find((o) => o.action === 'remind')?.date);

  function ctaFor(o: AffordOption | undefined): { label: string; action: AffordAction } {
    if (!o || o.action === 'buy') return { label: 'Log it', action: 'buy' };
    switch (o.action) {
      case 'remind': return { label: `Remind me on ${date(o.date!)}`, action: 'remind' };
      case 'goal': return { label: `Start a ${dollars(amount)} goal`, action: 'goal' };
      case 'from-goal': return { label: r.verdict === 'no' ? 'Borrow it and set the pay-back' : `Take it from ${app.state.goals[o.goalId!]?.name ?? 'savings'}`, action: 'from-goal' };
      case 'spread': return { label: `Spread it at ${dollars(o.monthly ?? 0)} a month`, action: 'spread' };
    }
  }
  const cta = $derived(ctaFor(chosen));

  // What "Log it" will record, shown before it is tapped.
  const preview = $derived(purchaseTxn(app.state, { id: 'preview', amount, payee: what, today: app.today }));
  const previewText = $derived.by(() => {
    if (!preview) return '';
    const cat = resolveCategory(app.state, preview.categoryId);
    const acct = app.state.accounts[preview.accountId]?.name ?? '';
    return `${cat ? cat.name : 'No category yet'} · ${acct} · today`;
  });

  const lowestText = $derived.by(() => {
    const l = r.lowest;
    const name = chequing?.account.name ?? 'Chequing';
    if (!l.hasAccount) return 'Add your chequing balance in Settings to see your tightest day.';
    if (l.belowZero) return `Buying today would take ${name.toLowerCase()} below zero on ${date(l.date)} (${dollars(l.balance)}).`;
    return r.verdict === 'easy'
      ? `${name}'s tightest day would be ${dollars(l.balance)} on ${date(l.date)}.`
      : `If you buy it now, ${name.toLowerCase()}'s tightest day is ${dollars(l.balance)} on ${date(l.date)}.`;
  });

  async function show(next: 'ask' | 'answer') {
    step = next;
    picked = null;
    typing = false;
    await tick();
    window.scrollTo(0, 0);
    document.querySelector<HTMLElement>('main h1')?.focus({ preventScroll: true });
  }

  function pickPayee(p: string) {
    what = what.trim().toLowerCase() === p.toLowerCase() ? '' : p;
    typing = false;
  }

  let busy = $state(false);

  async function logIt() {
    const s = store();
    const txn = purchaseTxn(app.state, { id: randomId(), amount, payee: guardTyped(what, ownerWords), today: app.today });
    if (!txn) {
      toast.show('Add an account in Settings first.');
      return;
    }
    await s.put('txns', { ...txn });
    const acct = app.state.accounts[txn.accountId];
    const msg = acct?.kind === 'credit' ? `Logged. Put aside for your ${acct.name} bill.` : 'Logged.';
    toast.show(msg, { label: 'Undo', run: () => s.remove('txns', txn.id) });
    go('/');
  }

  async function remind(d: string) {
    await reminders.add({ date: d, amount, label: guardTyped(label, ownerWords) || 'This purchase' });
    toast.show(`Okay. We'll remind you on ${date(d)}.`);
    go('/');
  }

  async function notNow() {
    if (busy) return;
    if (remindDate && chosen?.action !== 'remind') {
      busy = true;
      try { await remind(remindDate); } finally { busy = false; }
    } else go('/');
  }

  async function act() {
    if (amount <= 0 || busy) return;
    busy = true;
    const s = store();
    const name = guardTyped(what, ownerWords);
    const safeLabel = name || 'This purchase';
    try {
      const o = chosen;
      switch (cta.action) {
        case 'buy':
          await logIt();
          break;
        case 'remind': {
          if (o?.date) await remind(o.date);
          break;
        }
        case 'goal': {
          if (!o) break;
          const id = randomId();
          await s.put('goals', { id, name: name || 'Saving up', target: amount, saved: 0, targetMonth: o.targetMonth!, monthly: o.monthly ?? 0 });
          toast.show(`Started a ${dollars(amount)} goal.`, { label: 'Undo', run: () => s.remove('goals', id) });
          go('/savings');
          break;
        }
        case 'from-goal': {
          const g = o ? app.state.goals[o.goalId!] : undefined;
          if (!o || !g) break;
          const before = { saved: g.saved, monthly: g.monthly, borrowed: g.borrowed ?? null };
          if (r.verdict === 'no') {
            const prev = g.borrowed;
            // Exactly what the option promised (amount still owed + this, start month, monthly).
            const plan = o.borrowed ?? planBorrow(prev, amount, o.monthly ?? 0, monthOf(app.today)).borrowed;
            const running = !!prev && borrowedLeft(prev, monthOf(app.today)) > 0;
            await s.patch('goals', g.id, {
              saved: g.saved - amount,
              borrowed: {
                ...plan,
                reason: running && prev?.reason ? `${prev.reason} and ${safeLabel.toLowerCase()}` : safeLabel.toLowerCase(),
              },
            });
          } else {
            await s.patch('goals', g.id, { saved: g.saved - amount, monthly: g.monthly + (o.monthly ?? 0) });
          }
          toast.show(`Took ${dollars(amount)} from ${g.name}.`, { label: 'Undo', run: () => s.patch('goals', g.id, before) });
          go('/savings');
          break;
        }
        case 'spread': {
          if (!o) break;
          const sp = await createSpread(s, {
            name: name || 'Purchase',
            total: amount,
            months: 3,
            startMonth: addMonths(monthOf(app.today), 1),
            monthly: o.monthly,
            dueDay: Math.min(28, parseInt(app.today.slice(8), 10)),
          });
          toast.show(
            `Added a ${dollars(sp.category.monthlyBudget)} monthly bill until ${date(sp.endMonth, 'month')}.`,
            { label: 'Undo', run: sp.undo },
            8000,
          );
          go('/budget');
          break;
        }
      }
    } finally {
      busy = false;
    }
  }

  function onkey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      if (step === 'answer') void show('ask');
      else go('/');
    } else if (e.key === 'Enter' && step === 'ask' && amount > 0 && !typing) {
      const t = e.target as HTMLElement | null;
      if (t?.tagName === 'BUTTON' || t?.tagName === 'A') return;
      e.preventDefault();
      void show('answer');
    }
  }
</script>

<svelte:window onkeydown={onkey} />

<div class="sheet">
  <div class="top">
    {#if step === 'ask'}
      <a href={href('/')} class="side">Cancel</a>
    {:else}
      <button type="button" class="side" onclick={() => show('ask')}>Back</button>
    {/if}
    <h1 class="title">Can I afford it?</h1>
    {#if step === 'ask'}
      <a href={href('/add')} class="side end">Add entry</a>
    {:else}
      <span aria-hidden="true"></span>
    {/if}
  </div>

  {#if step === 'ask'}
    <div class="amount display num" class:long={amountText.length > 10} class:longer={amountText.length > 12} aria-live="polite" aria-label="Amount {amountText}">{amountText}</div>
    <p class="hint num">Safe to spend right now is {dollars(r.safeBefore)}</p>

    {#if typing}
      <div class="payee-row">
        <label class="sr-only" for="what">What is it?</label>
        <!-- svelte-ignore a11y_autofocus -->
        <input id="what" class="input" placeholder="What is it? (optional)" bind:value={what} autofocus autocomplete="off" maxlength="60"
          onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); typing = false; } }} />
        <button type="button" class="btn sm" onclick={() => (typing = false)}>Done</button>
      </div>
    {:else}
      <div class="chips center" role="group" aria-label="What is it? (optional)">
        {#each payees as p}
          <button type="button" class="chip" aria-pressed={what.trim().toLowerCase() === p.toLowerCase()} onclick={() => pickPayee(p)}>{p}</button>
        {/each}
        {#if what.trim() && !payees.some((p) => p.toLowerCase() === what.trim().toLowerCase())}
          <button type="button" class="chip" aria-pressed="true" onclick={() => (typing = true)}>{what}</button>
        {/if}
        <button type="button" class="chip more" onclick={() => (typing = true)}>{payees.length ? 'Other…' : 'What is it? Type it'}</button>
      </div>
    {/if}

    <Keypad bind:cents={amount} />

    <button type="button" class="btn blue lg full" disabled={!amount} onclick={() => show('answer')}>
      Check {amountText}
    </button>
  {:else}
    <div class="asked">
      <span class="asked-amt display num">{amountText}</span>
      {#if what.trim()}<span class="asked-what">{what.trim()}</span>{/if}
    </div>

    <section aria-live="polite" class="verdict {r.verdict}">
      <div class="v-title">{r.title}</div>
      <div class="v-body num">{r.body}</div>
    </section>

    {#if r.options.length > 1}
      <div class="options" role="group" aria-label="Other ways">
        {#each r.options as o, i}
          <button type="button" class="opt" aria-pressed={i === picked} onclick={() => (picked = picked === i ? null : i)}>
            <span class="opt-top"><span>{o.title}</span><span class="tag">{o.tag}</span></span>
            <span class="opt-body num">{o.body}</span>
          </button>
        {/each}
      </div>
    {/if}

    <p class="lowest num" class:red={r.lowest.belowZero}>{lowestText}</p>

    <div class="end-actions">
      <button type="button" class="btn blue lg full" disabled={busy || (cta.action === 'buy' && !preview)} onclick={act}>
        {cta.action === 'buy' ? `Log it · ${amountText}` : cta.label}
      </button>
      {#if cta.action === 'buy'}
        {#if preview}
          <p class="logs-as">{previewText}</p>
        {:else}
          <p class="error small">Add an account in Settings first.</p>
        {/if}
      {/if}
      <button type="button" class="btn ghost full" disabled={busy} onclick={notNow}>
        {remindDate && chosen?.action !== 'remind' ? `Not now, remind me on ${date(remindDate)}` : 'Not now'}
      </button>
    </div>
  {/if}
</div>

<style>
  .sheet {
    background: var(--bg); padding: calc(8px + env(safe-area-inset-top)) 16px calc(20px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: 12px; min-height: 100vh; min-height: 100dvh;
  }
  .top { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; min-height: 44px; gap: 8px; }
  .title { margin: 0; font-size: 17px; font-weight: 600; text-align: center; white-space: nowrap; }
  .side {
    height: 44px; display: flex; align-items: center; font-size: 15px; font-weight: 600; white-space: nowrap;
    border: 0; background: none; padding: 0; color: var(--blue); justify-self: start;
  }
  .side.end { justify-self: end; }
  @media (max-width: 359px) { .title { font-size: 16px; } .side { font-size: 14px; } }
  .amount { text-align: center; font-size: 56px; line-height: 1.15; padding-top: 6px; white-space: nowrap; }
  .amount.long { font-size: 46px; padding-top: 12px; }
  .amount.longer { font-size: 38px; padding-top: 18px; }
  .hint { text-align: center; font-size: 14px; color: var(--muted2); min-height: 20px; margin: 0; }
  .chips .chip { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .center { justify-content: center; }
  .more { color: var(--muted); }
  .payee-row { display: flex; gap: 8px; }
  .asked { display: flex; flex-direction: column; align-items: center; gap: 2px; padding-top: 4px; }
  .asked-amt { font-size: 38px; line-height: 1.15; white-space: nowrap; }
  .asked-what { font-size: 14px; color: var(--muted2); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .verdict { border-radius: 16px; padding: 16px; display: flex; flex-direction: column; gap: 6px; background: var(--chip); color: var(--ink); }
  .verdict.easy { background: var(--green-tint); color: var(--green-ink); }
  .verdict.tight { background: var(--amber-tint); color: var(--amber-ink); }
  .v-title { font-size: 18px; font-weight: 700; }
  .v-body { font-size: 14px; line-height: 1.45; }
  .options { display: flex; flex-direction: column; gap: 8px; }
  .opt {
    text-align: left; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 12px 16px;
    display: flex; flex-direction: column; gap: 3px; color: var(--ink);
  }
  .opt[aria-pressed='true'] { border: 2px solid var(--blue-bg); padding: 11px 15px; }
  .opt-top { display: flex; justify-content: space-between; gap: 8px; width: 100%; font-size: 15px; font-weight: 600; }
  .tag { color: var(--blue); font-size: 13px; white-space: nowrap; }
  .opt-body { font-size: 13px; line-height: 1.4; color: var(--muted2); }
  .lowest { font-size: 13px; line-height: 1.4; color: var(--muted2); margin: 0; }
  .lowest.red { color: var(--red); }
  .end-actions { margin-top: auto; display: flex; flex-direction: column; gap: 6px; }
  .logs-as { text-align: center; font-size: 13px; color: var(--muted2); margin: 0; }
</style>
