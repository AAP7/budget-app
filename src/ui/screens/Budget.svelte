<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import { app } from '../session.svelte';
  import { href, router } from '../router.svelte';
  import { money, dollars, date, width } from '../lib/fmt';
  import { monthSummary, allocations } from '../../core/money';
  import { latestPaycheck } from '../../core/receipt';
  import { addMonths, diffMonths, monthEnd, monthOf, weekday, monthStart, payScheduleOf } from '../../core/dates';
  import { formatDate } from '../../core/format';
  import { earliestMonth, expectedMatchesPlan, monthOverview } from '../../core/overview';

  // 0 = this month; −1 = last month, … Past months are seen "as of" their last day.
  // #/budget?m=YYYY-MM opens a past month (coming back from that month's overview).
  const asked = router.current.query.get('m') ?? '';
  const startMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) && asked >= earliestMonth(app.state, app.today) ? asked : monthOf(app.today);
  let offset = $state(Math.min(0, diffMonths(monthOf(app.today), startMonth)));
  const viewDate = $derived(offset === 0 ? app.today : monthEnd(addMonths(monthOf(app.today), offset)));
  const m = $derived(monthSummary(app.state, viewDate));
  const current = $derived(offset === 0);
  const paycheck = $derived(latestPaycheck(app.state));

  // Is there any data in the previous month? (limits the back button)
  const earliest = $derived(earliestMonth(app.state, app.today));
  const canGoBack = $derived(addMonths(monthOf(viewDate), -1) >= earliest);

  // The month's money in, shown as the last row of the pay card and opening the month screen.
  // "of $expected" only when it is about the pay shown above (not in a 3-paycheck month).
  const ov = $derived(monthOverview(app.state, monthOf(viewDate), app.today));
  const inAmount = $derived(
    current && ov.outlook && ov.outlook.expected > ov.moneyIn && expectedMatchesPlan(ov.outlook, m.pay.monthlyPay)
      ? `${dollars(ov.moneyIn)} of ${dollars(ov.outlook.expected)}`
      : dollars(ov.moneyIn),
  );

  const weekEndLabel = $derived(
    m.week.end === m.monthEnd && weekday(m.week.end) !== 0 ? date(m.week.end) : formatDate(m.week.end, 'weekday', app.state.settings.locale),
  );

  const billsText = $derived.by(() => {
    const unpaid = m.unpaidBills;
    if (!m.bills.length) return 'none yet';
    if (!unpaid.length) return 'all paid';
    if (unpaid.length === m.bills.length) return 'none paid yet';
    if (unpaid.length <= 2) return `all paid but ${unpaid.map((b) => b.category.name.toLowerCase()).join(' and ')}`;
    return `${unpaid.length} still to pay`;
  });

  // One-off purchases this month.
  const oneOffs = $derived.by(() => {
    const start = monthStart(viewDate), end = m.monthEnd;
    return Object.values(app.state.txns)
      .filter((t) => t.oneOff && !t.deleted && t.amount < 0 && t.date >= start && t.date <= end)
      .map((t) => {
        const cat = allocations(app.state, t)[0]?.category;
        return { id: t.id, payee: t.payee, amount: -t.amount, fromSavings: cat?.group === 'savings' };
      });
  });
  const oneOffText = $derived(
    oneOffs.length === 0
      ? 'None this month'
      : oneOffs.length === 1
        ? `${oneOffs[0].payee} ${dollars(oneOffs[0].amount)}${oneOffs[0].fromSavings ? ' · from savings' : ''}`
        : `${oneOffs.length} · ${dollars(oneOffs.reduce((n, o) => n + o.amount, 0))}`,
  );

  const p = $derived(m.pay);
  const splitLabel = $derived(
    `Pay split: fixed bills ${dollars(p.bills)}, everyday ${dollars(p.everyday)}, savings ${dollars(p.savings)}, ` +
      (p.overPlanned ? `over-planned by ${dollars(-p.notPlanned)}` : `not planned yet ${dollars(p.notPlanned)}`),
  );
  const dayPace = $derived(m.dayOfMonth / m.daysInMonth);
