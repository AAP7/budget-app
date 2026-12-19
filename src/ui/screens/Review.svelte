<script lang="ts">
  import { app, store } from '../session.svelte';
  import { href } from '../router.svelte';
  import { toast } from '../toast.svelte';
  import { money, date } from '../lib/fmt';
  import { getImportInfo, type ImportInfo } from '../lib/importInfo';
  import { guessCategory, suggestRuleAfter } from '../../core/rules';
  import { activeCategories, resolveCategory } from '../../core/money';
  import { loadPrivacyWords } from '../lib/privacyWords';
  import type { Rule, Txn } from '../../core/types';

  // A rule is never offered with one of the person's "words to always remove" in it.
  let ownerWords: string[] = [];
  loadPrivacyWords(store()).then((w) => (ownerWords = w)).catch(() => {});

  let info = $state<ImportInfo | undefined>(undefined);
  getImportInfo().then((i) => (info = i));

  // Txns skipped with "Not now" go to the back of the line for this visit.
  let skipped = $state<string[]>([]);
  let doneCount = $state(0);

  const queue = $derived.by(() => {
    const list = Object.values(app.state.txns)
      .filter((t) => !t.reviewed)
      .sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? 1 : -1));
    const rank = (t: Txn) => skipped.indexOf(t.id);
    return [...list.filter((t) => rank(t) < 0), ...list.filter((t) => rank(t) >= 0).sort((a, b) => rank(a) - rank(b))];
  });
  const current = $derived(queue[0] ?? null);
  // Newest imported txn date, used when no import summary was saved (e.g. example data).
  const lastImportDate = $derived.by(() => {
    let d = '';
    for (const t of Object.values(app.state.txns)) if (t.importKey && !t.reviewed && t.date > d) d = t.date;
    return d;
  });
  const rest = $derived(queue.slice(1));
  const total = $derived(queue.length + doneCount);

  const guess = $derived(current ? guessCategory(app.state, current.payee, current.accountId, current.amount) : null);
  /** What the app suggested for the current txn (its stored category, else the guess). */
  const suggested = $derived(current ? (resolveCategory(app.state, current.categoryId)?.id ?? guess?.categoryId ?? null) : null);
  let pick = $state<string | null>(null);
  let oneOff = $state(false);
  let showAll = $state(false);
  let currentId = '';
  $effect(() => {
    // New card: reset choices to the suggestion.
    if (current && current.id !== currentId) {
      currentId = current.id;
      pick = suggested;
      oneOff = !!current.oneOff;
      showAll = false;
    }
  });

  const reasonText = $derived(
    current && current.categoryId && guess?.categoryId !== resolveCategory(app.state, current.categoryId)?.id
      ? 'guessed for you'
      : (guess?.reason ?? 'Pick one').replace(/^./, (c) => c.toLowerCase()),
  );

  const isIncome = $derived((current?.amount ?? 0) > 0);
  const allCats = $derived(activeCategories(app.state));
  const chipCats = $derived.by(() => {
    const groups = isIncome ? ['income', 'transfer', 'savings', 'everyday'] : ['everyday', 'bills'];
    const base = allCats.filter((c) => groups.includes(c.group));
    // The suggestion first, then the most used categories.
    const uses = new Map<string, number>();
    for (const t of Object.values(app.state.txns)) if (t.categoryId) uses.set(t.categoryId, (uses.get(t.categoryId) ?? 0) + 1);
    const ranked = [...base].sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0));
    const first = suggested ? allCats.find((c) => c.id === suggested) : null;
    const chosen = pick ? allCats.find((c) => c.id === pick) : null;
    const top = [first, ...ranked].filter((c, i, arr): c is NonNullable<typeof c> => !!c && arr.findIndex((x) => x?.id === c.id) === i).slice(0, 3);
    const list = chosen && !top.some((c) => c.id === chosen.id) ? [...top.slice(0, 2), chosen] : top;
    return showAll ? allCats : list;
  });

  const acct = $derived(current ? app.state.accounts[current.accountId] : null);

  // "Always do this?" after the same correction twice.
  let offer = $state<{ rule: Rule; payee: string; catName: string } | null>(null);

  async function looksRight() {
    if (!current) return;
    const t = current;
    const before = { categoryId: t.categoryId, reviewed: t.reviewed, oneOff: t.oneOff ?? false };
    const corrected = pick !== suggested;
    const chosen = pick;
    await store().patch('txns', t.id, { categoryId: chosen, reviewed: true, oneOff });
    doneCount++;
    skipped = skipped.filter((id) => id !== t.id);
    toast.show(`${t.payee} saved.`, {
      label: 'Undo',
      run: async () => { await store().patch('txns', t.id, before); doneCount = Math.max(0, doneCount - 1); },
    });
    if (corrected && chosen) {
      const rule = suggestRuleAfter(app.state, t.payee, chosen, { ownerWords });
      if (rule) offer = { rule, payee: t.payee, catName: resolveCategory(app.state, chosen)?.name ?? '' };
    }
  }

  function notNow() {
    if (!current) return;
    skipped = [...skipped.filter((id) => id !== current!.id), current.id];
  }

  async function acceptAll() {
    const s = store();
    // Rows imported before your rules existed get the rule's guess now, the same one shown in the list.
    const list = rest.map((t) => ({ t, cat: guessFor(t) })).filter((x): x is { t: Txn; cat: string } => !!x.cat);
    await s.batch(async () => {
      for (const { t, cat } of list) await s.patch('txns', t.id, t.categoryId ? { reviewed: true } : { categoryId: cat, reviewed: true });
    });
    doneCount += list.length;
    toast.show(`Accepted ${list.length} ${list.length === 1 ? 'guess' : 'guesses'}.`, {
      label: 'Undo',
      run: async () => {
        await s.batch(async () => { for (const { t } of list) await s.patch('txns', t.id, t.categoryId ? { reviewed: false } : { categoryId: null, reviewed: false }); });
        doneCount = Math.max(0, doneCount - list.length);
      },
    });
  }

  async function saveRule() {
    if (!offer) return;
    const r = offer.rule;
    await store().put('rules', { id: r.id, match: r.match, categoryId: r.categoryId });
    toast.show(`Done. ${offer.payee} will go in ${offer.catName} from now on.`);
    offer = null;
  }

  /** The stored category, else what your rules and history guess now. */
  const guessFor = (t: Txn) => resolveCategory(app.state, t.categoryId)?.id ?? guessCategory(app.state, t.payee, t.accountId, t.amount).categoryId ?? null;
  const catName = (t: Txn) => {
    const id = guessFor(t);
    return id ? (resolveCategory(app.state, id)?.name ?? null) : null;
  };
  const guessedCount = $derived(rest.filter((t) => guessFor(t)).length);
