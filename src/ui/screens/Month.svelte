<script lang="ts" module>
  // Kept while the app is open, so coming back from editing a txn shows the same rows open.
  const memory = { month: '', open: {} as Record<string, boolean>, y: 0 };
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import TopBar from '../components/TopBar.svelte';
  import { app } from '../session.svelte';
  import { router, go, href } from '../router.svelte';
  import { money, dollars, date, width } from '../lib/fmt';
  import { earliestMonth, monthOverview, type MonthTxn } from '../../core/overview';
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
    if (out.nextPayday) {
      const more = out.paychecksLeft > 1 ? `, then ${out.paychecksLeft - 1} more` : '';
      const when = out.nextPayday === app.today ? 'Paycheck due today' : `Next paycheck ${date(out.nextPayday)}`;
      return `${when} · ${dollars(out.paycheck)}${more}`;
    }
    return 'No more paychecks this month';
  });

  // Each money-in and spending row opens to list the month's txns; tapping one edits it.
  let open = $state<Record<string, boolean>>({});
  const keyOf = (kind: 'in' | 'out' | 'moved', id: string) => `${month}|${kind}|${id}`;
  const toggle = (k: string) => (open = { ...open, [k]: !open[k] });
  const backHere = $derived(current ? '/month' : `/month/${month}`);
  const txnHref = (t: MonthTxn) => href(`/txn/${encodeURIComponent(t.id)}?back=${encodeURIComponent(backHere)}`);
  function remember() {
    memory.month = month;
    memory.open = { ...open };
    memory.y = window.scrollY;
  }
  onMount(() => {
    if (memory.month !== month) return;
    open = memory.open;
    const y = memory.y;
    memory.month = '';
    // After the router's own scroll to the top on arrival.
    setTimeout(() => window.scrollTo(0, y), 0);
  });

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

  // Transfers row: money out among them (each move once); a month with only the arriving side shows that.
  const moved = $derived(o.transfers || o.transferTxns.reduce((n, t) => n + Math.max(0, t.amount), 0));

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
      {#if o.incomeBy.length}
        <ul class="sources" aria-label="Money in by source">
          {#each o.incomeBy as r (r.categoryId)}
            {@const k = keyOf('in', r.categoryId)}
            <li>
              <button type="button" class="src" aria-expanded={!!open[k]} onclick={() => toggle(k)}>
                <span class="src-name">{r.name}{#if r.categoryId === UNCATEGORISED}<span class="muted"> · no category yet</span>{/if}<span class="chev" class:up={open[k]}><Icon name="chevron" size={14} stroke="#59616A" /></span></span>
                <b class="num">{dollars(r.amount)}</b>
              </button>
              {#if open[k]}{@render txnList(r.txns, r.name)}{/if}
            </li>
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
        {@const k = keyOf('out', r.categoryId)}
        <button type="button" class="cat" class:bill={g.key === 'bills'} aria-expanded={!!open[k]} onclick={() => toggle(k)}>
          <span class="cat-top">
            <span class="cat-name">{r.name}<span class="chev" class:up={open[k]}><Icon name="chevron" size={14} stroke="#59616A" /></span></span>
            <span class="num muted amt">
              <b>{dollars(r.amount)}</b>{#if r.categoryId === UNCATEGORISED}{' · no category yet'}{:else if r.budget > 0 && r.amount !== r.budget}{` of ${dollars(r.budget)}`}{/if}
            </span>
          </span>
          {#if g.key === 'everyday'}
            <span class="track" role="img" aria-label="{r.name}: {r.budget > 0 ? `${Math.round(r.pct * 100)}% of budget` : 'no budget'}">
              <span class="fill" class:amber={r.warn} style:width={width(r.pct)}></span>
            </span>
          {/if}
        </button>
        {#if open[k]}{@render txnList(r.txns, r.name)}{/if}
      {/each}
    {:else}
      <p class="small muted empty">Nothing spent {current ? 'yet this month' : `in ${date(month, 'month')}`}.</p>
    {/each}
  </section>

  {#if o.savedTxns.length || o.transferTxns.length}
    <!-- Not spending: listed so a mis-filed one can be found and fixed. Totals above stay as they are. -->
    <section class="card spend" aria-labelledby="mv-h">
      <div class="spend-head"><h2 class="h2" id="mv-h">Saved and transfers</h2></div>
      {#if o.savedTxns.length}
        {@const k = keyOf('moved', 'saved')}
        <button type="button" class="cat moved" aria-expanded={!!open[k]} onclick={() => toggle(k)}>
          <span class="cat-top">
            <span class="cat-name">Saved<span class="chev" class:up={open[k]}><Icon name="chevron" size={14} stroke="#59616A" /></span></span>
            <span class="num amt"><b>{dollars(o.saved)}</b></span>
          </span>
        </button>
        {#if open[k]}{@render txnList(o.savedTxns, 'Saved')}{/if}
      {/if}
      {#if o.transferTxns.length}
        {@const k = keyOf('moved', 'transfers')}
        <button type="button" class="cat moved" aria-expanded={!!open[k]} onclick={() => toggle(k)}>
          <span class="cat-top">
            <span class="cat-name">Transfers<span class="chev" class:up={open[k]}><Icon name="chevron" size={14} stroke="#59616A" /></span></span>
            <span class="num amt"><b>{dollars(moved)}</b></span>
          </span>
          <span class="xs muted">Card payments and moves, not counted</span>
        </button>
        {#if open[k]}{@render txnList(o.transferTxns, 'Transfers')}{/if}
      {/if}
    </section>
  {/if}
</div>

{#snippet txnList(txns: MonthTxn[], name: string)}
  <ul class="txns" aria-label="{name} transactions">
    {#each txns as t (t.id)}
      <li>
        <a class="tx" href={txnHref(t)} onclick={remember} aria-label="{t.payee}, {date(t.date)}, {money(t.amount, { cents: 'always' })}{t.split ? ', part of a split' : t.noCategory ? ', no category yet' : ''}. Edit">
          <span class="tx-date">{date(t.date)}</span>
          <span class="tx-payee">{t.payee}{#if t.split}<span class="muted"> · split</span>{:else if t.noCategory}<span class="muted"> · no category yet</span>{/if}</span>
          <b class="num tx-amt">{money(t.amount, { cents: 'always' })}</b>
        </a>
      </li>
    {:else}
      <li class="xs muted tx-none">No transactions</li>
    {/each}
  </ul>
{/snippet}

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
  .sources { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; font-size: 14px; }
  .src { display: flex; justify-content: space-between; align-items: center; gap: 8px; width: 100%; min-height: 40px; padding: 0; border: 0; border-top: 1px solid var(--line2); background: none; color: var(--ink); font: inherit; text-align: left; }
  .src-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .chev { display: inline-flex; vertical-align: -2px; margin-left: 4px; transition: transform 0.15s; }
  .chev.up { transform: rotate(90deg); }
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
  .cat { display: flex; flex-direction: column; gap: 6px; padding: 5px 0 7px; width: 100%; min-height: 44px; justify-content: center; border: 0; background: none; color: var(--ink); font: inherit; text-align: left; }
  .cat-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; font-size: 14px; gap: 2px 8px; }
  .cat-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .amt { white-space: nowrap; margin-left: auto; }
  .amt b { color: var(--ink); font-weight: 600; }
  .cat.bill { padding: 4px 0; }
  .track { display: block; }
  .fill { display: block; }
  .txns { list-style: none; margin: 0 0 6px; padding: 0; font-size: 13px; }
  .tx { display: flex; align-items: center; gap: 10px; min-height: 44px; border-top: 1px solid var(--line2); color: var(--ink); }
  .tx:hover { color: var(--ink); }
  .tx-date { flex: none; width: 46px; color: var(--muted); white-space: nowrap; }
  .tx-payee { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tx-amt { flex: none; white-space: nowrap; font-weight: 600; }
  .tx-none { min-height: 36px; display: flex; align-items: center; border-top: 1px solid var(--line2); }
  .empty { padding: 8px 0; border-top: 1px solid var(--line2); }
  .cat.moved { gap: 2px; border-top: 1px solid var(--line2); }
</style>
