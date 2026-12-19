<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import SyncPill from '../components/SyncPill.svelte';
  import { app } from '../session.svelte';
  import { href } from '../router.svelte';
  import { money, dollars, date, pct, width } from '../lib/fmt';
  import { monthSummary, goalsSummary, accountBalances } from '../../core/money';
  import { plural } from '../../core/format';
  import { reminders } from '../lib/reminders.svelte';

  const due = $derived(reminders.due(app.today));

  const m = $derived(monthSummary(app.state, app.today));
  const g = $derived(goalsSummary(app.state, app.today));
  const accts = $derived(accountBalances(app.state));

  // Date of the newest bank import, for "Bank balances from your Dec 17 import".
  const lastImport = $derived.by(() => {
    let d = '';
    for (const t of Object.values(app.state.txns)) if (t.importKey && t.date > d) d = t.date;
    return d;
  });

  const paceText = $derived(
    Math.abs(m.paceDiffRounded) < 1000
      ? 'On pace'
      : m.paceDiffRounded > 0
        ? `${dollars(m.paceDiffRounded)} over pace`
        : `${dollars(-m.paceDiffRounded)} under pace`,
  );
  const reviewMinutes = $derived(Math.max(1, Math.round(m.unreviewed / 8)));

  function acctNote(kind: string, balance: number): { text: string; tone: 'muted' | 'amber' | 'green' | 'red' } {
    if (kind !== 'credit' && balance < 0) {
      const next = kind === 'chequing' && m.nextPayday ? ` · next paycheck ${date(m.nextPayday)}` : '';
      return { text: `Below zero${next}`, tone: 'red' };
    }
    if (kind === 'chequing') return { text: m.nextPayday ? `Next paycheck ${date(m.nextPayday)}` : 'Everyday account', tone: 'muted' };
    if (kind === 'savings') {
      const n = g.goals.length;
      if (!n) return { text: 'No goals yet', tone: 'muted' };
      return g.shortTotal > 0
        ? { text: `${plural(n, 'goal')} · ${dollars(g.shortTotal)} a month short`, tone: 'amber' }
        : { text: `${plural(n, 'goal')} · on track`, tone: 'green' };
    }
    if (kind === 'credit') return balance < 0 ? { text: `You owe ${money(-balance)}`, tone: 'muted' } : { text: 'Nothing owed', tone: 'green' };
    return { text: 'Cash', tone: 'muted' };
  }
  const acctHref = (kind: string) => href(kind === 'savings' ? '/savings' : '/budget');
</script>

