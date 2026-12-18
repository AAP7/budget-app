// Dark mode: every colour variable defined for light must be redefined in the dark block,
// and the UI components/screens covered here must not hard-code white surfaces.
import { describe, it, expect } from 'vitest';

const FILES = import.meta.glob(['../src/ui/components/*.svelte', '../src/ui/screens/*.svelte'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;
// Vitest blanks CSS imports, so read the stylesheet from disk. (No @types/node here.)
// @ts-ignore
const { readFileSync } = (await import('node:fs')) as { readFileSync: (u: URL, e: string) => string };
const css = readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf8');

function vars(block: string): Set<string> {
  return new Set([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*#/gi)].map((m) => m[1]));
}

describe('theme variables', () => {
  const darkStart = css.indexOf('@media (prefers-color-scheme: dark)');
  it('has a dark block', () => expect(darkStart).toBeGreaterThan(0));
  it('redefines every light colour in dark mode', () => {
    const light = vars(css.slice(0, darkStart));
    const dark = vars(css.slice(darkStart, css.indexOf('}\n}', darkStart)));
    expect([...light].filter((v) => !dark.has(v))).toEqual([]);
  });
});

describe('no hard-coded white surfaces', () => {
  // Lock, Sync and Import are owned elsewhere.
  const SKIP = ['Lock.svelte', 'Sync.svelte', 'Import.svelte'];
  const files = Object.keys(FILES).filter((f) => f.endsWith('.svelte') && !SKIP.some((s) => f.endsWith('/' + s)));
  it('finds the files', () => expect(files.length).toBeGreaterThan(10));
  for (const f of files) {
    it(f.split('/').slice(-2).join('/'), () => {
      expect(FILES[f]).not.toMatch(/background:\s*#fff\b/i);
    });
  }
});
