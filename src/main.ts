import './ui/styles.css';
import { mount } from 'svelte';
import App from './ui/App.svelte';

const target = document.getElementById('app');
if (!target) throw new Error('No #app element');
mount(App, { target });

// Offline app shell. Only in production builds (the dev server serves modules uncached).
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      /* offline support is a bonus; the app works without it */
    });
  });
}
