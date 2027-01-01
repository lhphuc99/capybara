import { AnyMap } from '@jridgewell/trace-mapping';
import { describe, expect, it } from 'vitest';
import { coverageBySource, sumCoverage, usedRanges, type ScriptCoverage } from '../src/coverage-bytes.js';

type Range = [start: number, end: number, count: number];
const fn = (...ranges: Range[]) => ({ ranges: ranges.map(([startOffset, endOffset, count]) => ({ startOffset, endOffset, count })) });
/** The same by going through the units one by one: the innermost range that holds one says whether it ran. */
function slowly(functions: ScriptCoverage['functions'], length: number): boolean[] {
  const ranges = functions.flatMap((one) => one.ranges);
  return Array.from({ length }, (_, at) => {
    const inner = ranges.filter((range) => range.startOffset <= at && at < range.endOffset).sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset))[0];
    return (inner?.count ?? 0) > 0;
  });
}
const asUnits = (stretches: Array<[number, number]>, length: number) => Array.from({ length }, (_, at) => stretches.some(([from, to]) => from <= at && at < to));

describe('usedRanges', () => {
  it('has a range inside another have the say', () => {
    expect(usedRanges([fn([0, 100, 1]), fn([10, 40, 0]), fn([50, 90, 3], [60, 70, 0])])).toEqual([[0, 10], [40, 60], [70, 100]]);
    expect(usedRanges([fn([0, 100, 0]), fn([20, 30, 1])])).toEqual([[20, 30]]);
    expect(usedRanges([fn([0, 100, 1], [0, 20, 0], [80, 100, 0])])).toEqual([[20, 80]]);
    expect(usedRanges([fn([5, 5, 1])])).toEqual([]);
  });

  it('agrees with going through a script unit by unit, for scripts of any shape', () => {
    let seed = 7;
    const random = (max: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % max;
    for (let round = 0; round < 200; round++) {
      const functions: ScriptCoverage['functions'] = [fn([0, 200, random(2)])];
      // Ranges that lie in one another, as V8's do.
      const nest = (from: number, to: number, depth: number) => {
        for (let at = from + random(20); at < to - 4 && depth < 4; ) {
          const end = Math.min(to, at + 3 + random(60));
          if (end - at < to - from) {
            functions.push(fn([at, end, random(3)]));
            nest(at, end, depth + 1);
          }
          at = end + random(20);
        }
      };
      nest(0, 200, 0);
      expect(asUnits(usedRanges(functions), 200)).toEqual(slowly(functions, 200));
    }
  });
});

describe('coverage by source file', () => {
  const ORIGIN = 'http://localhost:5173';
  // Two lines of ten units each: a.ts on the first, then b.ts from unit 4 of the second, its first four from nowhere.
  const bundle = () => ({
    map: new AnyMap({ version: 3, sources: [`${ORIGIN}/src/a.ts`, `${ORIGIN}/node_modules/lodash/b.js`], names: [], mappings: 'AAAA;A,ICAA' } as never),
    lines: Uint32Array.from([0, 11]),
    end: 21,
  });

  it('shares a bundle out among the files it is made of, and the rest to itself', () => {
    const files = coverageBySource({ url: `${ORIGIN}/assets/index.js`, functions: [fn([0, 21, 1], [5, 11, 0], [17, 21, 0])] }, bundle(), ORIGIN);
    expect(files).toEqual([
      { file: 'src/a.ts', kind: 'js', total: 11, used: 5 },
      { file: 'assets/index.js', kind: 'js', total: 4, used: 4 },
      { file: 'node_modules/lodash/b.js', kind: 'js', package: 'lodash', total: 6, used: 2 },
    ]);
  });

  it('leaves the map a dev server puts after the code out of its size', () => {
    const one = { map: new AnyMap({ version: 3, sources: [`${ORIGIN}/src/App.tsx`], names: [], mappings: 'AAAA' } as never), lines: Uint32Array.from([0]), end: 100 };
    expect(coverageBySource({ url: `${ORIGIN}/src/App.tsx`, functions: [fn([0, 5_000, 1], [20, 60, 0])] }, one, ORIGIN)).toEqual([{ file: 'src/App.tsx', kind: 'js', total: 100, used: 60 }]);
  });

  it('is of the script alone where there is no map', () => {
    expect(coverageBySource({ url: 'https://cdn.test/lib.js', functions: [fn([0, 50, 1])] }, undefined, ORIGIN)).toEqual([{ file: 'https://cdn.test/lib.js', kind: 'js', total: 50, used: 50 }]);
  });

  it('sums up: a file in two scripts once, the most unused first, without Capybara’s own code', () => {
    const { summary, files } = sumCoverage([
      { file: 'src/a.ts', kind: 'js', total: 100, used: 90 },
      { file: 'src/b.ts', kind: 'js', total: 100, used: 10 },
      { file: 'src/a.ts', kind: 'js', total: 50, used: 50 },
      { file: 'src/app.css', kind: 'js', package: 'vite', total: 30, used: 30 },
      { file: '/home/me/shop/src/app.css', kind: 'css', total: 40, used: 5 },
      { file: 'core.js', kind: 'js', package: '@capybara-devtools/core', total: 9_999, used: 0 },
    ]);
    expect(files.map((file) => [file.file, file.kind, file.total - file.used])).toEqual([['src/b.ts', 'js', 90], ['src/app.css', 'css', 35], ['src/a.ts', 'js', 10], ['src/app.css', 'js', 0]]);
    expect([summary.js, summary.css, summary.count]).toEqual([{ total: 280, used: 180 }, { total: 40, used: 5 }, 4]);
  });
});
