<script lang="ts">
  // Inline stroke icons (from the mockups). Decorative: always aria-hidden.
  const PATHS: Record<string, string[]> = {
    home: ['M4 11l8-7 8 7v9H4z'],
    review: ['M4 6h16M4 12h10M4 18h7'],
    plus: ['M12 5v14M5 12h14'],
    budget: ['M5 20V10M12 20V4M19 20v-7'],
    back: ['M15 6l-6 6 6 6'],
    chevron: ['M9 6l6 6-6 6'],
    lock: ['M8 11V8a4 4 0 0 1 8 0v3'],
    question: ['M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5V14M12 17h.01'],
    calendar: ['M4 10h16M9 3v4M15 3v4'],
    alert: ['M12 8v5M12 17h.01'],
    tick: ['M5 12.5l4.5 4.5L19 7'],
    warn: ['M12 7v6M12 17h.01'],
    arrow: ['M4 12h12M12 6l6 6-6 6'],
    gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z'],
    del: ['M21 5H8l-5 7 5 7h13z', 'M17 9l-6 6M11 9l6 6'],
    sync: ['M20 11a8 8 0 0 0-14.3-4.9L4 8', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.3 4.9L20 16', 'M20 20v-4h-4'],
  };
  const RECTS: Record<string, [number, number, number, number]> = { lock: [5, 11, 14, 10], calendar: [4, 5, 16, 15] };
  const CIRCLES: Record<string, Array<[number, number, number]>> = {
    question: [[12, 12, 9]],
    alert: [[12, 12, 9]],
    savings: [[12, 12, 8], [12, 12, 3]],
  };

  let { name, size = 20, stroke = 'currentColor', weight = 2 }: { name: string; size?: number; stroke?: string; weight?: number } = $props();
  // Palette colours map to theme variables so icons follow dark mode.
  const THEMED: Record<string, string> = {
    '#14181d': 'var(--ink)', '#59616a': 'var(--muted)', '#3e464e': 'var(--muted2)', '#1e7a4c': 'var(--green)',
    '#b4530c': 'var(--amber)', '#2250c8': 'var(--blue)', '#b42318': 'var(--red)',
  };
  const color = $derived(THEMED[stroke.toLowerCase()] ?? stroke);
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" style:color={color} stroke-width={weight} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" style:flex="none">
  {#if RECTS[name]}<rect x={RECTS[name][0]} y={RECTS[name][1]} width={RECTS[name][2]} height={RECTS[name][3]} rx="2" />{/if}
  {#each CIRCLES[name] ?? [] as c}<circle cx={c[0]} cy={c[1]} r={c[2]} />{/each}
  {#each PATHS[name] ?? [] as d}<path {d} />{/each}
</svg>
