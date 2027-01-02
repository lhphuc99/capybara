import { randomUUID } from 'node:crypto';
import { appStart, observeNative } from '@capybara-devtools/core';
import { PERF_MAX_MONITOR_MS, type PerfEnvPayload } from '@capybara-devtools/protocol';
import { debug } from './debug.js';
import type { CdpCall, EvaluateResult } from './metro-debugger.js';

/** React Native's inspector forwards calls of this runtime function as Runtime.bindingCalled. */
export const PERF_BINDING = '__capybaraPerf';

/** What `observeNative` sends. */
const KINDS = new Set(['perf.navigation', 'perf.interaction', 'perf.presses', 'perf.frame', 'perf.timing'] as const);
type PerfKind = typeof KINDS extends Set<infer K> ? K : never;

const RENEW_MS = 2_000;
const LEASE_MS = 15_000;
/** Tries at an app that cannot be measured, or not yet: each has it compile the collector. */
const MAX_INSTALLS = 30;
const SAMPLE_MS = 1_000;
/** A batch holds 100 timings at most, each with up to 1 KB of detail. */
const MAX_REPORT = 256 * 1024;

export interface MetroPerformance {
  /** Samples memory once a second until `ttl` ms from now; answers with when that is. */
  monitor(ttl: number): number;
  stop(): Promise<void>;
}

/** What the app said of itself when measuring began. */
interface Installed {
  timeOrigin: number;
  entryTypes: string[];
  dev: boolean;
}

/**
 * Measures presses, long tasks, marks and measures of an app without the SDK, and keeps the lease of what does so in
 * the app alive while connected.
 */
export function watchMetroPerformance(
  call: CdpCall,
  contextId: number,
  report: { env(env: PerfEnvPayload): void; samples(values: Record<string, number>): void },
): MetroPerformance {
  const owner = randomUUID();
  let stopped = false;
  let told = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let until = 0;
  let sampling: ReturnType<typeof setInterval> | undefined;
  let reading = false;

  const evaluate = async (expression: string) => (await call<EvaluateResult>('Runtime.evaluate', { expression, contextId, returnByValue: true })).result?.value;
  const lease = (action: 'renew' | 'stop') => evaluate(`(${leasePerformance.toString()})(${JSON.stringify(action)}, ${JSON.stringify(owner)}, ${LEASE_MS})`);
  const install = () =>
    evaluate(`(${trackPerformance.toString()})(${JSON.stringify(owner)}, ${LEASE_MS}, ${JSON.stringify(PERF_BINDING)}, ${appStart.toString()}, ${observeNative.toString()})`);
  let installs = 0;
  const tick = async () => {
    if (stopped) return;
    try {
      let about = await lease('renew');
      if (about === undefined && !stopped && installs < MAX_INSTALLS) {
        installs++;
        about = await install();
        if (about !== undefined) installs = 0;
      }
      const installed = parseInstalled(about);
      if (installed && !told && !stopped) {
        told = true;
        const { dev, timeOrigin, entryTypes } = installed;
        report.env({
          source: 'metro',
          build: dev ? 'development' : 'production',
          timeOrigin,
          entryTypes,
          notes: [
            'Read through Metro, without the SDK: render times, and the app’s start, take @capybara-devtools/react-native in the app.',
            ...(entryTypes.includes('event') ? [] : ['This app’s React Native does not time presses and long tasks: that takes the New Architecture of a recent version (tried with 0.86).']),
          ],
        });
      }
    } catch (error) {
      if (!told) debug('Could not measure the app through Metro', error);
    }
    if (!stopped) {
      timer = setTimeout(() => void tick(), RENEW_MS);
      timer.unref();
    }
  };
  // The binding must exist before anything is reported through it.
  void call('Runtime.addBinding', { name: PERF_BINDING, executionContextId: contextId })
    .catch(() => {})
    .then(tick);

  const endSampling = () => {
    clearInterval(sampling);
    sampling = undefined;
  };
  const sample = async () => {
    if (stopped || Date.now() > until) return endSampling();
    if (reading) return;
    reading = true;
    try {
      const { usedSize, totalSize } = await call<{ usedSize?: unknown; totalSize?: unknown }>('Runtime.getHeapUsage');
      if (typeof usedSize === 'number' && !stopped) report.samples({ jsHeap: usedSize, ...(typeof totalSize === 'number' && { jsHeapTotal: totalSize }) });
    } catch {
      // the app is gone or its engine does not say
    } finally {
      reading = false;
    }
  };

  return {
    monitor(ttl) {
      until = Math.max(until, Date.now() + Math.min(Math.max(Number(ttl) || 0, 0), PERF_MAX_MONITOR_MS));
      if (!sampling && !stopped) {
        sampling = setInterval(() => void sample(), SAMPLE_MS);
        sampling.unref();
        void sample();
      }
      return until;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      endSampling();
      return lease('stop')
        .catch(() => {})
        .then(() => call('Runtime.removeBinding', { name: PERF_BINDING }))
        .then(
          () => {},
          () => {},
        );
    },
  };
}

