<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from './session.svelte';
  import { router } from './router.svelte';
  import TabBar from './components/TabBar.svelte';
  import Toast from './components/Toast.svelte';
  import InstallBanner from './components/InstallBanner.svelte';
  import Lock from './screens/Lock.svelte';
  import Onboarding from './screens/Onboarding.svelte';
  import Home from './screens/Home.svelte';
  import Review from './screens/Review.svelte';
  import Add from './screens/Add.svelte';
  import Afford from './screens/Afford.svelte';
  import Budget from './screens/Budget.svelte';
  import Receipt from './screens/Receipt.svelte';
  import Savings from './screens/Savings.svelte';
  import Sync from './screens/Sync.svelte';
  import Settings from './screens/Settings.svelte';
  import Import from './screens/Import.svelte';
  import Month from './screens/Month.svelte';

  onMount(() => {
    void app.init();
  });

  const TABBED = new Set(['home', 'review', 'budget', 'savings']);
  const name = $derived(router.current.name);
</script>

<div class="app">
  {#if app.phase === 'loading'}
    <main class="screen" aria-busy="true"><span class="sr-only">Loading</span></main>
  {:else if app.phase === 'locked'}
    <Lock />
  {:else if app.phase === 'welcome'}
    <Onboarding />
  {:else if app.phase === 'ready'}
    <main>
      {#if name === 'home' || name === 'lock' || name === 'onboarding'}<Home />
      {:else if name === 'review'}<Review />
      {:else if name === 'add'}<Add />
      {:else if name === 'txn'}{#key router.current.param}<Add />{/key}
      {:else if name === 'afford'}<Afford />
      {:else if name === 'budget'}<Budget />
      {:else if name === 'receipt'}<Receipt />
      {:else if name === 'savings'}<Savings />
      {:else if name === 'sync'}<Sync />
      {:else if name === 'settings'}<Settings />
      {:else if name === 'import'}<Import />
      {:else if name === 'month'}<Month />
      {/if}
    </main>
    {#if TABBED.has(name) || name === 'lock' || name === 'onboarding'}
      <InstallBanner />
      <TabBar />
    {/if}
  {/if}
  <Toast />
</div>
