<script lang="ts">
  // iOS Safari only: data in a browser tab can be cleared by Safari after a while.
  // Installing to the Home Screen keeps it. Dismissal is remembered for this browser.
  const KEY = 'budget.installBannerDismissed';
  const nav = navigator as Navigator & { standalone?: boolean };
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let show = $state(isIOS && nav.standalone === false && localStorage.getItem(KEY) !== '1');
  function dismiss() {
    localStorage.setItem(KEY, '1');
    show = false;
  }
</script>

{#if show}
  <aside class="banner" aria-label="Install tip">
    <span>Tap <b>Share</b>, then <b>Add to Home Screen</b>. It keeps your data safe from Safari's clean-ups.</span>
    <button type="button" class="link-btn" onclick={dismiss}>Got it</button>
  </aside>
{/if}

<style>
  .banner {
    position: fixed; left: 12px; right: 12px; bottom: calc(86px + env(safe-area-inset-bottom)); z-index: 19;
    max-width: 456px; margin: 0 auto;
    background: var(--blue-tint); color: var(--blue-dark); border-radius: 14px; padding: 8px 8px 8px 14px;
    display: flex; gap: 8px; align-items: center; font-size: 13px; line-height: 1.4;
    box-shadow: 0 4px 14px rgba(20, 24, 29, 0.08);
  }
</style>
