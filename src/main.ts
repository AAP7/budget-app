import './ui/styles.css';
import { mount } from 'svelte';
import App from './ui/App.svelte';

const target = document.getElementById('app');
if (!target) throw new Error('No #app element');

// Never run inside another site's frame (clickjacking: a hidden copy of the app under a fake
// page). GitHub Pages cannot send a frame-ancestors header, so the check is done here.
let framed = true;
try { framed = window.top !== window.self; } catch { framed = true; }
if (framed) {
  target.textContent = 'For your safety, this app only opens in its own window.';
  throw new Error('Refusing to run in a frame');
}
mount(App, { target });

// Offline app shell. Only in production builds (the dev server serves modules uncached).
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      /* offline support is a bonus; the app works without it */
    });
  });
}
