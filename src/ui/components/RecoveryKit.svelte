<script lang="ts">
  let { code }: { code: string } = $props();
  const groups = $derived(code.split('-'));
</script>

<section class="kit" aria-label="Recovery Kit code">
  <ol class="groups">
    {#each groups as g, i}
      <li><span class="n" aria-hidden="true">{i + 1}</span><span class="g" aria-label="Group {i + 1}: {g.split('').join(' ')}">{g}</span></li>
    {/each}
  </ol>
  <button type="button" class="btn sm" onclick={() => window.print()}>Print it</button>
</section>

<style>
  .kit { background: var(--card); border-radius: 18px; padding: 16px; display: flex; flex-direction: column; gap: 14px; border: 2px dashed var(--border); }
  .groups { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  li { display: flex; align-items: baseline; gap: 8px; }
  .n { font-size: 12px; color: var(--muted); width: 14px; text-align: right; }
  .g { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 24px; font-weight: 700; letter-spacing: 0.08em; }
  @media print {
    .btn { display: none; }
  }
</style>
