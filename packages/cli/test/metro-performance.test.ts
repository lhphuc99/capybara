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
  /** An app that runs what it is given in this process. */
  const app = () => {
    const expressions: string[] = [];
    const call = (async (method: string, params: any) => {
      if (method === 'Runtime.addBinding') (globalThis as any)[params.name] = () => {};
      if (method === 'Runtime.removeBinding') delete (globalThis as any)[params.name];
      if (method !== 'Runtime.evaluate') return {};
      expressions.push(params.expression);
      return { result: { value: new Function(`return ${params.expression}`)() } };
    }) as CdpCall;
    return { call, expressions };
  };
  const tracker = () => (globalThis as any).__CAPYBARA_PERF_TRACKER_V1__ as { owners: Map<string, number> } | undefined;

  it('sends the collector once, then keeps it with a few words', async () => {
    vi.useFakeTimers();
    try {
      const { mark } = performance;
      const { call, expressions } = app();
      const env = vi.fn();
      const watch = watchMetroPerformance(call, 1, { env, samples: () => {} });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(expressions.filter((one) => one.length > 2_000)).toHaveLength(1);
      expect(expressions.length).toBeGreaterThan(15);
      expect(env).toHaveBeenCalledTimes(1);
      // Well past its first lease.
      expect(tracker()?.owners.size).toBe(1);
      expect(performance.mark).not.toBe(mark);
      await watch.stop();
      expect(tracker()).toBeUndefined();
      expect(performance.mark).toBe(mark);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on an app that cannot be measured', async () => {
    vi.useFakeTimers();
    try {
      const expressions: string[] = [];
      const call = (async (method: string, params: any) => {
        if (method === 'Runtime.evaluate') expressions.push(params.expression);
        return { result: {} };
      }) as CdpCall;
      const watch = watchMetroPerformance(call, 1, { env: () => {}, samples: () => {} });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(expressions.filter((one) => one.length > 2_000)).toHaveLength(30);
      await watch.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts nothing into an app it was told to leave before it began', async () => {
    const { call, expressions } = app();
    const watch = watchMetroPerformance(call, 1, { env: () => {}, samples: () => {} });
    await watch.stop();
    await new Promise((done) => setTimeout(done, 20));
    expect(expressions.filter((one) => one.length > 2_000)).toEqual([]);
    expect(tracker()).toBeUndefined();
  });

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
