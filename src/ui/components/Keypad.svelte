<script lang="ts">
  // Money keypad: digits fill cents from the right (6, 8, 5 → $6.85).
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  // replaceFirst: the first digit starts a new amount (editing a saved one); delete still trims it.
  let { cents = $bindable(0), maxDigits = 9, replaceFirst = false }: { cents?: number; maxDigits?: number; replaceFirst?: boolean } = $props();
  let fresh = untrack(() => replaceFirst);

  function press(k: string) {
    let d = cents > 0 && !(fresh && k !== 'del') ? String(cents) : '';
    fresh = false;
    if (k === 'del') d = d.slice(0, -1);
    else d = (d + k).replace(/^0+/, '');
    if (d.length > maxDigits) return;
    cents = parseInt(d || '0', 10);
  }
  // A hardware keyboard works too (on a PC), unless the person is typing in a field.
  function onkey(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^\d$/.test(e.key)) { press(e.key); e.preventDefault(); }
    else if (e.key === 'Backspace') { press('del'); e.preventDefault(); }
  }
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', 'del'];
</script>

<svelte:window onkeydown={onkey} />

<div class="pad">
  {#each keys as k}
    {#if k === 'del'}
      <button type="button" aria-label="Delete" onclick={() => press('del')}><Icon name="del" size={22} /></button>
    {:else}
      <button type="button" onclick={() => press(k)}>{k}</button>
    {/if}
  {/each}
</div>

<style>
  .pad { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  button {
    height: 50px; border: 0; border-radius: 12px; background: var(--card); font-size: 22px; font-weight: 500;
    display: flex; align-items: center; justify-content: center; font-variant-numeric: tabular-nums;
  }
  button:active { background: var(--line); }
</style>
