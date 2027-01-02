import { describe, expect, it } from 'vitest';
import { callTree, fromCpuProfile, joinProfileChunks, topFunctions, type CpuProfile, type CpuProfileNode } from '../src/index.js';

const APP = 'http://localhost:5173/src/App.tsx';
const node = (id: number, functionName: string, extra: Partial<CpuProfileNode> & { url?: string; line?: number } = {}): CpuProfileNode => {
  const { url, line, ...rest } = extra;
  return { id, callFrame: { functionName, ...(url && { url, lineNumber: line ?? 0, columnNumber: 4 }) }, ...rest };
};

/** save() calls format(), then garbage is collected, then nothing runs: one sample every 100 µs from 5 s on V8's clock. */
const profile = (): CpuProfile => ({
  nodes: [node(1, '(root)', { children: [2, 3, 5] }), node(2, '(idle)'), node(3, 'save', { url: APP, line: 9, children: [4] }), node(4, 'format', { url: APP, line: 2 }), node(5, '(garbage collector)')],
  startTime: 5_000_000,
  endTime: 5_001_000,
  samples: [3, 4, 4, 5, 4, 2, 2],
  timeDeltas: [0, 100, 100, 100, 100, 100, 100],
});

describe('fromCpuProfile', () => {
  it('puts it on the page’s clock, with places counted from 1 and nothing for the time no function ran', () => {
    const read = fromCpuProfile(profile(), 4_000_000);
    expect([read.start, read.end, read.interval]).toEqual([1_000, 1_001, 0.1]);
    expect(read.resources).toEqual([APP]);
    expect(read.frames).toEqual([{ name: 'save', resource: 0, line: 10, column: 5 }, { name: 'format', resource: 0, line: 3, column: 5 }, { name: '(garbage collector)' }]);
    expect(read.times).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
    expect(read.stackOf.slice(-2)).toEqual([-1, -1]);
  });

  it('has garbage collected under what was running, where V8 puts it beside', () => {
    const [root] = callTree(fromCpuProfile(profile(), 0));
    expect(root!.name).toBe('save');
    expect(root!.children[0]!.children.map((child) => child.name)).toEqual(['(garbage collector)']);
    expect(topFunctions(fromCpuProfile(profile(), 0)).map((row) => [row.name, Math.round(row.self * 10) / 10])).toEqual([['format', 0.3], ['save', 0.1], ['(garbage collector)', 0.1]]);
  });

  it('reads one in the parts a trace has it in, whose nodes name their parents', () => {
    const { nodes, samples, timeDeltas } = profile();
    const parents = new Map(nodes.flatMap(({ id, children }) => (children ?? []).map((child) => [child, id] as const)));
    const parts = nodes.map(({ id, callFrame }) => ({ id, callFrame, ...(parents.has(id) && { parent: parents.get(id)! }) }));
    const joined = joinProfileChunks([
      { startTime: 5_000_000 },
      { cpuProfile: { nodes: parts.slice(0, 3), samples: samples.slice(0, 1) }, timeDeltas: timeDeltas.slice(0, 1) },
      { cpuProfile: { nodes: parts.slice(3), samples: samples.slice(1) }, timeDeltas: timeDeltas.slice(1) },
    ]);
    expect(joined?.endTime).toBe(5_000_600);
    expect(topFunctions(fromCpuProfile(joined!, 0)).map((row) => row.name)).toEqual(['format', 'save', '(garbage collector)']);
    expect(joinProfileChunks([{ startTime: 1 }])).toBeUndefined();
  });

  it('reads a stack thousands of calls deep', () => {
    const nodes = Array.from({ length: 20_000 }, (_, i) => node(i + 1, `f${i}`, { url: APP, line: i, ...(i < 19_999 && { children: [i + 2] }) }));
    const read = fromCpuProfile({ nodes, startTime: 0, endTime: 100, samples: [20_000], timeDeltas: [0] }, 0);
    expect(read.stacks).toHaveLength(20_000);
  });

  it('does not count a pause between samples as work, but does a few samples missed', () => {
    const one = (timeDeltas: number[]) => fromCpuProfile({ nodes: profile().nodes, startTime: 0, endTime: 1_000_000, samples: [3, 3, 2], timeDeltas }, 0);
    expect(topFunctions(one([0, 1_000, 1_000]))[0]!.self).toBeCloseTo(2);
    expect(topFunctions(one([0, 5_000, 100]))[0]!.self).toBeCloseTo(5.1);
    expect(topFunctions(one([0, 500_000, 100]))[0]!.self).toBeLessThan(1_000.2);
  });
});
