<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import GoalForm from '../components/GoalForm.svelte';
  import { app, store } from '../app.svelte';
  import { toast } from '../toast.svelte';
  import { dollars, date, width } from '../lib/fmt';
  import { goalsSummary, accountBalances } from '../../core/money';
  import { addMonths, monthOf } from '../../core/dates';
  import { randomId } from '../../core/ids';

  const g = $derived(goalsSummary(app.state, app.today));
  const kept = $derived(accountBalances(app.state).filter((a) => a.account.kind === 'savings'));
  const needTotal = $derived(g.goals.reduce((n, r) => n + r.need, 0));
  const maxMonth = $derived(Math.max(1, ...g.savedByMonth.map((m) => m.amount)));
  const borrowed = $derived(g.goals.filter((r) => r.goal.borrowed && r.goal.borrowed.amount > 0));

  let editing = $state<string | 'new' | null>(null);

  const heroText = $derived.by(() => {
    if (!g.goals.length) return 'Add a goal to start saving toward something.';
    if (g.shortTotal > 0) return `Your goals need ${dollars(needTotal)} a month. You save ${dollars(g.monthlyTotal)}, so you're ${dollars(g.shortTotal)} short.`;
    return `Your goals need ${dollars(needTotal)} a month. You save ${dollars(g.monthlyTotal)}, so you're on track.`;
  });
  const chartLabel = $derived(
    `Saved each month, ${date(g.savedByMonth[0]?.month ?? app.today, 'month')} to ${date(g.savedByMonth.at(-1)?.month ?? app.today, 'month')}: ` +
      g.savedByMonth.map((m) => dollars(m.amount)).join(', ') + ' so far',
  );

  function status(r: (typeof g.goals)[number]) {
    if (r.done) return { text: 'Done', tone: 'green' };
    if (r.onTrack) return { text: `${dollars(r.contribution)}/mo · on track`, tone: 'green' };
    return { text: `Needs ${dollars(r.need)}/mo · ${dollars(r.short)} short`, tone: 'amber' };
  }

  function payoffMonth(amount: number, monthly: number) {
    if (monthly <= 0) return null;
    return addMonths(monthOf(app.today), Math.ceil(amount / monthly));
  }

  async function saveGoal(v: { name: string; target: number; saved: number; targetMonth: string; monthly: number }) {
    const s = store();
    if (editing === 'new') {
      const id = randomId();
      await s.put('goals', { id, ...v });
      toast.show(`Added ${v.name}.`, { label: 'Undo', run: () => s.remove('goals', id) });
    } else if (editing) {
      await s.patch('goals', editing, v);
      toast.show('Saved.');
    }
    editing = null;
  }

  async function removeGoal() {
    if (!editing || editing === 'new') return;
    const s = store();
    const old = app.state.goals[editing];
    await s.remove('goals', editing);
    toast.show(`Deleted ${old?.name ?? 'goal'}.`, { label: 'Undo', run: () => (old ? s.put('goals', { ...old, deleted: false }) : undefined) });
    editing = null;
  }
</script>

