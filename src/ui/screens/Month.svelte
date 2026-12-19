<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import TopBar from '../components/TopBar.svelte';
  import { app } from '../session.svelte';
  import { router, go } from '../router.svelte';
  import { dollars, date, width } from '../lib/fmt';
  import { earliestMonth, monthOverview } from '../../core/overview';
  import { addMonths, monthOf } from '../../core/dates';
  import { UNCATEGORISED } from '../../core/money';

  // #/month (this month) or #/month/YYYY-MM (a past month): money in, spent, saved, and where it went.
  const thisMonth = $derived(monthOf(app.today));
  const earliest = $derived(earliestMonth(app.state, app.today));
  const month = $derived.by(() => {
    const p = router.current.param ?? '';
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(p) && p < thisMonth && p >= earliest ? p : thisMonth;
  });
  const o = $derived(monthOverview(app.state, month, app.today));
  const current = $derived(o.current);
  const canGoBack = $derived(addMonths(month, -1) >= earliest);
  const show = (m: string) => go(m === thisMonth ? '/month' : `/month/${m}`, true);

  const title = $derived(month.slice(0, 4) === thisMonth.slice(0, 4) ? date(month, 'month') : `${date(month, 'month')} ${month.slice(0, 4)}`);
  /** "Dec 1–18 · so far" or "Nov 1–30". */
  const range = $derived(`${date(`${month}-01`)}–${Number(o.through.slice(8))}${current ? ' · so far' : ''}`);
  const back = $derived(current ? '/budget' : `/budget?m=${month}`);

  const out = $derived(o.outlook);
  const showExpected = $derived(!!out && out.expected > o.moneyIn);
  const inSub = $derived.by(() => {
    if (!out || out.paycheck <= 0) return '';
    if (out.nextPayday) return `Next paycheck ${date(out.nextPayday)} · ${dollars(out.paycheck)}`;
    return 'No more paychecks this month';
  });
  const showSources = $derived(o.incomeBy.length > 1 || o.incomeBy.some((r) => r.categoryId === UNCATEGORISED));

  // The bottom line: what's left once this month's pay is in (current), or what was kept (past).
  const bottom = $derived.by(() => {
    if (out) {
      const label =
        out.paychecksLeft === 1 ? 'Left after next paycheck' : out.paychecksLeft > 1 ? `Left after ${out.paychecksLeft} more paychecks` : 'Left by month end';
      const still = [out.billsDue > 0 ? `${dollars(out.billsDue)} bills` : '', out.savingsToMove > 0 ? `${dollars(out.savingsToMove)} savings` : ''].filter(Boolean);
      return { label, amount: out.left, sub: still.length ? `After ${still.join(' and ')} still to go` : '' };
    }
    if (o.kept !== null) return { label: 'Kept', amount: o.kept, sub: '' };
    return null;
  });

  const GROUP = { bills: 'Bills', everyday: 'Everyday' } as const;
</script>

