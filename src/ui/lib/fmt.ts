// Formatting bound to the person's currency/locale settings.
import { formatMoney, formatDollars, formatDate, type DateStyle, type MoneyOptions } from '../../core/format';
import { app } from '../session.svelte';

const opts = (): MoneyOptions => ({ currency: app.state.settings.currency || 'CAD', locale: app.state.settings.locale || 'en-CA' });

/** Exact money: $6.85, −$612, $60. */
export const money = (c: number, o: MoneyOptions = {}) => formatMoney(c, { ...opts(), ...o });
/** Whole dollars for big numbers: $508. */
export const dollars = (c: number, o: MoneyOptions = {}) => formatDollars(c, { ...opts(), ...o });
export const date = (d: string, style: DateStyle = 'short') => formatDate(d, style, app.state.settings.locale || 'en-CA');
export const pct = (f: number) => `${Math.round(f * 100)}%`;
/** Clamp a fraction to a CSS width. */
export const width = (f: number) => `${Math.max(0, Math.min(100, f * 100)).toFixed(1)}%`;
