import type { PerfProfilePayload } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { boxAt, firstAfter, flameRows, moved, visibleBoxes, zoomed, type FlameRow } from '../src/flame';

/** `a` calls `b`, then `c`; one sample a ms. Stacks: 0 a, 1 a > b, 2 a > c. */
const profile = (stackOf: number[], times = stackOf.map((_, index) => index), interval = 1): PerfProfilePayload => ({
  start: 1_000,
  end: 1_000 + (times.at(-1) ?? 0) + interval,
  interval,
  resources: [],
  frames: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
  stacks: [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 0 }],
  times,
  stackOf,
});
const boxes = (row: FlameRow | undefined) => row?.frame.map((frame, index) => ['abc'[frame], row.from[index], row.to[index]]);

describe('flameRows', () => {
  it('has a call go on for as long as samples have it on the stack, and its callees under it', () => {
    const [outer, inner] = flameRows(profile([0, 1, 1, 2, 2, 0, -1, 1]));
    expect(boxes(outer)).toEqual([['a', 0, 6], ['a', 7, 8]]);
    expect(boxes(inner)).toEqual([['b', 1, 3], ['c', 3, 5], ['b', 7, 8]]);
  });

  it('goes on over a few samples missed, and not over a pause', () => {
    expect(boxes(flameRows(profile([0, 0, 0], [0, 1, 8]))[0])).toEqual([['a', 0, 9]]);
    expect(boxes(flameRows(profile([0, 0, 0], [0, 1, 200]))[0])).toEqual([['a', 0, 11], ['a', 200, 201]]);
  });

  it('is empty for a profile in which nothing ran', () => {
    expect(flameRows(profile([-1, -1]))).toEqual([]);
    expect(flameRows(profile([]))).toEqual([]);
  });

  it('draws the time of a stack of calls without end, as deep as a screen shows', () => {
    const stacks = Array.from({ length: 5_000 }, (_, i) => ({ frame: 0, ...(i > 0 && { parent: i - 1 }) }));
    const rows = flameRows({ ...profile([4_999, 4_999]), stacks });
    expect(rows).toHaveLength(200);
  });

  it('reads a million samples in the time a click may take', () => {
    const count = 1_000_000;
    const stackOf = Array.from({ length: count }, (_, i) => (i >> 2) % 3);
    const began = performance.now();
    const rows = flameRows(profile(stackOf, Array.from({ length: count }, (_, i) => i * 0.1), 0.1));
    expect(rows[1]!.from.length).toBeGreaterThan(100_000);
    expect(performance.now() - began).toBeLessThan(3_000);
  });
});

describe('what is drawn of a row', () => {
  const row: FlameRow = { from: [0, 10, 20], to: [10, 20, 30], frame: [0, 1, 2] };

  it('is what is in the window, cut at its edges', () => {
    expect(visibleBoxes(row, 5, 25, 200)).toEqual([
      { x: 0, width: 50, index: 0, many: false },
      { x: 50, width: 100, index: 1, many: false },
      { x: 150, width: 50, index: 2, many: false },
    ]);
    expect(visibleBoxes(row, 40, 50, 200)).toEqual([]);
  });

  it('is never more boxes than pixels, and leaves none of a dense row blank', () => {
    const dense: FlameRow = { from: [], to: [], frame: [] };
    for (let i = 0; i < 50_000; i++) {
      dense.from.push(i * 0.01);
      dense.to.push(i * 0.01 + 0.01);
      dense.frame.push(0);
    }
    const drawn = visibleBoxes(dense, 0, 500, 300);
    expect(drawn.length).toBeLessThanOrEqual(300);
    expect(drawn.length).toBeGreaterThan(280);
    expect(drawn[0]).toMatchObject({ width: 1, many: true });
  });

  it('is found again from a point, and nothing between two', () => {
    const gaps: FlameRow = { from: [0, 20], to: [10, 30], frame: [0, 1] };
    expect([0, 9.9, 10, 15, 20, 29, 30].map((time) => boxAt(gaps, time))).toEqual([0, 0, undefined, undefined, 1, 1, undefined]);
    expect([firstAfter(gaps, 10), firstAfter(gaps, 99)]).toEqual([1, 2]);
    expect(boxAt(undefined, 1)).toBeUndefined();
  });
});

describe('the window', () => {
  it('zooms about a point that stays where it is, inside the recording', () => {
    expect(zoomed({ from: 0, to: 100 }, 2, 25, 100)).toEqual({ from: 12.5, to: 62.5 });
    expect(zoomed({ from: 40, to: 60 }, 0.1, 50, 100)).toEqual({ from: 0, to: 100 });
    expect(zoomed({ from: 0, to: 1 }, 100, 0.5, 100).to - zoomed({ from: 0, to: 1 }, 100, 0.5, 100).from).toBe(0.5);
  });

  it('moves no further than its ends', () => {
    expect(moved({ from: 10, to: 30 }, -50, 100)).toEqual({ from: 0, to: 20 });
    expect(moved({ from: 10, to: 30 }, 500, 100)).toEqual({ from: 80, to: 100 });
  });
});
