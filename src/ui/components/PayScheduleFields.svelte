<script lang="ts">
  // How often pay arrives and how much: used by the Onboarding pay step and Settings → Pay.
  import MoneyField from './MoneyField.svelte';
  import { addDays, nextPayDates, paychecksPerMonth, MAX_EVERY_DAYS, MIN_EVERY_DAYS } from '../../core/dates';
  import { date, dollars } from '../lib/fmt';
  import { PAY_CHOICES, LAST_DAY, asksPaycheck, dayLabel, monthlyFromForm, scheduleFromForm, type PayForm } from '../lib/payForm';
  import type { ISODate } from '../../core/types';

  let { form = $bindable(), today }: { form: PayForm; today: ISODate } = $props();

  const uid = 'pay' + Math.random().toString(36).slice(2, 8);
  const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

  const result = $derived(scheduleFromForm(form, today));
  const schedule = $derived('schedule' in result ? result.schedule : null);
  const monthly = $derived(monthlyFromForm(form, schedule));
  const repeating = $derived(!!schedule && schedule.kind !== 'monthlyDays');
  // Paydays from today on (a payday today counts), so the person can check them.
  const upcoming = $derived(schedule ? nextPayDates(addDays(today, -1), schedule, 3) : []);
  const perMonthText = $derived.by(() => {
    if (!schedule) return '';
    const n = paychecksPerMonth(schedule);
    if (schedule.kind === 'weekly') return 'Most months have 4 paychecks, a few have 5.';
    if (schedule.kind === 'biweekly') return 'Most months have 2 paychecks, a couple have 3.';
    if (schedule.kind === 'everyNDays') {
      const lo = Math.floor(n);
      if (lo < 1) return 'Some months have no paycheck.';
      return `Months have ${lo} or ${lo + 1} paychecks.`;
    }
    return '';
  });

  function toggleDay(d: number) {
    form.customDays = form.customDays.includes(d) ? form.customDays.filter((x) => x !== d) : [...form.customDays, d].sort((a, b) => a - b);
  }
</script>