<div class="screen tabbed">
  <div class="top">
    <div class="col">
      <span class="small muted"><span class="nowrap">{date(app.today, 'long')}</span> · <span class="nowrap">{plural(m.daysLeft, 'day')} left</span></span>
      <h1 class="h1">{date(app.today, 'month')}</h1>
    </div>
    <div class="right">
      <SyncPill />
      <a href={href('/settings')} class="gear" aria-label="Settings"><Icon name="gear" size={20} stroke="#59616A" /></a>
    </div>
  </div>

  <section class="safe" aria-labelledby="safe-label">
    <span id="safe-label" class="small soft">Safe to spend until {date(m.monthEnd)}</span>
    <div class="big display num" aria-live="polite">{dollars(m.safeToSpend)}</div>
    {#if m.overBy > 0}
      <span class="small warm">{dollars(m.overBy)} over your everyday budget this month</span>
    {:else if m.everydayBudget === 0}
      <span class="small soft">Add everyday budgets in Budget to see this</span>
    {:else}
      <span class="small soft">About {dollars(m.perDayWhole)} a day, after bills and savings</span>
    {/if}
    <div class="bar" role="img" aria-label="{pct(m.spentPct)} of this month's money spent. Even pace would be {pct(m.pacePct)}.">
      <div class="bar-fill" style:width={width(m.spentPct)}></div>
      <div class="bar-pace" style:left={width(m.pacePct)}></div>
    </div>
    <div class="bar-legend">
      <span class="num">{dollars(m.spent)} of {dollars(m.planned)} spent</span>
      <span class:warm={m.paceDiffRounded >= 1000} class:cool={m.paceDiffRounded <= -1000}>{paceText}</span>
    </div>
  </section>

  <a href={href('/afford')} class="afford">
    <Icon name="question" size={20} stroke="#FFFFFF" />
    <span class="grow">Can I afford it?</span>
    <span class="check display">Check</span>
  </a>

  {#each due as r (r.id)}
    <section class="notice remind" aria-live="polite">
      <span><b>Payday's here.</b> You wanted to check {r.label.toLowerCase() === 'this purchase' ? 'a purchase' : r.label} for {dollars(r.amount)}.</span>
      <span class="r-btns">
        <button type="button" class="btn sm" onclick={() => reminders.remove(r.id)}>Dismiss</button>
        <a class="btn blue sm" href={href(`/afford?amount=${r.amount}&what=${encodeURIComponent(r.label === 'This purchase' ? '' : r.label)}`)} onclick={() => reminders.remove(r.id)}>Check again</a>
      </span>
    </section>
  {/each}

  {#if m.unreviewed > 0 || m.flags.length > 0}
    <section class="card list" aria-label="Things to look at">
      {#if m.unreviewed > 0}
        <a href={href('/review')} class="row">
          <span class="sq blue num">{m.unreviewed}</span>
          <span class="grow">New {m.unreviewed === 1 ? 'transaction' : 'transactions'} to check</span>
          <span class="small strong-blue">{reviewMinutes} min</span>
        </a>
      {/if}
      {#each m.flags.slice(0, m.unreviewed > 0 ? 2 : 3) as f}
        <a href={href(f.kind === 'goals' ? '/savings' : '/budget')} class="row">
          {#if f.kind === 'bill'}
            <span class="sq grey"><Icon name="calendar" size={15} stroke="#59616A" /></span>
          {:else}
            <span class="sq amber"><Icon name="alert" size={15} stroke="#B4530C" weight={2.2} /></span>
          {/if}
          <span class="grow">{f.text}</span>
          {#if f.amount !== undefined}<span class="small muted num">{dollars(f.amount)}</span>{/if}
        </a>
      {/each}
    </section>
  {/if}

  <section class="card accounts">
    <div class="acc-head">
      <h2 class="h2">Accounts</h2>
      <span class="xs muted">{lastImport ? `Bank balances from your ${date(lastImport)} import` : 'Balances you entered'}</span>
    </div>
    {#each accts as a, i (a.account.id)}
      {@const note = a.account.kind === 'savings' && accts.findIndex((x) => x.account.kind === 'savings') !== i ? { text: 'Savings', tone: 'muted' } : acctNote(a.account.kind, a.balance)}
      <a href={acctHref(a.account.kind)} class="acc">
        <span class="grow col">
          <span class="name">{a.account.name}</span>
          <span class="xs note-{note.tone}">{note.text}</span>
        </span>
        <b class="num" class:neg={a.account.kind !== 'credit' && a.balance < 0}>{money(a.balance, { cents: 'never' })}</b>
      </a>
    {:else}
      <p class="small muted empty">No accounts yet. <a href={href('/settings')}>Add one in Settings</a>.</p>
    {/each}
  </section>
</div>

<style>
  .top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .col { display: flex; flex-direction: column; min-width: 0; }
  .nowrap { white-space: nowrap; }
  .right { display: flex; align-items: center; gap: 2px; flex: none; }
  .gear { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; border-radius: 12px; margin-right: -10px; }

  .safe { background: var(--hero); color: #fff; border-radius: 20px; padding: 18px 18px 16px; display: flex; flex-direction: column; gap: 6px; }
  .soft { color: #c9ced3; }
  .warm { color: #f2b48a; }
  .cool { color: #9fd8b6; }
  .big { font-size: 52px; line-height: 1; letter-spacing: -0.01em; }
  .bar { position: relative; height: 10px; background: #343b43; border-radius: 99px; margin-top: 10px; }
  .bar-fill { height: 10px; background: var(--hero-fill); border-radius: 99px; }
  .bar-pace { position: absolute; top: -4px; width: 2px; height: 18px; background: #7fb2ff; margin-left: -1px; }
  .bar-legend { display: flex; justify-content: space-between; font-size: 12px; color: #c9ced3; gap: 8px; }

  .afford { display: flex; align-items: center; gap: 12px; height: 56px; padding: 0 12px 0 16px; background: var(--blue-bg); border-radius: 16px; color: #fff; }
  .afford:hover { background: var(--blue-bg-hover); color: #fff; }
  .grow { flex: 1; min-width: 0; font-weight: 600; }
  .row .grow { font-weight: 400; }
  .check { background: rgba(255, 255, 255, 0.16); border-radius: 10px; padding: 6px 12px; font-size: 15px; }

  .card.list { padding: 6px 14px; }
  .sq { width: 26px; height: 26px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700; flex: none; }
  .sq.blue { background: var(--blue-tint); color: var(--blue); }
  .sq.grey { background: var(--chip); }
  .sq.amber { background: var(--amber-tint); }
  .strong-blue { color: var(--blue); font-weight: 600; }

  .accounts { padding: 10px 14px 4px; }
  .acc-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding-bottom: 2px; }
  .acc { display: flex; align-items: center; gap: 12px; min-height: 48px; color: var(--ink); border-top: 1px solid var(--line2); }
  .acc:hover { color: var(--ink); }
  .acc .grow { font-weight: 400; }
  .name { font-size: 14px; font-weight: 600; }
  .note-muted { color: var(--muted); }
  .note-amber { color: var(--amber); }
  .note-green { color: var(--green); }
  .note-red, .neg { color: var(--red); }
  .acc b { white-space: nowrap; }
  .empty { padding: 10px 0; }
  .remind { display: flex; flex-direction: column; gap: 10px; }
  .r-btns { display: flex; gap: 8px; justify-content: flex-end; }
</style>