<div class="screen tabbed tight">
  <div class="head">
    <h1 class="h1">Savings</h1>
    <button type="button" class="btn dark sm" onclick={() => (editing = 'new')} aria-expanded={editing === 'new'}>New goal</button>
  </div>

  {#if editing === 'new'}
    <GoalForm onsave={saveGoal} oncancel={() => (editing = null)} />
  {/if}

  <section class="hero">
    <span class="small soft">Saved so far</span>
    <div class="display big num" aria-live="polite">{dollars(g.savedTotal)}</div>
    <span class="small soft">{heroText}</span>
    {#if g.savedByMonth.some((mo) => mo.amount > 0)}
    <div class="chart" role="img" aria-label={chartLabel}>
      {#each g.savedByMonth as mo (mo.month)}
        <div class="bar-col">
          <div class="bar" style:height="{Math.max(2, Math.round((mo.amount / maxMonth) * 34))}px"></div>
          <span class="xs soft">{date(mo.month, 'monthShort')}</span>
        </div>
      {/each}
    </div>
    {/if}
  </section>

  {#if kept.length}
    <section aria-label="Where it's kept" class="card rows">
      {#each kept as a (a.account.id)}
        <div class="r"><span class="label">{a.account.name}</span><b class="num">{dollars(a.balance)}</b></div>
      {/each}
    </section>
  {/if}

  {#each g.goals as r (r.goal.id)}
    {#if editing === r.goal.id}
      <GoalForm goal={r.goal} onsave={saveGoal} oncancel={() => (editing = null)} onremove={removeGoal} />
    {:else}
      {@const st = status(r)}
      <button type="button" class="card goal" onclick={() => (editing = r.goal.id)} aria-label="{r.goal.name}: {dollars(r.goal.saved)} of {dollars(r.goal.target)} by {date(r.goal.targetMonth, 'monthYear')}, {st.text}. Edit">
        <span class="g-top"><b class="g-name">{r.goal.name}</b><span class="small muted">by {date(r.goal.targetMonth, 'monthYear')}</span></span>
        <span class="g-track"><span class="g-fill" style:width={width(r.pct)}></span></span>
        <span class="g-bottom num">
          <span><b>{dollars(r.goal.saved)}</b> <span class="muted">of {dollars(r.goal.target)}</span></span>
          <span class="st {st.tone}">{st.text}</span>
        </span>
      </button>
    {/if}
  {/each}

  {#each borrowed as r (r.goal.id)}
    {@const b = r.goal.borrowed!}
    {@const done = payoffMonth(b.amount, b.monthly)}
    <section class="card borrowed">
      <span class="ico"><Icon name="arrow" size={16} stroke="#B4530C" /></span>
      <span class="b-text">
        <b>{dollars(b.amount)} borrowed</b> from {r.goal.name.toLowerCase().startsWith('the ') ? '' : 'the '}{r.goal.name.toLowerCase()}{b.reason ? ` for ${b.reason.charAt(0).toLowerCase()}${b.reason.slice(1)}` : ''}.
        {#if done}Paying it back at {dollars(b.monthly)} a month, done in {date(done, 'month')}.{:else}No pay-back set yet.{/if}
      </span>
    </section>
  {/each}
</div>

<style>
  .head { display: flex; justify-content: space-between; align-items: center; }
  .hero { background: var(--green-bg); color: #fff; border-radius: 20px; padding: 18px; display: flex; flex-direction: column; gap: 6px; }
  .soft { color: #eef8f2; }
  .big { font-size: 44px; line-height: 1; }
  .chart { display: flex; align-items: flex-end; gap: 6px; height: 52px; margin-top: 8px; }
  .bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .bar { width: 100%; background: rgba(255, 255, 255, 0.85); border-radius: 4px 4px 0 0; }
  .rows { padding: 4px 14px; }
  .r { display: flex; justify-content: space-between; align-items: center; min-height: 44px; font-size: 14px; border-bottom: 1px solid var(--line2); }
  .r:last-child { border-bottom: 0; }
  .label { font-weight: 600; }
  .goal { display: flex; flex-direction: column; gap: 9px; border: 0; text-align: left; width: 100%; color: var(--ink); }
  .goal:hover { box-shadow: 0 0 0 1px var(--border); }
  .g-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .g-name { font-size: 16px; }
  .g-track { display: block; height: 8px; background: var(--track); border-radius: 99px; }
  .g-fill { display: block; height: 8px; background: var(--green-bg); border-radius: 99px; }
  .g-bottom { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; font-size: 13px; }
  .g-bottom > span { white-space: nowrap; }
  .st { font-weight: 600; }
  .st.green { color: var(--green); }
  .st.amber { color: var(--amber); }
  .borrowed { display: flex; gap: 12px; align-items: center; }
  .ico { width: 32px; height: 32px; flex: none; border-radius: 10px; background: var(--amber-tint); display: flex; align-items: center; justify-content: center; }
  .b-text { flex: 1; font-size: 13px; line-height: 1.4; }
</style>