function parseInstalled(value: unknown): Installed | undefined {
  try {
    const given = typeof value === 'string' ? (JSON.parse(value) as Partial<Installed> | null) : undefined;
    if (!given || typeof given.timeOrigin !== 'number' || !Array.isArray(given.entryTypes)) return undefined;
    return { timeOrigin: given.timeOrigin, entryTypes: given.entryTypes.filter((type) => typeof type === 'string').slice(0, 30), dev: given.dev === true };
  } catch {
    return undefined;
  }
}

/** Returns the event a binding call carries, or undefined for anything else. */
export function parsePerfReport(payload: unknown): { kind: PerfKind; payload: Record<string, unknown>; ts?: number; mono?: number } | undefined {
  if (typeof payload !== 'string' || payload.length > MAX_REPORT) return undefined;
  try {
    const report = JSON.parse(payload) as { kind?: unknown; payload?: unknown; ts?: unknown; mono?: unknown } | null;
    if (!report || !KINDS.has(report.kind as PerfKind) || !report.payload || typeof report.payload !== 'object' || Array.isArray(report.payload)) return undefined;
    return {
      kind: report.kind as PerfKind,
      payload: report.payload as Record<string, unknown>,
      ...(typeof report.ts === 'number' && { ts: report.ts }),
      ...(typeof report.mono === 'number' && { mono: report.mono }),
    };
  } catch {
    return undefined;
  }
}

interface Tracker {
  owners: Map<string, number>;
  about: string;
  dispose(): void;
}

/**
 * Self-contained, evaluated in the app every two seconds, so short: the collector's source takes a phone several
 * milliseconds to compile. Undefined when there is no collector to renew.
 */
export function leasePerformance(action: 'renew' | 'stop', owner: string, ttl: number): string | undefined {
  const tracker = (globalThis as any).__CAPYBARA_PERF_TRACKER_V1__ as Tracker | undefined;
  if (!tracker) return undefined;
  if (action === 'renew') {
    tracker.owners.set(owner, Date.now() + ttl);
    return tracker.about;
  }
  tracker.owners.delete(owner);
  if (!tracker.owners.size) tracker.dispose();
  return undefined;
}

/**
 * Self-contained, evaluated in the app. As `trackWebSockets`: one collector serves every connected Capybara, each
 * refreshes a lease, and it is removed when the last lease ends, so a vanished debugger cannot leave it.
 */
export function trackPerformance(owner: string, ttl: number, binding: string, startOf: typeof appStart, observe: typeof observeNative): string | undefined {
  const root = globalThis as any;
  const KEY = '__CAPYBARA_PERF_TRACKER_V1__';
  let tracker = root[KEY] as Tracker | undefined;
  if (!tracker) {
    const perf = root.performance;
    const began = startOf();
    if (!began || typeof setInterval !== 'function') return undefined;
    const { zero } = began;
    let events: any;
    try {
      for (const [id, module] of root.__r?.getModules?.() ?? []) {
        if (!/Libraries[\\/]Core[\\/]RawEventEmitter\.js$/.test(module?.verboseName ?? '')) continue;
        // React Native loads it with the first touch; it holds nothing but its listeners.
        events = (module.isInitialized ? module.publicModule?.exports : root.__r(id))?.default;
        break;
      }
    } catch {
      // without it, presses have no target
    }
    const stop = observe(
      (kind, payload) => {
        const report = root[binding];
        if (typeof report === 'function') report(JSON.stringify({ kind, payload, ts: Date.now(), mono: Math.round((perf.now() - zero) * 10) / 10 }));
      },
      () => typeof root[binding] === 'function',
      { threshold: 16, zero, ...(typeof events?.addListener === 'function' && { events }) },
    );
    const owners = new Map<string, number>();
    let disposed = false;
    const created: Tracker = {
      owners,
      about: JSON.stringify({ timeOrigin: Date.now() - (perf.now() - zero), entryTypes: [...(root.PerformanceObserver?.supportedEntryTypes ?? [])], dev: root.__DEV__ === true }),
      dispose() {
        if (disposed) return;
        disposed = true;
        clearInterval(expiry);
        owners.clear();
        stop();
        if (root[KEY] === created) delete root[KEY];
      },
    };
    const expiry = setInterval(() => {
      const time = Date.now();
      for (const [id, deadline] of owners) if (deadline <= time) owners.delete(id);
      if (!owners.size) created.dispose();
    }, 5_000);
    tracker = created;
    root[KEY] = created;
  }
  tracker.owners.set(owner, Date.now() + ttl);
  return tracker.about;
}
