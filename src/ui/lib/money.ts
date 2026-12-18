// Parsing money typed by a person into integer cents.

/** "1,234.5" → 123450; "$60" → 6000; "" or junk → null. Negative signs are ignored. */
export function parseMoney(text: string): number | null {
  const t = text.replace(/[\s$,€£]/g, '').replace(/^[-−]/, '');
  if (!/^\d*(\.\d{0,2})?$/.test(t) || t === '' || t === '.') return null;
  const [whole, frac = ''] = t.split('.');
  return parseInt(whole || '0', 10) * 100 + parseInt((frac + '00').slice(0, 2), 10);
}

/** 123450 → "1234.50", 6000 → "60". For prefilling inputs. */
export function centsToInput(cents: number): string {
  const c = Math.abs(Math.round(cents));
  return c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2);
}