</script>

<div class="screen tabbed tight">
  <div class="head">
    <div class="topbar">
      <button type="button" class="back" aria-label="Previous month" disabled={!canGoBack} onclick={() => offset--}>
        <Icon name="back" size={18} stroke="#14181D" />
      </button>
      <h1 class="h1">{date(viewDate, 'month')} plan</h1>
      {#if !current}
        <button type="button" class="back" aria-label="Next month" onclick={() => offset++}><Icon name="chevron" size={18} stroke="#14181D" /></button>
      {/if}
    </div>
    <a href={href('/settings?section=categories')} class="btn sm edit" aria-label="Edit categories and budgets">Edit</a>
  </div>

  {#if current}
    <section aria-label="This week" class="card week">
      <div class="cell">
        <span class="xs muted">Free to spend this week</span>
        <b class="display num n28" aria-live="polite">{dollars(m.week.free)}</b>
        <span class="xs muted">until {weekEndLabel} · part of {dollars(m.safeToSpend)}</span>
      </div>
      <div class="cell">
        <span class="xs muted">Spent this week</span>
        <b class="display num n28">{dollars(m.week.spent)}</b>
        <span class="xs muted">of this week's {dollars(m.week.total)}</span>
      </div>
    </section>
  {:else}
    <p class="notice">Looking back at {date(viewDate, 'month')}. Numbers are as of {date(viewDate)}.</p>
  {/if}

  <section class="card pay">
    <div class="pay-head"><span class="muted">{payScheduleOf(app.state.plan).kind === 'monthlyDays' ? 'Pay this month' : 'Pay per month, on average'}</span><b class="num">{dollars(p.monthlyPay)}</b></div>
    <div class="split" role="img" aria-label={splitLabel}>
      {#if p.bills > 0}<div style:flex={p.bills} class="s-bills"></div>{/if}
      {#if p.everyday > 0}<div style:flex={p.everyday} class="s-every"></div>{/if}
      {#if p.savings > 0}<div style:flex={p.savings} class="s-save"></div>{/if}
      {#if p.notPlanned > 0}<div style:flex={p.notPlanned} class="s-free"></div>{/if}
    </div>
    <div class="legend">
      <span><i class="s-bills"></i>Fixed bills <b class="num">{dollars(p.bills)}</b></span>
      <span><i class="s-every"></i>Everyday <b class="num">{dollars(p.everyday)}</b></span>
      <span><i class="s-save"></i>To savings <b class="num">{dollars(p.savings)}</b></span>
      {#if p.overPlanned}
        <span class="over"><i class="s-over"></i>Over-planned <b class="num">{dollars(-p.notPlanned)}</b></span>
      {:else}
        <span><i class="s-free"></i>Not planned yet <b class="num">{dollars(p.notPlanned)}</b></span>
      {/if}
    </div>
    <a href={href(current ? '/month' : `/month/${ov.month}`)} class="r link in-row">
      <span class="label">{current ? 'In so far' : 'Came in'} <span class="nw">· {inAmount}</span></span>
      <span class="see">See the month</span>
    </a>
  </section>

  <section class="card every">
    <div class="every-head">
      <h2 class="h2">Everyday</h2>
      <span class="small muted">{dollars(m.safeToSpend)} left{current ? " · line = today's pace" : ''}</span>
    </div>
    {#each m.everyday as c (c.id)}
      <div class="cat">
        <div class="cat-top">
          <span class="cat-name">{c.name}</span>
          {#if c.category === null}
            <span class="num muted amt">{dollars(c.spent)} spent · <b class="warn">no category yet</b></span>
          {:else if c.budget === 0}
            <span class="num muted amt">{dollars(c.spent)} spent · <b class:warn={c.spent > 0}>no budget yet</b></span>
          {:else}
            <span class="num muted amt">
              {dollars(c.spent)} of {dollars(c.budget)} ·
              <b class:warn={c.warn}>{c.left < 0 ? `${dollars(-c.left)} over` : `${c.warn ? 'Only ' : ''}${dollars(c.left)} left`}</b>
            </span>
          {/if}
        </div>
        <div class="track" role="img" aria-label="{c.name}: {Math.round(c.pct * 100)}% used{current ? `, pace is ${Math.round(dayPace * 100)}%` : ''}">
          <div class="fill" class:amber={c.warn} style:width={width(c.pct)}></div>
          {#if current}<div class="pace" style:left={width(dayPace)}></div>{/if}
        </div>
      </div>
    {:else}
      <p class="small muted empty">No everyday categories yet. <a href={href('/settings?section=categories')}>Add some</a>.</p>
    {/each}
  </section>

  <section class="card rows">
    <div class="r">
      <span class="label">Fixed bills</span>
      <span class="muted">{dollars(m.billsPlanned)} · <b class:green={m.unpaidBills.length === 0 && m.bills.length > 0} class:okish={m.unpaidBills.length > 0 && m.unpaidBills.length < m.bills.length}>{billsText}</b></span>
    </div>
    <div class="r">
      <span class="label">One-offs</span>
      <span class="muted">{oneOffText}</span>
    </div>
    {#if paycheck}
      <a href={href(`/receipt/${encodeURIComponent(paycheck.id)}`)} class="r link">
        <span class="label">Last paycheck · {dollars(paycheck.amount)}</span>
        <span class="see">See where it went</span>
      </a>
    {:else}
      <div class="r"><span class="label">Last paycheck</span><span class="muted">None yet</span></div>
    {/if}
  </section>
</div>

<style>
  .head { display: flex; justify-content: space-between; align-items: center; }
  .topbar .back { margin-left: 0; }
  @media (max-width: 359px) {
    .topbar .back { margin-left: -12px; }
    .legend { grid-template-columns: minmax(0, 1fr); }
  }
  .edit, .edit:hover { color: var(--ink); }
  .topbar .back:disabled { opacity: 0.3; }
  .week { padding: 14px 16px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .cell { display: flex; flex-direction: column; gap: 2px; }
  .n28 { font-size: 28px; }

  .pay { display: flex; flex-direction: column; gap: 10px; }
  .pay-head { display: flex; justify-content: space-between; font-size: 14px; }
  .split { display: flex; height: 14px; border-radius: 99px; overflow: hidden; gap: 2px; background: var(--track); }
  .legend { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 14px; font-size: 13px; }
  .legend span { display: flex; align-items: center; gap: 6px; }
  .legend b { margin-left: auto; }
  .legend i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
  .s-bills { background: var(--seg-bills); }
  .s-every { background: var(--seg-every); }
  .s-save { background: var(--green); }
  .s-free { background: var(--seg-free); }
  .s-over { background: var(--amber); }
  .over { color: var(--amber-text); }

  .every { padding: 6px 14px 10px; }
  .every-head { display: flex; justify-content: space-between; align-items: center; min-height: 40px; gap: 8px; }
  .cat { display: flex; flex-direction: column; gap: 6px; padding: 5px 0; border-top: 1px solid var(--line2); }
  .cat-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; font-size: 14px; gap: 2px 8px; }
  .cat-name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
  .amt { white-space: nowrap; margin-left: auto; }
  .cat-top b { color: var(--ink); }
  .cat-top b.warn { color: var(--amber); }
  .empty { padding: 8px 0; }

  .rows { padding: 4px 14px; }
  .r { display: flex; justify-content: space-between; align-items: center; gap: 10px; min-height: 46px; font-size: 14px; border-bottom: 1px solid var(--line2); color: var(--ink); }
  .r:last-child { border-bottom: 0; }
  .r .muted { text-align: right; }
  .label { font-weight: 600; }
  .green { color: var(--green); }
  .okish { color: var(--green); }
  .see { color: var(--blue); font-weight: 600; white-space: nowrap; }
  .nw { white-space: nowrap; }
  .in-row { margin: 0 0 -10px; border-top: 1px solid var(--line2); border-bottom: 0; }
</style>
