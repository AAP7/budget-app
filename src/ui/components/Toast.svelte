<script lang="ts">
  import { toast } from '../toast.svelte';
</script>

<div class="toast-wrap" aria-live="polite" aria-atomic="true">
  {#if toast.current}
    <div class="toast" role="status">
      <span>{toast.current.text}</span>
      {#if toast.current.action}
        <button type="button" onclick={() => toast.runAction()}>{toast.current.action.label}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .toast-wrap { position: fixed; left: 0; right: 0; top: calc(8px + env(safe-area-inset-top)); z-index: 50; pointer-events: none; max-width: 480px; margin: 0 auto; padding: 0 16px; }
  .toast {
    pointer-events: auto; background: var(--hero); color: #fff; border-radius: 12px; min-height: 48px;
    padding: 0 6px 0 14px; display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 14px;
    box-shadow: 0 6px 20px rgba(20, 24, 29, 0.2);
  }
  button { background: none; border: 0; color: #9dbbff; font-size: 14px; font-weight: 600; min-height: 44px; padding: 0 10px; }
</style>
