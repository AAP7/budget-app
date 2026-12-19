<script lang="ts">
  import TopBar from '../components/TopBar.svelte';
  import { app, store } from '../session.svelte';
  import { router, go, href } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { dollars, date } from '../lib/fmt';
  import { paycheckReceipt, latestPaycheck } from '../../core/receipt';

  const txnId = $derived(router.current.param ?? latestPaycheck(app.state)?.id ?? '');
  const r = $derived(txnId ? paycheckReceipt(app.state, txnId) : null);
  const DOT: Record<string, string> = { bills: 'var(--seg-bills)', everyday: 'var(--seg-every)', savings: 'var(--green-bg)', notPlanned: 'var(--seg-free)' };

  let accepted = $state(false);
  // Bold the first sentence of the suggestion, as in the design.
  const sugSplit = $derived(r?.suggestion ? r.suggestion.text.indexOf('. ') : -1);
  const sugHead = $derived(r?.suggestion ? (sugSplit > 0 ? r.suggestion.text.slice(0, sugSplit + 1) : '') : '');
  const sugRest = $derived(r?.suggestion ? (sugSplit > 0 ? r.suggestion.text.slice(sugSplit + 1) : r.suggestion.text) : '');

  async function acceptSuggestion() {
    if (!r?.suggestion) return;
    const g = app.state.goals[r.suggestion.goalId];
    if (!g) return;
    const before = g.monthly;
    await store().patch('goals', g.id, { monthly: g.monthly + r.suggestion.monthlyIncrease });
    accepted = true;
    toast.show(`${g.name} now gets ${dollars(g.monthly + r.suggestion.monthlyIncrease)} a month.`, {
      label: 'Undo',
      run: async () => { await store().patch('goals', g.id, { monthly: before }); accepted = false; },
    });
  }

  async function looksRight() {
    if (r && !r.txn.reviewed) await store().patch('txns', r.txn.id, { reviewed: true });
    go('/budget');
  }
</script>

<div class="screen receipt-screen">
  {#if !r}
    <TopBar title="Paycheck receipt" back="/budget" />
    <p class="muted">No paycheck to show yet. When pay arrives (from an import or added as "Got money" in the Pay category), you'll see where every dollar goes.</p>
  {:else}
    <TopBar title="{date(r.date, 'weekdayShort')} · {r.txn.payee}" back="/budget" sub />
    <div>
      <h1 class="display title num">{dollars(r.amount)} arrived</h1>
      <p class="lead">Here's where every dollar went.</p>
    </div>

    <section class="card receipt" aria-label="Where it went">
      {#each r.lines as l (l.key)}
        <div class="line">
          <div class="top">
            <i style:background={DOT[l.key]} aria-hidden="true"></i>
            <span class="name">{l.name}</span>
            <span class="leader" aria-hidden="true"></span>
            <b class="num">{dollars(l.amount)}</b>
          </div>
          <div class="sub num">
            {#if l.items?.length}
              {l.items.map((it) => `${it.name} ${dollars(it.amount)}`).join(' · ')}
            {:else}
              {l.sub}
            {/if}
          </div>
        </div>
      {/each}
      <div class="total">
        <span>Total</span>
        <b class="display num">{dollars(r.amount)}</b>
      </div>
    </section>

    {#if r.short}
      <p class="notice amber">This paycheck was {dollars(r.shortBy)} less than usual.</p>
    {/if}

    {#if r.suggestion && !accepted}
      <section class="suggest">
        <div class="s-text"><b>{sugHead}</b>{sugRest}</div>
        <button type="button" class="btn blue s-btn" onclick={acceptSuggestion}>{r.suggestion.cta}</button>
      </section>
    {/if}

    {#if r.extra}
      <p class="notice green">{r.note}</p>
    {:else}
      <p class="xs muted note">{r.note}</p>
    {/if}

    <div class="end">
      <button type="button" class="btn lg" onclick={looksRight}>Looks right</button>
      <a href={href('/settings?section=plan')} class="btn ghost">Change something</a>
    </div>
  {/if}
</div>

<style>
  .receipt-screen { padding-top: calc(14px + env(safe-area-inset-top)); }
  .title { font-size: 34px; overflow-wrap: anywhere; }
  .s-btn { min-height: 44px; border-radius: 12px; font-size: 15px; padding: 8px 16px; line-height: 1.3; }
  .lead { margin-top: 4px; font-size: 15px; color: var(--muted2); }
  .receipt { border-radius: 18px; padding: 6px 16px; }
  .line { padding: 10px 0; border-bottom: 1px dashed var(--border); }
  .top { display: flex; align-items: baseline; gap: 8px; }
  .top i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
  .name { font-size: 15px; font-weight: 600; }
  .top b { white-space: nowrap; }
  .leader { flex: 1; border-bottom: 1px dotted var(--leader); transform: translateY(-4px); }
  .sub { font-size: 12px; color: var(--muted); margin: 3px 0 0 17px; }
  .total { display: flex; align-items: baseline; padding: 12px 0 10px; }
  .total span { flex: 1; font-size: 15px; font-weight: 700; }
  .total b { font-size: 20px; }
  .suggest { background: var(--blue-tint); border-radius: 16px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  .s-text { font-size: 14px; line-height: 1.45; color: var(--blue-dark); }
  .note { line-height: 1.45; }
  .end { margin-top: auto; display: flex; flex-direction: column; gap: 4px; }
</style>
