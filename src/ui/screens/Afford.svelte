<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import { app, store } from '../session.svelte';
  import { router, go } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { dollars, date } from '../lib/fmt';
  import { parseMoney, centsToInput } from '../lib/money';
  import { reminders } from '../lib/reminders.svelte';
  import { affordCheck, type AffordAction, type AffordOption } from '../../core/afford';
  import { borrowedLeft, mainChequing, planBorrow } from '../../core/money';
  import { randomId } from '../../core/ids';
  import { createSpread } from '../../core/spread';
  import { addMonths, monthOf } from '../../core/dates';

  const presets = [
    { label: 'Dinner out', amount: 4500 },
    { label: 'Headphones', amount: 26000 },
    { label: 'New phone', amount: 90000 },
  ];

  const fromQuery = parseInt(router.current.query.get('amount') ?? '', 10);
  let text = $state(fromQuery > 0 ? centsToInput(fromQuery) : '');
  let what = $state(router.current.query.get('what') ?? '');
  const amount = $derived(parseMoney(text) ?? 0);
  const r = $derived(affordCheck(app.state, app.today, amount));
  const chequing = $derived(mainChequing(app.state));

  let picked = $state<number | null>(null);
  // A new amount resets the choice to the recommended option.
  $effect(() => {
    void amount;
    picked = null;
  });
  const chosenIndex = $derived(picked ?? Math.max(0, r.options.findIndex((o) => o.best)));
  const chosen = $derived<AffordOption | undefined>(r.options[chosenIndex]);


  const label = $derived(what.trim() || 'This purchase');

  function ctaFor(o: AffordOption | undefined): { label: string; action: AffordAction } {
    if (!o || o.best) return r.cta;
    switch (o.action) {
      case 'buy': return { label: 'Add it as spent', action: 'buy' };
      case 'remind': return { label: `Remind me on ${date(o.date!)}`, action: 'remind' };
      case 'goal': return { label: `Start a ${dollars(amount)} goal`, action: 'goal' };
      case 'from-goal': return { label: r.verdict === 'no' ? 'Borrow it and set the pay-back' : `Take it from ${app.state.goals[o.goalId!]?.name ?? 'savings'}`, action: 'from-goal' };
      case 'spread': return { label: `Spread it at ${dollars(o.monthly ?? 0)} a month`, action: 'spread' };
    }
  }
  const cta = $derived(ctaFor(chosen));

  const lowestText = $derived.by(() => {
    const l = r.lowest;
    const name = chequing?.account.name ?? 'Chequing';
    if (!l.hasAccount) return 'Add your chequing balance in Settings to see your tightest day.';
    if (l.belowZero) return `Buying today would take ${name.toLowerCase()} below zero on ${date(l.date)} (${dollars(l.balance)}).`;
    return r.verdict === 'easy'
      ? `${name}'s tightest day would be ${dollars(l.balance)} on ${date(l.date)}.`
      : `If you buy it now, ${name.toLowerCase()}'s tightest day is ${dollars(l.balance)} on ${date(l.date)}.`;
  });

  let busy = $state(false);

  async function act() {
    if (amount <= 0 || !chosen) return;
    busy = true;
    const s = store();
    try {
      const o = chosen;
      switch (cta.action) {
        case 'buy': {
          const q = new URLSearchParams({ amount: String(amount) });
          if (what.trim()) q.set('payee', what.trim());
          go(`/add?${q}`);
          break;
        }
        case 'remind': {
          const d = o.date ?? r.options.find((x) => x.action === 'remind')?.date;
          if (!d) break;
          await reminders.add({ date: d, amount, label });
          toast.show(`Okay. We'll remind you on ${date(d)}.`);
          go('/');
          break;
        }
        case 'goal': {
          const id = randomId();
          await s.put('goals', { id, name: what.trim() || 'Saving up', target: amount, saved: 0, targetMonth: o.targetMonth!, monthly: o.monthly ?? 0 });
          toast.show(`Started a ${dollars(amount)} goal.`, { label: 'Undo', run: () => s.remove('goals', id) });
          go('/savings');
          break;
        }
        case 'from-goal': {
          const g = app.state.goals[o.goalId!];
          if (!g) break;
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
                reason: running && prev?.reason ? `${prev.reason} and ${label.toLowerCase()}` : label.toLowerCase(),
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
          const months = 3;
          const startMonth = addMonths(monthOf(app.today), 1);
          const sp = await createSpread(s, {
            name: label === 'This purchase' ? 'Purchase' : label,
            total: amount,
            months,
            startMonth,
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
</script>

<div class="screen">
  <TopBar title="Can I afford it?" />

  <section class="card ask">
    <label for="amt" class="small muted">How much?</label>
    <div class="amt-wrap">
      <span class="cur display" aria-hidden="true">$</span>
      <input id="amt" class="amt display num" inputmode="decimal" autocomplete="off" placeholder="0" bind:value={text} />
    </div>
    <div role="group" aria-label="Try an example" class="chips">
      {#each presets as p}
        <button type="button" class="chip" aria-pressed={amount === p.amount}
          onclick={() => { text = centsToInput(p.amount); what = p.label; }}>{p.label} · {dollars(p.amount)}</button>
      {/each}
    </div>
    <label class="what">
      <span class="sr-only">What is it? (optional)</span>
      <input class="input" placeholder="What is it? (optional)" bind:value={what} maxlength="60" />
    </label>
  </section>

  {#if amount > 0}
    <section aria-live="polite" class="verdict {r.verdict}">
      <div class="v-title">{r.title}</div>
      <div class="v-body num">{r.body}</div>
    </section>

    <div class="options" role="group" aria-label="Options">
      {#each r.options as o, i}
        <button type="button" class="opt" aria-pressed={i === chosenIndex} onclick={() => (picked = i)}>
          <span class="opt-top"><span>{o.title}</span><span class="tag">{o.tag}</span></span>
          <span class="opt-body num">{o.body}</span>
        </button>
      {/each}
    </div>

    <button type="button" class="btn dark lg cta" disabled={busy} onclick={act}>{cta.label}</button>
    <p class="lowest num" class:red={r.lowest.belowZero}>{lowestText}</p>
  {:else}
    <p class="muted small">Type an amount, or tap an example. Safe to spend right now is {dollars(r.safeBefore)}.</p>
  {/if}
</div>

<style>
  .ask { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  .amt-wrap { display: flex; align-items: baseline; gap: 2px; }
  .cur { font-size: 44px; }
  .amt { border: 0; padding: 0; background: transparent; font-size: 44px; color: var(--ink); width: 100%; min-height: 52px; }
  .amt:focus { outline: none; }
  .amt-wrap:focus-within { box-shadow: 0 2px 0 var(--blue); }
  .what .input { min-height: 44px; font-size: 14px; }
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
  .cta { margin-top: auto; }
  .lowest { font-size: 13px; line-height: 1.4; color: var(--muted2); }
  .lowest.red { color: var(--red); }
</style>