</script>

<div class="screen tabbed">
  <div class="head">
    <span class="small muted">
      {#if info}From your {date(info.date)} import{#if info.duplicates} · {info.duplicates} {info.duplicates === 1 ? 'duplicate' : 'duplicates'} skipped{/if}{:else if lastImportDate}From your {date(lastImportDate)} import{:else}Check what came in{/if}
    </span>
    <h1 class="h1" aria-live="polite">{queue.length ? `${queue.length} new to check` : 'All caught up'}</h1>
  </div>
  <div class="progress" role="progressbar" aria-label="Checked" aria-valuemin={0} aria-valuemax={total} aria-valuenow={doneCount} aria-valuetext="{doneCount} of {total} checked">
    <div style:width="{total ? ((doneCount + (queue.length ? 1 : 0)) / total) * 100 : 100}%"></div>
  </div>

  {#if offer}
    <section class="notice offer" aria-live="polite">
      <span>Always put <b>{offer.payee}</b> in <b>{offer.catName}</b>?</span>
      <div class="offer-btns">
        <button type="button" class="btn sm" onclick={() => (offer = null)}>No thanks</button>
        <button type="button" class="btn blue sm" onclick={saveRule}>Always do this</button>
      </div>
    </section>
  {/if}

  {#if current}
    <section class="card lg txn" aria-label="Transaction to check">
      <div class="t-top">
        <div class="col">
          <b class="payee">{current.payee}</b>
          <span class="small muted">{date(current.date, 'weekdayShort') + (acct ? ` · ${acct.name}` : '')}</span>
        </div>
        <b class="display amt num">{money(current.amount, { cents: 'always' })}</b>
      </div>
      <div class="col gap8">
        <span class="small muted" id="cat-label">Category · {reasonText}</span>
        <div role="group" aria-labelledby="cat-label" class="chips">
          {#each chipCats as c (c.id)}
            <button type="button" class="chip" aria-pressed={pick === c.id} onclick={() => (pick = c.id)}>{c.name}</button>
          {/each}
          {#if !showAll}
            <button type="button" class="chip more" onclick={() => (showAll = true)}>More…</button>
          {/if}
        </div>
      </div>
      <label class="oneoff">
        <input type="checkbox" bind:checked={oneOff} />
        <span>One-off <span class="muted">· keep it out of my usual month</span></span>
      </label>
      <div class="btns">
        <button type="button" class="btn" onclick={notNow} disabled={queue.length < 2}>Not now</button>
        <button type="button" class="btn dark" onclick={looksRight} disabled={!pick}>Looks right</button>
      </div>
    </section>

    {#if rest.length}
      <section class="card next">
        <div class="next-head">
          <h2 class="h2">Up next</h2>
          {#if rest.length > 4}<span class="small muted">+{rest.length - 4} more{guessedCount ? ' · guessed for you' : ''}</span>{/if}
        </div>
        {#each rest.slice(0, 4) as t (t.id)}
          {@const name = catName(t)}
          <div class="n-row">
            <span class="desc">{t.payee}</span>
            <span class="pill" class:amber={!name}>{name ?? 'Pick one'}</span>
            <b class="num n-amt">{money(t.amount, { cents: 'always' })}</b>
          </div>
        {/each}
        {#if guessedCount > 0}
          <button type="button" class="btn outline-blue sm accept" onclick={acceptAll}>Accept all {guessedCount} {guessedCount === 1 ? 'guess' : 'guesses'}</button>
        {/if}
      </section>
    {/if}
  {:else}
    <section class="card lg empty">
      <p>Nothing new to check. Import a bank file or add a transaction and it will show up here.</p>
      <div class="btns">
        <a class="btn" href={href('/import')}>Import</a>
        <a class="btn dark" href={href('/')}>Home</a>
      </div>
    </section>
  {/if}
</div>

<style>
  .head { display: flex; flex-direction: column; gap: 2px; }
  .progress { height: 6px; background: var(--line); border-radius: 99px; }
  .progress div { height: 6px; background: var(--blue-bg); border-radius: 99px; transition: width 0.25s; }
  .txn { display: flex; flex-direction: column; gap: 14px; box-shadow: 0 2px 10px var(--shadow); }
  .t-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .col { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .gap8 { gap: 8px; }
  .payee { font-size: 18px; overflow-wrap: anywhere; }
  .amt { font-size: 24px; white-space: nowrap; }
  .more { color: var(--muted); }
  .oneoff { display: flex; align-items: center; gap: 10px; font-size: 14px; min-height: 44px; border-top: 1px solid var(--line); padding-top: 6px; }
  .oneoff input { width: 20px; height: 20px; margin: 0; accent-color: var(--blue); }
  .btns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .next { padding: 6px 14px 12px; display: flex; flex-direction: column; }
  .next-head { display: flex; justify-content: space-between; align-items: center; min-height: 40px; }
  .n-row { display: flex; align-items: center; gap: 10px; min-height: 42px; border-top: 1px solid var(--line2); font-size: 14px; }
  .desc { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .n-amt { min-width: 78px; text-align: right; white-space: nowrap; flex: none; }
  .n-row .pill { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; }
  .accept { margin-top: 8px; border-radius: 12px; }
  .offer { display: flex; flex-direction: column; gap: 10px; }
  .offer-btns { display: flex; gap: 8px; justify-content: flex-end; }
  .empty { display: flex; flex-direction: column; gap: 14px; }
</style>
