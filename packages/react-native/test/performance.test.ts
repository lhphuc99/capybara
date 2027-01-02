import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageTime, setPageZero } from '@capybara-devtools/core';
import { reactNativePerformance } from '../src/performance.js';

const runtime = (values: { now?: number; bundle?: number; native?: number; end?: number; types?: string[]; memory?: object }) => {
  const perf = { now: () => values.now ?? 41_000, rnStartupTiming: { startTime: values.native, endTime: values.end }, memory: values.memory };
  vi.stubGlobal('performance', perf);
  vi.stubGlobal('PerformanceObserver', values.types && { supportedEntryTypes: values.types });
  vi.stubGlobal('__BUNDLE_START_TIME__', values.bundle);
  return perf;
};
const observe = (platform: ReturnType<typeof reactNativePerformance>) => {
  const sent: Array<{ kind: string; payload: unknown }> = [];
  const stop = platform!.observe!((kind, payload) => sent.push({ kind, payload }), () => true, { threshold: 16, resources: true, serialize: (value) => value });
  return { sent, stop };
};

afterEach(() => {
  setPageZero(0);
  delete (globalThis as { __CAPYBARA_APP_START__?: unknown }).__CAPYBARA_APP_START__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reactNativePerformance', () => {
  it('counts from when the native side began to start the app', () => {
    runtime({ now: 41_000, native: 40_000, bundle: 40_045 });
    reactNativePerformance(false);
    expect(pageTime()).toBe(1_000);
  });

  it('counts from the bundle when the native start was of a load before this one, as after a reload', () => {
    runtime({ now: 900_000, native: 40_000, bundle: 899_500 });
    reactNativePerformance(false);
    expect(pageTime()).toBe(500);
  });

  it('tells how the app started once React has rendered', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('__REACT_DEVTOOLS_GLOBAL_HOOK__', undefined);
    const perf = runtime({ native: 40_000, bundle: 40_045 });
    const { sent, stop } = observe(reactNativePerformance(false));
    perf.rnStartupTiming.endTime = 40_245;
    perf.now = () => 40_250;
    vi.advanceTimersByTime(1);
    perf.now = () => 40_400;
    const hook = (globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__;
    hook.onCommitFiberRoot(1, { current: { child: {} } });
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([{ kind: 'perf.navigation', payload: { id: 1, type: 'startup', url: '', start: 0, startup: { bundle: 45, ran: 245, render: 400 } } }]);
    stop();
  });

  it('takes the native start when Android tells of it, after the bundle ran', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('__REACT_DEVTOOLS_GLOBAL_HOOK__', undefined);
    const perf = runtime({ now: 41_000, bundle: 40_072 });
    const { sent, stop } = observe(reactNativePerformance(false));
    Object.assign(perf.rnStartupTiming, { startTime: 40_000, endTime: 40_403 });
    perf.now = () => 40_582;
    (globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, { current: { child: {} } });
    vi.advanceTimersByTime(1);
    // Everything else is dated from the bundle by then: the start is a little before page time 0.
    expect(sent).toEqual([{ kind: 'perf.navigation', payload: { id: 1, type: 'startup', url: '', start: -72, startup: { bundle: 72, ran: 403, render: 582 } } }]);
    stop();
  });

  it('does not take a commit long after the start for the first render, when init() ran late', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('window', globalThis);
    const mounted = { current: { child: {} } };
    const late = (hook: unknown, end?: number) => {
      vi.stubGlobal('__REACT_DEVTOOLS_GLOBAL_HOOK__', hook);
      const perf = runtime({ now: 100_000, native: 40_000, bundle: 40_045, end });
      const { sent, stop } = observe(reactNativePerformance(false));
      perf.now = () => 135_000;
      (globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, mounted);
      vi.advanceTimersByTime(1);
      stop();
      return sent.map((one) => (one.payload as { startup: object }).startup);
    };
    // React told the hook of what it has rendered; without a hook, the bundle having run says as much.
    expect(late({ renderers: new Map([[1, {}]]), getFiberRoots: () => new Set([mounted]), onCommitFiberRoot() {} }, 40_245)).toEqual([{ bundle: 45, ran: 245 }]);
    expect(late({ renderers: new Map([[1, {}]]), getFiberRoots: () => new Set([mounted]), onCommitFiberRoot() {} })).toEqual([{ bundle: 45 }]);
    expect(late(undefined, 40_245)).toEqual([{ bundle: 45, ran: 245 }]);
  });

  it('says what this React Native does not time', () => {
    runtime({ types: ['mark', 'measure'] });
    expect(reactNativePerformance(true)).toMatchObject({ build: 'production' });
    expect(reactNativePerformance(true)!.notes!()[0]).toContain('does not time presses and long tasks');
    runtime({ types: ['event', 'longtask'] });
    expect(reactNativePerformance(true)!.notes!()).toEqual([]);
  });

  it('reads memory and the frames the JavaScript thread keeps up with', () => {
    let tick: (() => void) | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      tick = callback;
      return 3;
    });
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const perf = runtime({ now: 1_000, memory: { usedJSHeapSize: 6_000_000, totalJSHeapSize: 12_000_000 } });
    const monitor = reactNativePerformance(false)!.monitor!();
    for (let frame = 0; frame < 58; frame++) tick!();
    perf.now = () => 2_000;
    expect(monitor.read()).toEqual({ fps: 58, jsHeap: 6_000_000, jsHeapTotal: 12_000_000 });
    // In the background there are no frames, which is not the app being slow.
    perf.now = () => 3_000;
    expect(monitor.read()).toEqual({ jsHeap: 6_000_000, jsHeapTotal: 12_000_000 });
    monitor.stop();
    expect(cancel).toHaveBeenCalledWith(3);
  });
});
