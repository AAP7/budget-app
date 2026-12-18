// Hybrid logical clock. A timestamp is "<wall ms, 15 digits>.<counter, 6 digits>", so plain
// string comparison orders them. The device id is kept separately on each Op and breaks ties.

export interface Clock {
  /** Next timestamp for a local change (always greater than anything seen). */
  tick(): string;
  /** Fold in a timestamp seen on a remote op so later local ticks sort after it. */
  receive(remote: string): void;
  /** Highest timestamp seen so far. */
  last(): string;
}

const HLC_RE = /^(\d{15})\.(\d{6})$/;
const MAX_COUNTER = 999_999;
const MAX_MS = 999_999_999_999_999;

export function formatHlc(ms: number, counter: number): string {
  return `${String(ms).padStart(15, '0')}.${String(counter).padStart(6, '0')}`;
}

export function parseHlc(h: string): { ms: number; counter: number } | null {
  const m = HLC_RE.exec(h);
  return m ? { ms: +m[1], counter: +m[2] } : null;
}

export function isHlc(h: unknown): h is string {
  return typeof h === 'string' && HLC_RE.test(h);
}

/** `now` is injected so core never reads the clock directly (store passes Date.now). */
export function createClock(now: () => number, start?: string): Clock {
  let ms = 0;
  let counter = 0;
  if (start) {
    const p = parseHlc(start);
    if (p) ({ ms, counter } = p);
  }
  return {
    tick() {
      const raw = Math.floor(now());
      // A broken clock (NaN, negative, absurd) must not break the format; fall back to logical time.
      const wall = Number.isFinite(raw) && raw >= 0 && raw <= MAX_MS ? raw : 0;
      if (wall > ms) {
        ms = wall;
        counter = 0;
      } else if (counter < MAX_COUNTER) {
        counter++;
      } else {
        // Counter would overflow its 6 digits (a million changes in one ms, or a remote clock
        // far ahead): borrow the next millisecond so timestamps stay valid and increasing.
        ms++;
        counter = 0;
      }
      return formatHlc(ms, counter);
    },
    receive(remote) {
      const p = parseHlc(remote);
      if (!p) return;
      if (p.ms > ms || (p.ms === ms && p.counter > counter)) {
        ms = p.ms;
        counter = p.counter;
      }
    },
    last: () => formatHlc(ms, counter),
  };
}
