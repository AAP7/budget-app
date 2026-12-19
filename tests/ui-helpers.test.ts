import { describe, expect, it } from 'vitest';
import { parseMoney, centsToInput } from '../src/ui/lib/money';
import { backPath, parseHash } from '../src/ui/router.svelte';

describe('parseMoney', () => {
  it('reads what people type', () => {
    expect(parseMoney('6.85')).toBe(685);
    expect(parseMoney('$1,234.5')).toBe(123450);
    expect(parseMoney('60')).toBe(6000);
    expect(parseMoney('.5')).toBe(50);
    expect(parseMoney('')).toBeNull();
    expect(parseMoney('abc')).toBeNull();
    expect(parseMoney('1.234')).toBeNull();
  });
  it('round-trips', () => {
    expect(centsToInput(685)).toBe('6.85');
    expect(centsToInput(6000)).toBe('60');
  });
});

describe('parseHash', () => {
  it('maps routes, params and query', () => {
    expect(parseHash('').name).toBe('home');
    expect(parseHash('#/').name).toBe('home');
    expect(parseHash('#/review').name).toBe('review');
    const r = parseHash('#/receipt/abc%20d');
    expect(r.name).toBe('receipt');
    expect(r.param).toBe('abc d');
    const a = parseHash('#/afford?amount=26000');
    expect(a.name).toBe('afford');
    expect(a.query.get('amount')).toBe('26000');
    expect(parseHash('#/nope').name).toBe('home');
    const t = parseHash(`#/txn/abc?back=${encodeURIComponent('/month/2026-11')}`);
    expect([t.name, t.param, t.query.get('back')]).toEqual(['txn', 'abc', '/month/2026-11']);
  });
});

describe('backPath', () => {
  it('returns to known screens only', () => {
    for (const ok of ['/', '/month', '/month/2026-11', '/budget', '/review']) expect(backPath(ok)).toBe(ok);
    for (const bad of [null, undefined, '', 'month', '//evil.example', 'https://x.example', '/month/2026-13', '/settings?x=1', '/month/../lock', 'javascript:alert(1)'])
      expect(backPath(bad, '/month')).toBe('/month');
  });
});
