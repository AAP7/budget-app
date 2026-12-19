// Writes what autofill (core/autofill.ts) can fill in from bank history: pay when there is none
// yet, and budgets still at $0. Returns one quiet line for the person, or '' if nothing changed.
import { autofill } from '../../core/autofill';
import type { Store } from '../../core/store';
import type { ISODate } from '../../core/types';

export async function applyAutofill(store: Store, today: ISODate): Promise<string> {
  const r = autofill(store.state(), today);
  if (!r.plan && !r.categories.length) return '';
  await store.batch(async () => {
    if (r.plan) await store.patch('plan', 'singleton', r.plan);
    for (const c of r.categories) await store.patch('categories', c.id, c.patch);
  });
  return r.line;
}