<div class="pay">
  <fieldset class="group">
    <legend class="lbl">How often are you paid?</legend>
    <div class="chips seg">
      {#each PAY_CHOICES as c (c.id)}
        <label class="chip opt">
          <input class="sr-only" type="radio" name="{uid}-choice" value={c.id} bind:group={form.choice} />
          {c.label}
        </label>
      {/each}
    </div>
  </fieldset>

  {#if form.choice === 'custom'}
    <fieldset class="group">
      <legend class="sr-only">Custom schedule</legend>
      <div class="modes">
        <label class="mode"><input class="sr-only" type="radio" name="{uid}-mode" value="every" bind:group={form.customMode} />Every few days</label>
        <label class="mode"><input class="sr-only" type="radio" name="{uid}-mode" value="dates" bind:group={form.customMode} />On set dates</label>
      </div>
    </fieldset>
  {/if}

  {#if form.choice === 'custom' && form.customMode === 'every'}
    <div class="every">
      <label for="{uid}-every">Every</label>
      <input id="{uid}-every" class="input num n" type="number" inputmode="numeric" min={MIN_EVERY_DAYS} max={MAX_EVERY_DAYS} step="1" bind:value={form.everyDays} />
      <span>days</span>
    </div>
  {/if}

  {#if form.choice === 'weekly' || form.choice === 'biweekly' || (form.choice === 'custom' && form.customMode === 'every')}
    <label class="field">
      <span>When is your next payday?</span>
      <input class="input" type="date" bind:value={form.nextPayday} min={addDays(today, -366)} max={addDays(today, 366)} />
    </label>
  {:else if form.choice === 'twice'}
    <div class="form-grid">
      <label class="field">
        <span>First payday</span>
        <select class="input" bind:value={form.twice[0]}>
          {#each DAYS as d}<option value={d}>{dayLabel(d)}</option>{/each}
        </select>
      </label>
      <label class="field">
        <span>Second payday</span>
        <select class="input" bind:value={form.twice[1]}>
          {#each DAYS as d}<option value={d}>{dayLabel(d)}</option>{/each}
        </select>
      </label>
    </div>
  {:else if form.choice === 'monthly'}
    <label class="field">
      <span>Day of the month you're paid</span>
      <select class="input" bind:value={form.monthlyDay}>
        {#each DAYS as d}<option value={d}>{dayLabel(d)}</option>{/each}
      </select>
    </label>
  {:else}
    <div class="group">
      <span class="lbl" id="{uid}-days">Days of the month you're paid</span>
      <div class="days" role="group" aria-labelledby="{uid}-days">
        {#each DAYS as d}
          <button
            type="button"
            class="day num"
            class:last={d === LAST_DAY}
            aria-pressed={form.customDays.includes(d)}
            aria-label={d === LAST_DAY ? 'Last day of the month' : dayLabel(d)}
            onclick={() => toggleDay(d)}>{d === LAST_DAY ? 'Last' : d}</button>
        {/each}
      </div>
    </div>
  {/if}

  {#if asksPaycheck(form)}
    <MoneyField bind:cents={form.paycheck} label="How much is each paycheck?" />
  {:else}
    <MoneyField bind:cents={form.monthlyPay} label="Take-home pay per month" />
  {/if}

  {#if schedule && monthly > 0 && asksPaycheck(form)}
    <p class="sum" aria-live="polite">
      {repeating ? 'About' : "That's"} <b class="num">{dollars(monthly)}</b> a month{perMonthText ? '. ' : '.'}{perMonthText}
    </p>
  {:else if perMonthText}
    <p class="sum">{perMonthText}</p>
  {/if}

  {#if upcoming.length}
    <div class="preview">
      <span class="lbl" id="{uid}-next">Your next paydays</span>
      <ul aria-labelledby="{uid}-next">
        {#each upcoming as d (d)}<li class="pill num">{date(d, 'weekdayShort')}</li>{/each}
      </ul>
    </div>
  {/if}
</div>

<style>
  .pay { display: flex; flex-direction: column; gap: 14px; }
  .group { display: flex; flex-direction: column; gap: 8px; border: 0; padding: 0; margin: 0; min-width: 0; }
  .lbl { font-size: 13px; color: var(--muted); padding: 0; }
  .opt { display: inline-flex; align-items: center; cursor: pointer; user-select: none; }
  .opt:has(input:checked) { border: 2px solid var(--blue-bg); background: var(--blue-tint); color: var(--blue-dark); font-weight: 600; }
  .opt:has(input:focus-visible) { outline: 3px solid var(--blue); outline-offset: 2px; }
  .modes { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; border-radius: 14px; background: var(--chip); }
  .mode {
    min-height: 44px; display: flex; align-items: center; justify-content: center; border-radius: 10px; font-size: 14px;
    font-weight: 500; color: var(--muted2); cursor: pointer; user-select: none; text-align: center;
  }
  .mode:has(input:checked) { background: var(--card); color: var(--ink); font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12); }
  .mode:has(input:focus-visible) { outline: 3px solid var(--blue); outline-offset: 2px; }
  .every { display: flex; align-items: center; gap: 10px; font-size: 15px; }
  .every .n { width: 84px; text-align: center; }
  .days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; }
  .day {
    min-height: 44px; border-radius: 12px; border: 1px solid var(--border); background: var(--card); font-size: 15px; padding: 0;
  }
  .day.last { grid-column: span 2; font-size: 14px; }
  .day[aria-pressed='true'] { border: 2px solid var(--blue-bg); background: var(--blue-tint); color: var(--blue-dark); font-weight: 600; }
  .sum { margin: -4px 0 0; font-size: 14px; color: var(--muted2); line-height: 1.45; }
  .preview { display: flex; flex-direction: column; gap: 8px; }
  .preview ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px; }
  .preview .pill { font-size: 13px; padding: 6px 10px; }
</style>
