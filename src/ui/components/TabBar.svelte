<script lang="ts">
  import Icon from './Icon.svelte';
  import { href, router } from '../router.svelte';
  import { app } from '../session.svelte';

  const tabs = [
    { name: 'home', label: 'Home', icon: 'home', path: '/' },
    { name: 'review', label: 'Review', icon: 'review', path: '/review' },
    { name: 'budget', label: 'Budget', icon: 'budget', path: '/budget' },
    { name: 'savings', label: 'Savings', icon: 'savings', path: '/savings' },
  ] as const;
  const toReview = $derived(app.toReviewCount);
</script>

<nav aria-label="Main" class="tabbar">
  {#each tabs.slice(0, 2) as t}
    <a href={href(t.path)} aria-current={router.current.name === t.name ? 'page' : undefined} class="tab">
      <span class="ico"><Icon name={t.icon} size={22} />{#if t.name === 'review' && toReview > 0}<span class="dot" aria-hidden="true"></span>{/if}</span>
      {t.label}{#if t.name === 'review' && toReview > 0}<span class="sr-only">, {toReview} to check</span>{/if}
    </a>
  {/each}
  <span class="center"><a href={href('/afford')} class="add" aria-label="Can I afford it? Check or add a purchase"><Icon name="plus" size={24} weight={2.4} /></a></span>
  {#each tabs.slice(2) as t}
    <a href={href(t.path)} aria-current={router.current.name === t.name ? 'page' : undefined} class="tab">
      <span class="ico"><Icon name={t.icon} size={22} /></span>{t.label}
    </a>
  {/each}
</nav>

<style>
  .tabbar {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 20;
    max-width: 480px; margin: 0 auto;
    height: calc(76px + env(safe-area-inset-bottom)); padding-bottom: env(safe-area-inset-bottom);
    background: var(--card); border-top: 1px solid var(--line);
    display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); align-items: center; font-size: 11px;
  }
  .tab {
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
    min-height: 48px; color: var(--muted);
  }
  .tab[aria-current='page'] { color: var(--ink); font-weight: 600; }
  .ico { position: relative; display: flex; }
  .dot { position: absolute; top: -1px; right: -3px; width: 8px; height: 8px; border-radius: 50%; background: var(--blue); border: 2px solid var(--card); }
  .center { display: flex; justify-content: center; }
  .add {
    width: 52px; height: 52px; border-radius: 26px; background: var(--blue-bg); color: #fff;
    display: flex; align-items: center; justify-content: center;
  }
  .add:hover { background: var(--blue-bg-hover); color: #fff; }
</style>
