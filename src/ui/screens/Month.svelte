<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import TopBar from '../components/TopBar.svelte';
  import { app } from '../session.svelte';
  import { router, go } from '../router.svelte';
  import { dollars, date, width } from '../lib/fmt';
  import { monthOverview } from '../../core/overview';
  import { addMonths, monthOf } from '../../core/dates';

  // #/month?m=YYYY-MM: money in, spent, saved and left for one month. No future months.
  const thisMonth = $derived(monthOf(app.today));
  const month = $derived.by(() => {
    const q = router.current.query.get('m') ?? '';
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(q) && q <= thisMonth ? q : thisMonth;
  });
  const o = $derived(monthOverview(app.state, month, app.today));
  const current = $derived(o.current);

  // Earliest month with any data (limits the back button), as Budget does.
  const earliest = $derived.by(() => {
    let d = app.today;
    for (const t of Object.values(app.state.txns)) if (!t.deleted && t.date < d) d = t.date;
    return monthOf(d);
  });
  const canGoBack = $derived(addMonths(month, -1) >= earliest);
  const show = (m: string) => go(`/month?m=${m}`, true);

  const monthName = (m: string) => date(m, 'month');
  const year = (m: string) => m.slice(0, 4);
  const title = $derived(current ? 'This month' : monthName(month));
  /** "Dec 1–18" */
  const span = (m: string, through: string) => `${date(`${m}-01`)}–${Number(through.slice(8))}`;
  const range = $derived(current ? `${span(month, o.through)} · so far` : span(month, o.through));
  const back = $derived(current ? '/budget' : `/budget?m=${month}`);

  // Comparison: "Nov 1–18" for the current month, else the whole previous month.
  const prevLabel = $derived(current ? span(o.prev.month, o.prev.through) : monthName(o.prev.month));
  const leftNote = $derived(o.left < 0 ? 'More out than in' : current ? 'So far this month' : 'Kept this month');

  const spentMax = $derived(Math.max(1, ...o.spentBy.map((r) => r.amount)));
</script>

