<script lang="ts">
  // Numeric PIN pad. Real buttons, plus a hidden-label input so a hardware keyboard works too.
  import Icon from './Icon.svelte';
  let {
    value = $bindable(''),
    max = 12,
    min = 6,
    label = 'PIN',
    disabled = false,
    onsubmit,
  }: { value?: string; max?: number; min?: number; label?: string; disabled?: boolean; onsubmit?: (pin: string) => void } = $props();

  function press(k: string) {
    if (disabled) return;
    if (k === 'del') value = value.slice(0, -1);
    else if (k === 'ok') { if (value.length >= min) onsubmit?.(value); }
    else if (value.length < max) value += k;
  }
  function onkey(e: KeyboardEvent) {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^\d$/.test(e.key)) { press(e.key); e.preventDefault(); }
    else if (e.key === 'Backspace') { press('del'); e.preventDefault(); }
    else if (e.key === 'Enter') { press('ok'); e.preventDefault(); }
  }
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'];
</script>

<svelte:window onkeydown={onkey} />

<div class="pin">
  <div class="dots" role="img" aria-label="{label}: {value.length} digits entered">
    {#each Array(Math.max(min, value.length)) as _, i}
      <span class="d" class:on={i < value.length}></span>
    {/each}
  </div>
  <div class="pad">
    {#each keys as k}
      {#if k === 'del'}
        <button type="button" class="key" aria-label="Delete" {disabled} onclick={() => press('del')}><Icon name="del" size={22} /></button>
      {:else if k === 'ok'}
        <button type="button" class="key ok" aria-label="Done" disabled={disabled || value.length < min} onclick={() => press('ok')}><Icon name="tick" size={22} weight={2.4} /></button>
      {:else}
        <button type="button" class="key" {disabled} onclick={() => press(k)}>{k}</button>
      {/if}
    {/each}
  </div>
</div>

<style>
  .pin { display: flex; flex-direction: column; gap: 22px; align-items: center; }
  .dots { display: flex; gap: 12px; min-height: 16px; flex-wrap: wrap; justify-content: center; }
  .d { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--muted); }
  .d.on { background: var(--ink); border-color: var(--ink); }
  .pad { display: grid; grid-template-columns: repeat(3, 76px); gap: 12px 22px; }
  .key {
    width: 76px; height: 64px; border-radius: 16px; border: 0; background: var(--card); font-size: 26px; font-weight: 500;
    display: flex; align-items: center; justify-content: center; font-variant-numeric: tabular-nums;
  }
  .key:active { background: var(--line); }
  .key.ok { background: var(--ink); color: var(--on-ink); }
</style>
