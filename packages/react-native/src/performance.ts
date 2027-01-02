import { appStart, installReactHook, observeNative, pageTime, setPageZero, type PerformancePlatform, type RawEvents } from '@capybara-devtools/core';
import type { PerfStartup } from '@capybara-devtools/protocol';

interface StartupTiming {
  startTime?: number | null;
  endTime?: number | null;
}

interface NativePerformance {
  now(): number;
  memory?: { usedJSHeapSize?: number | null; totalJSHeapSize?: number | null };
  rnStartupTiming?: StartupTiming;
}

const scope = globalThis as {
  performance?: NativePerformance;
  PerformanceObserver?: { supportedEntryTypes?: readonly string[] };
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
};

/** The runtime's own end of the start counts up to here: later it is of a load before this one. */
const LONGEST_START_MS = 30_000;
/** An app that shows nothing for this long has its start told without its first render. */
const WAIT_FOR_RENDER_MS = 20_000;

const entryTypes = () => [...(scope.PerformanceObserver?.supportedEntryTypes ?? [])];

/** What React Native measures, for the performance plugin. Page time 0 is when the app started. */
export function reactNativePerformance(production: boolean): PerformancePlatform | undefined {
  const perf = scope.performance;
  if (typeof perf?.now !== 'function') return undefined;
  const { zero, bundle } = appStart()!;
  setPageZero(zero);

  return {
    build: production ? 'production' : 'development',
    timeOrigin: () => Date.now() - pageTime(),
    entryTypes,
    notes: () =>
      entryTypes().includes('event')
        ? []
        : ['This app’s React Native does not time presses and long tasks: that takes the New Architecture of a recent version (tried with 0.86). Render times, marks and measures still work.'],
    observe(emit, isConnected, options) {
      const unwatch = watchStartup(perf, pageTime(bundle), (start, startup) => emit('perf.navigation', { id: 1, type: 'startup', url: '', start, startup }));
      const stop = observeNative(emit, isConnected, { threshold: options.threshold, zero, events: rawEvents(), serialize: options.serialize });
      return () => {
        unwatch();
        stop();
      };
    },
    monitor: () => monitor(perf),
    samples: 'hermes',
  };
}

/** `bundle` is a page time. */
function watchStartup(perf: NativePerformance, bundle: number, report: (start: number, startup: PerfStartup) => void): () => void {
  let ran: number | undefined;
  let render: number | undefined;
  let done = false;
  /** A time of the runtime's own start, when it is of this load of the JavaScript. */
  const own = (time: number | null | undefined, from: number, to: number) => (typeof time === 'number' && time > 0 && pageTime(time) >= from && pageTime(time) <= to ? pageTime(time) : undefined);
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(first);
    clearTimeout(giveUp);
    hook.undo();
    const end = own(perf.rnStartupTiming?.endTime, bundle, bundle + LONGEST_START_MS) ?? ran;
    // Page time 0, unless the app said only later when its native side began, as on Android.
    const start = own(perf.rnStartupTiming?.startTime, bundle - LONGEST_START_MS, bundle) ?? 0;
    report(round(start), { bundle: round(bundle - start), ...(end !== undefined && { ran: round(end - start) }), ...(render !== undefined && { render: round(render - start) }) });
  };
  let late = false;
  const hook = installReactHook((root) => {
    if (done || late || render !== undefined || !root?.current?.child) return;
    render = pageTime();
    setTimeout(finish, 0);
  });
  // `init()` can run long after the start: the commits and timers it sees then are none of the start's.
  late = onScreen(hook.hook) ?? own(perf.rnStartupTiming?.endTime, bundle, pageTime()) !== undefined;
  // A timer runs once the bundle, which this is a part of, is through.
  const first = setTimeout(() => (late ? finish() : (ran = pageTime())), 0);
  const giveUp = setTimeout(finish, WAIT_FOR_RENDER_MS);
  return () => {
    done = true;
    clearTimeout(first);
    clearTimeout(giveUp);
    hook.undo();
  };
}

/** Whether React has rendered the app already; undefined where no renderer has told the hook of itself. */
function onScreen(hook: ReturnType<typeof installReactHook>['hook']): boolean | undefined {
  const renderers = hook?.renderers instanceof Map ? [...hook.renderers.keys()] : [];
  if (renderers.length === 0 || typeof hook?.getFiberRoots !== 'function') return undefined;
  return renderers.some((id) => [...(hook.getFiberRoots!(id) ?? [])].some((root) => (root as { current?: { child?: unknown } }).current?.child != null));
}

/** What React Native's renderer tells of each native event; made for measuring, and not part of its public exports. */
function rawEvents(): RawEvents | undefined {
  try {
    const module = typeof require === 'function' ? (require('react-native/Libraries/Core/RawEventEmitter') as { default?: RawEvents }) : undefined;
    return typeof module?.default?.addListener === 'function' ? module.default : undefined;
  } catch {
    return undefined;
  }
}

/** Memory of the JavaScript engine, and how many frames a second the JavaScript thread keeps up with. */
function monitor(perf: NativePerformance): { read(): Record<string, number>; stop(): void } {
  let frames = 0;
  let since = perf.now();
  let request = 0;
  const tick = () => {
    frames++;
    request = scope.requestAnimationFrame!(tick);
  };
  if (scope.requestAnimationFrame) request = scope.requestAnimationFrame(tick);
  return {
    read() {
      const time = perf.now();
      const values: Record<string, number> = {};
      // None at all: the app is in the background.
      if (frames > 0 && time > since) values.fps = Math.round((frames * 1_000) / (time - since));
      frames = 0;
      since = time;
      const { memory } = perf;
      if (typeof memory?.usedJSHeapSize === 'number') values.jsHeap = memory.usedJSHeapSize;
      if (typeof memory?.totalJSHeapSize === 'number') values.jsHeapTotal = memory.totalJSHeapSize;
      return values;
    },
    stop() {
      scope.cancelAnimationFrame?.(request);
    },
  };
}

const round = (value: number) => Math.round(value * 10) / 10;
