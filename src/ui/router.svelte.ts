// Tiny hash router. Routes: #/ #/review #/add #/afford #/budget #/receipt/:txnId #/savings
// #/sync #/settings #/import #/onboarding #/lock #/month/:YYYY-MM
export type RouteName =
  | 'home' | 'review' | 'add' | 'afford' | 'budget' | 'receipt' | 'savings'
  | 'sync' | 'settings' | 'import' | 'onboarding' | 'lock' | 'month';

export interface Route {
  name: RouteName;
  param: string | null;
  query: URLSearchParams;
}

const NAMES: Record<string, RouteName> = {
  '': 'home', review: 'review', add: 'add', afford: 'afford', budget: 'budget', receipt: 'receipt',
  savings: 'savings', sync: 'sync', settings: 'settings', import: 'import', onboarding: 'onboarding', lock: 'lock',
  month: 'month',
};

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#\/?/, '');
  const [path, qs = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  const name = NAMES[parts[0] ?? ''] ?? 'home';
  const param = parts[1] ? decodeURIComponent(parts[1]) : null;
  return { name, param, query: new URLSearchParams(qs) };
}

class Router {
  current = $state<Route>(parseHash(typeof location !== 'undefined' ? location.hash : ''));
  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', () => {
        this.current = parseHash(location.hash);
        // New screen: start at the top and move focus to its heading for screen readers.
        queueMicrotask(() => {
          window.scrollTo(0, 0);
          const h = document.querySelector<HTMLElement>('main h1');
          if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
        });
      });
    }
  }
}

export const router = new Router();

export function href(path: string): string {
  return '#' + (path.startsWith('/') ? path : '/' + path);
}

export function go(path: string, replace = false): void {
  const h = href(path);
  if (replace) location.replace(h);
  else location.hash = h.slice(1);
}