<div class="screen tight">
  <TopBar {title} {back} />

  <nav class="switch" aria-label="Month">
    <button type="button" class="back" aria-label="Previous month" disabled={!canGoBack} onclick={() => show(addMonths(month, -1))}>
      <Icon name="back" size={18} stroke="#14181D" />
    </button>
    <div class="switch-mid" aria-live="polite">
      <b>{monthName(month)} {year(month)}</b>
      <span class="xs muted">{range}</span>
    </div>
    <button type="button" class="back" aria-label="Next month" disabled={current} onclick={() => show(addMonths(month, 1))}>
      <Icon name="chevron" size={18} stroke="#14181D" />
    </button>
  </nav>

  <section class="card totals" aria-label="Totals">
    <div class="cell">
      <span class="xs muted">Money in</span>
      <b class="display num n28">{dollars(o.moneyIn)}</b>
      <span class="xs muted">{prevLabel}: {dollars(o.prev.moneyIn)}</span>
    </div>
    <div class="cell">
      <span class="xs muted">Spent</span>
      <b class="display num n28">{dollars(o.spent)}</b>
      <span class="xs muted">{prevLabel}: {dollars(o.prev.spent)}</span>
    </div>
    <div class="cell">
      <span class="xs muted">Saved</span>
      <b class="display num n28">{dollars(o.saved)}</b>
      <span class="xs muted">{prevLabel}: {dollars(o.prev.saved)}</span>
    </div>
    <div class="cell">
      <span class="xs muted">Left</span>
      <b class="display num n28" class:neg={o.left < 0}>{dollars(o.left)}</b>
      <span class="xs" class:muted={o.left >= 0} class:neg={o.left < 0}>{leftNote}</span>
    </div>
  </section>

  <section class="card list-card" aria-labelledby="in-h">
    <div class="list-head">
      <h2 class="h2" id="in-h">Money in</h2>
      <span class="small muted num">{dollars(o.moneyIn)}</span>
    </div>
    {#each o.incomeBy as r (r.categoryId)}
      <div class="cat in">
        <div class="cat-top">
          <span class="cat-name">{r.name}{#if r.categoryId === 'uncategorised'} <span class="muted small">· no category yet</span>{/if}</span>
          <span class="num amt">{dollars(r.amount)}</span>
        </div>
      </div>
    {:else}
      <p class="small muted empty">No money in {current ? 'yet this month' : `in ${monthName(month)}`}.</p>
    {/each}
  </section>

  <section class="card list-card" aria-labelledby="sp-h">
    <div class="list-head sp">
      <h2 class="h2" id="sp-h">Spending</h2>
      <span class="legend xs muted">
        <span><i class="s-bills"></i>Bills <b class="num">{dollars(o.billsSpent)}</b></span>
        <span><i class="s-every"></i>Everyday <b class="num">{dollars(o.everydaySpent)}</b></span>
      </span>
    </div>
    {#each o.spentBy as r (r.categoryId)}
      <div class="cat">
        <div class="cat-top">
          <span class="cat-name">{r.name}{#if r.categoryId === 'uncategorised'} <span class="muted small">· no category yet</span>{/if}</span>
          <span class="num amt">{dollars(r.amount)}<span class="sr-only">, {r.group === 'bills' ? 'bill' : 'everyday'}</span></span>
        </div>
        <div class="track" aria-hidden="true">
          <div class="fill" class:bill={r.group === 'bills'} style:width={width(r.amount / spentMax)}></div>
        </div>
      </div>
    {:else}
      <p class="small muted empty">Nothing spent {current ? 'yet this month' : `in ${monthName(month)}`}.</p>
    {/each}
  </section>

  {#if o.transfers > 0}
    <p class="xs muted foot">
      <span class="num">{dollars(o.transfers)}</span> in card payments and moves between your own accounts. Not counted as spending.
    </p>
  {/if}
</div>

<style>
  .switch { display: flex; align-items: center; justify-content: space-between; gap: 4px; background: var(--card); border-radius: 16px; padding: 2px 4px; }
  .switch .back { margin-left: 0; }
  .switch .back:disabled { opacity: 0.3; }
  .switch-mid { display: flex; flex-direction: column; align-items: center; gap: 1px; min-width: 0; text-align: center; }
  .switch-mid b { font-size: 15px; font-weight: 700; }

  .totals { padding: 14px 16px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 12px; }
  .cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .cell:nth-child(n + 3) { border-top: 1px solid var(--line2); padding-top: 12px; }
  .n28 { font-size: 28px; white-space: nowrap; }
  @media (max-width: 359px) { .n28 { font-size: 24px; } }
  .neg { color: var(--amber); }
  .xs.neg { color: var(--amber-text); font-weight: 600; }

  .list-card { padding: 6px 14px 10px; }
  .list-head { display: flex; justify-content: space-between; align-items: center; min-height: 40px; gap: 8px; flex-wrap: wrap; }
  @media (max-width: 379px) {
    .list-head.sp { flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 0; }
  }
  .legend { display: flex; gap: 12px; flex-wrap: wrap; }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend b { color: var(--ink); font-weight: 600; }
  .legend i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
  .s-bills { background: var(--seg-bills); }
  .s-every { background: var(--seg-every); }

  .cat { display: flex; flex-direction: column; gap: 6px; padding: 5px 0; border-top: 1px solid var(--line2); }
  .cat-top { display: flex; justify-content: space-between; align-items: baseline; font-size: 14px; gap: 2px 8px; }
  .cat-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .cat-name .small { font-weight: 400; }
  .amt { white-space: nowrap; margin-left: auto; font-weight: 600; }
  .cat.in { min-height: 44px; justify-content: center; }
  .fill.bill { background: var(--seg-bills); }
  .empty { padding: 8px 0; border-top: 1px solid var(--line2); }
  .foot { padding: 0 4px; line-height: 1.45; }
</style>
