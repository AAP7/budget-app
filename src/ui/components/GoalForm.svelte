<script lang="ts">
  import { untrack } from 'svelte';
  import MoneyField from './MoneyField.svelte';
  import type { Goal } from '../../core/types';
  import { addMonths, monthOf } from '../../core/dates';
  import { app } from '../session.svelte';

  let {
    goal = null,
    onsave,
    oncancel,
    onremove,
  }: {
    goal?: Goal | null;
    onsave: (v: { name: string; target: number; saved: number; targetMonth: string; monthly: number }) => void | Promise<void>;
    oncancel: () => void;
    onremove?: () => void | Promise<void>;
  } = $props();

  // The form edits a copy: later changes to `goal` (e.g. from sync) don't overwrite typing.
  const init = untrack(() => goal);
  let name = $state(init?.name ?? '');
  let target = $state(init?.target ?? 0);
  let saved = $state(init?.saved ?? 0);
  let targetMonth = $state(init?.targetMonth ?? addMonths(monthOf(app.today), 12));
  let monthly = $state(init?.monthly ?? 0);
  let error = $state('');

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!name.trim()) { error = 'Give the goal a name.'; return; }
    if (target <= 0) { error = 'Set a target amount.'; return; }
    if (!/^\d{4}-\d{2}$/.test(targetMonth)) { error = 'Pick a month.'; return; }
    await onsave({ name: name.trim(), target, saved, targetMonth, monthly });
  }
</script>

<form class="card gf" onsubmit={submit}>
  <h2 class="h2">{goal ? `Edit ${goal.name}` : 'New goal'}</h2>
  <label class="field"><span>Name</span><input class="input" bind:value={name} maxlength="60" /></label>
  <div class="form-grid">
    <MoneyField bind:cents={target} label="Target" />
    <MoneyField bind:cents={saved} label="Saved so far" />
    <label class="field"><span>By</span><input class="input" type="month" bind:value={targetMonth} /></label>
    <MoneyField bind:cents={monthly} label="Per month" />
  </div>
  <p class="error" role="alert">{error}</p>
  <div class="btns">
    <button type="button" class="btn" onclick={oncancel}>Cancel</button>
    <button type="submit" class="btn dark">{goal ? 'Save' : 'Add goal'}</button>
  </div>
  {#if goal && onremove}
    <button type="button" class="btn ghost danger-text" onclick={onremove}>Delete this goal</button>
  {/if}
</form>

<style>
  .gf { display: flex; flex-direction: column; gap: 12px; }
  .btns { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .danger-text { color: var(--red); }
</style>
