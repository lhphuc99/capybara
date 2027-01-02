import { describe, expect, it, vi } from 'vitest';
import type { CdpCall } from '../src/metro-debugger.js';
import { parsePerfReport, watchMetroPerformance } from '../src/metro-performance.js';

describe('parsePerfReport', () => {
  it('takes what the collector sends, and its page time', () => {
    const report = { kind: 'perf.frame', payload: { type: 'longtask', start: 1, duration: 60 }, ts: 5, mono: 2.5 };
    expect(parsePerfReport(JSON.stringify(report))).toEqual(report);
  });

  it('refuses anything else an app could call the binding with', () => {
    for (const payload of [undefined, 7, 'not json', 'null', '{}', JSON.stringify({ kind: 'log', payload: {} }), JSON.stringify({ kind: 'perf.env', payload: {} }), JSON.stringify({ kind: 'perf.frame', payload: [] })]) {
      expect(parsePerfReport(payload)).toBeUndefined();
    }
    expect(parsePerfReport(JSON.stringify({ kind: 'perf.timing', payload: { name: 'x'.repeat(300_000) } }))).toBeUndefined();
  });
});

describe('watchMetroPerformance', () => {
  it('reads memory only while someone watches, one reading at a time', async () => {
    vi.useFakeTimers();
    try {
      let readings = 0;
      const call = (async (method: string) => {
        if (method === 'Runtime.getHeapUsage') return { usedSize: ++readings * 1_000 };
        return {};
      }) as CdpCall;
      const samples: unknown[] = [];
      const watch = watchMetroPerformance(call, 1, { env: () => {}, samples: (values) => samples.push(values) });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readings).toBe(0);
      watch.monitor(3_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(samples).toEqual([{ jsHeap: 1_000 }, { jsHeap: 2_000 }, { jsHeap: 3_000 }, { jsHeap: 4_000 }]);
      await watch.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
