<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { href } from '../router.svelte';
  let { title, back = '/', sub = false, children }: { title: string; back?: string; sub?: boolean; children?: Snippet } = $props();
</script>

<div class="topbar">
  <a href={href(back)} class="back" aria-label="Back"><Icon name="back" size={20} stroke="#14181D" /></a>
  {#if sub}
    <span class="small muted">{title}</span>
  {:else}
    <h1 class="h1">{title}</h1>
  {/if}
  {#if children}<span style="margin-left:auto">{@render children()}</span>{/if}
</div>
