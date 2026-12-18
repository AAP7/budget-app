<script lang="ts">
  import Icon from './Icon.svelte';
  import { href } from '../router.svelte';
  import { syncService } from '../lib/sync.svelte';
  import { formatAgo } from '../../core/format';

  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(t);
  });
  const tone = $derived(syncService.alarm || syncService.error ? 'amber' : 'green');
  const text = $derived(
    syncService.alarm
      ? 'Sync paused'
      : syncService.syncing
        ? 'Syncing…'
        : syncService.error
          ? 'Sync problem'
          : syncService.configured
            ? syncService.lastSyncAt
              ? `Synced ${formatAgo(syncService.lastSyncAt, now)}`
              : 'Not synced yet'
            : 'On this device',
  );
</script>

<a href={href('/sync')} class="pill-link {tone}" aria-label="{text}. Sync and security">
  <Icon name="lock" size={14} weight={2.2} />
  <span aria-live="polite">{text}</span>
</a>

<style>
  .pill-link {
    display: flex; align-items: center; gap: 6px; font-size: 12px; border-radius: 999px; padding: 0 12px; height: 32px;
    position: relative; white-space: nowrap;
  }
  .pill-link::after { content: ''; position: absolute; inset: -6px 0; }
  .green { color: var(--green); background: var(--green-tint); }
  .green:hover { color: var(--green); }
  .amber { color: var(--amber-text); background: var(--amber-tint); }
  .amber:hover { color: var(--amber-text); }
</style>
