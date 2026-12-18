<script lang="ts">
  import { untrack } from 'svelte';
  import { parseMoney, centsToInput } from '../lib/money';
  let {
    cents = $bindable(0),
    label,
    id,
    placeholder = '0',
    hideLabel = false,
    large = false,
  }: { cents?: number; label: string; id?: string; placeholder?: string; hideLabel?: boolean; large?: boolean } = $props();

  let text = $state(untrack(() => (cents ? centsToInput(cents) : '')));
  const uid = untrack(() => id) ?? 'm' + Math.random().toString(36).slice(2, 8);
  // Keep text in step when the value is changed from outside.
  $effect(() => {
    const c = cents;
    untrack(() => {
      if (parseMoney(text) !== c && !(c === 0 && text === '')) text = c ? centsToInput(c) : '';
    });
  });
  function oninput(e: Event) {
    text = (e.target as HTMLInputElement).value;
    cents = parseMoney(text) ?? 0;
  }
</script>

<div class="field">
  <label for={uid} class:sr-only={hideLabel}>{label}</label>
  <div class="wrap" class:large>
    <span class="cur" aria-hidden="true">$</span>
    <input id={uid} class="input num" class:large inputmode="decimal" autocomplete="off" {placeholder} value={text} {oninput} />
  </div>
</div>

<style>
  .wrap { position: relative; }
  .cur { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
  .wrap input { padding-left: 24px; }
  .wrap.large .cur { font-family: var(--display); font-size: 36px; font-weight: 700; color: var(--ink); left: 0; }
  input.large {
    border: 0; padding: 0 0 0 26px; background: transparent; font-family: var(--display); font-size: 44px; font-weight: 700;
    min-height: 56px; box-shadow: none;
  }
</style>