<div class="screen tight">
  <TopBar {title} {back} />

  <nav class="switch" aria-label="Choose month">
    <button type="button" class="back" aria-label="Previous month" disabled={!canGoBack} onclick={() => show(addMonths(month, -1))}>
      <Icon name="back" size={18} stroke="#14181D" />
    </button>
    <span class="range" aria-live="polite">{range}</span>
    <button type="button" class="back" aria-label="Next month" disabled={current} onclick={() => show(addMonths(month, 1))}>
      <Icon name="chevron" size={18} stroke="#14181D" />
    </button>
  </nav>

  <section class="card totals" aria-labelledby="totals-h">
    <h2 class="sr-only" id="totals-h">Totals</h2>
    <div class="band">
      <span class="xs muted">Money in</span>
      <span class="big"><b class="display num n28">{dollars(o.moneyIn)}</b>{#if showExpected}<span class="small muted"> of {dollars(out!.expected)} expected</span>{/if}</span>
      {#if inSub}<span class="xs muted">{inSub}</span>{/if}
      {#if showSources}
        <ul class="sources" aria-label="Money in by source">
          {#each o.incomeBy as r (r.categoryId)}
            <li><span>{r.name}{#if r.categoryId === UNCATEGORISED}<span class="muted"> · no category yet</span>{/if}</span><b class="num">{dollars(r.amount)}</b></li>
          {/each}
        </ul>
      {/if}
    </div>
    <div class="band two">
      <div class="cell">
        <span class="xs muted">Spent</span>
        <b class="display num n28">{dollars(o.spent)}</b>
      </div>
      <div class="cell">
        <span class="xs muted">Saved</span>
        <b class="display num n28">{dollars(o.saved)}</b>
      </div>
    </div>
    {#if bottom}
      <div class="band last">
        <div class="line">
          <span class="label">{bottom.label}</span>
          <b class="display num n20" class:neg={bottom.amount < 0}>{dollars(bottom.amount)}</b>
        </div>
        {#if bottom.sub}<span class="xs muted">{bottom.sub}</span>{/if}
      </div>
    {/if}
  </section>

  <section class="card spend" aria-labelledby="sp-h">
    <div class="spend-head"><h2 class="h2" id="sp-h">Spending</h2></div>
    {#each o.spending as g (g.key)}
      <h3 class="group">
        <span class="g-name"><i class={g.key === 'bills' ? 's-bills' : 's-every'} aria-hidden="true"></i>{GROUP[g.key]}</span>
        <b class="num">{dollars(g.total)}</b>
      </h3>
      {#each g.rows as r (r.categoryId)}
        <div class="cat" class:bill={g.key === 'bills'}>
          <div class="cat-top">
            <span class="cat-name">{r.name}</span>
            <span class="num muted amt">
              <b>{dollars(r.amount)}</b>{#if r.categoryId === UNCATEGORISED}{' · no category yet'}{:else if r.budget > 0 && r.amount !== r.budget}{` of ${dollars(r.budget)}`}{/if}
            </span>
          </div>
          {#if g.key === 'everyday'}
            <div class="track" role="img" aria-label="{r.name}: {r.budget > 0 ? `${Math.round(r.pct * 100)}% of budget` : 'no budget'}">
              <div class="fill" class:amber={r.warn} style:width={width(r.pct)}></div>
            </div>
          {/if}
        </div>
      {/each}
    {:else}
      <p class="small muted empty">Nothing spent {current ? 'yet this month' : `in ${date(month, 'month')}`}.</p>
    {/each}
    {#if o.transfers > 0}
      <p class="xs muted foot"><span class="num">{dollars(o.transfers)}</span> card payments and transfers, not counted</p>
    {/if}
  </section>
</div>

<style>
  .switch { display: flex; align-items: center; justify-content: space-between; gap: 4px; background: var(--card); border-radius: 16px; padding: 2px 4px; }
  .switch .back { margin-left: 0; }
  .switch .back:disabled { opacity: 0.3; }
  .range { font-size: 15px; font-weight: 600; text-align: center; min-width: 0; }

  .totals { padding: 4px 16px; }
  .band { display: flex; flex-direction: column; gap: 2px; padding: 12px 0; border-bottom: 1px solid var(--line2); }
  .band:last-child { border-bottom: 0; }
  .band.two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .big { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 6px; }
  .n28 { font-size: 28px; white-space: nowrap; }
  .n20 { font-size: 20px; white-space: nowrap; }
  .sources { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
  .sources li { display: flex; justify-content: space-between; gap: 8px; }
  .line { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .label { font-size: 14px; font-weight: 600; }
  .neg { color: var(--amber); }

  .spend { padding: 6px 14px 10px; }
  .spend-head { display: flex; align-items: center; min-height: 40px; }
  .group { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 34px; padding-top: 6px; font-size: 13px; font-weight: 600; color: var(--muted); border-top: 1px solid var(--line2); }
  .group b { color: var(--ink); }
  .g-name { display: inline-flex; align-items: center; gap: 6px; }
  .g-name i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
  .s-bills { background: var(--seg-bills); }
  .s-every { background: var(--seg-every); }
  .cat { display: flex; flex-direction: column; gap: 6px; padding: 5px 0 7px; }
  .cat-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; font-size: 14px; gap: 2px 8px; }
  .cat-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .amt { white-space: nowrap; margin-left: auto; }
  .amt b { color: var(--ink); font-weight: 600; }
  .cat.bill { min-height: 34px; justify-content: center; padding: 4px 0; }
  .empty { padding: 8px 0; border-top: 1px solid var(--line2); }
  .foot { padding: 10px 0 2px; border-top: 1px solid var(--line2); line-height: 1.45; }
</style>
