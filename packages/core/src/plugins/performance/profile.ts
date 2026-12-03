import {
  PERF_MAX_PROFILE_BYTES,
  PERF_MAX_PROFILE_FRAMES,
  PERF_MAX_PROFILE_SAMPLES,
  PERF_MAX_PROFILE_STACKS,
  type PerfEnvPayload,
  type PerfProfilePayload,
} from '@capybara-devtools/protocol';

// Samples of the page's call stacks with the JS Self-Profiling API, for the slow moments the collector reports. A
// profiler gives its samples only once stopped, so one runs all the time and is swapped for a new one to read it.

export type ProfilerState = NonNullable<PerfEnvPayload['profiler']>['state'];

/** The browser's `ProfilerTrace`. */
interface Trace {
  resources: string[];
  frames: Array<{ name: string; resourceId?: number; line?: number; column?: number }>;
  stacks: Array<{ frameId: number; parentId?: number }>;
  samples: Array<{ timestamp: number; stackId?: number }>;
}

interface BrowserProfiler {
  readonly sampleInterval: number;
  stop(): Promise<Trace>;
  addEventListener?(type: 'samplebufferfull', listener: () => void): void;
}

type ProfilerConstructor = new (options: { sampleInterval: number; maxBufferSize: number }) => BrowserProfiler;

export interface StackSampler {
  state(): ProfilerState;
  /** Profiles of the spans of page time, read from the samples taken so far. */
  cut(spans: Array<[number, number]>): Promise<PerfProfilePayload[]>;
  /** Stops or starts sampling as `active` now says, unless held. */
  check(): void;
  /** Keeps sampling stopped while true, e.g. while a trace is recorded: its profiler would show in the trace. */
  hold(held: boolean): void;
  stop(): void;
}

export interface SamplerOptions {
  /** Ms between samples asked for; the browser rounds it up. */
  interval: number;
  /** Samples a profiler keeps; it stops taking them when full. */
  buffer: number;
  /** Whether sampling is worth its cost now: someone is connected, the page is in view. */
  active: () => boolean;
}

/** Samples of a stopped profiler are kept this long, for a span that began before the swap. */
const KEEP_MS = 10_000;
/** Swapped before it fills: a full profiler takes no more samples. */
const FILL = 0.8;

/**
 * Starts sampling the page's call stacks when the browser can and the page was served with
 * `Document-Policy: js-profiling`. `scope` is the page's global object.
 */
export function sampleStacks(scope: Record<string, any>, options: SamplerOptions): StackSampler {
  const Profiler = scope.Profiler as ProfilerConstructor | undefined;
  const now = () => scope.performance.now() as number;
  let state: ProfilerState = typeof Profiler === 'function' ? 'paused' : 'unsupported';
  let current: { profiler: BrowserProfiler; since: number } | undefined;
  /** Traces of stopped profilers, newest last, as long as a span may still want them. */
  let stopped: Array<{ trace: Promise<Trace | undefined>; until: number }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;

  const create = (): boolean => {
    try {
      const profiler = new Profiler!({ sampleInterval: options.interval, maxBufferSize: options.buffer });
      current = { profiler, since: now() };
      // Chrome still gives the whole trace once full; a browser that follows the spec to the letter would not.
      profiler.addEventListener?.('samplebufferfull', () => swap());
      state = 'on';
      schedule(profiler.sampleInterval || options.interval);
      return true;
    } catch (error) {
      current = undefined;
      // The page was served without the header the browser needs.
      state = (error as { name?: string })?.name === 'NotAllowedError' ? 'blocked' : 'off';
      return false;
    }
  };
  const schedule = (interval: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => swap(), interval * options.buffer * FILL);
  };
  /** Stops the running profiler, keeps what it took, and starts the next one at once: the smallest gap. */
  const swap = (restart = true) => {
    const old = current;
    current = undefined;
    if (old) {
      let trace: Promise<Trace | undefined>;
      try {
        trace = old.profiler.stop().catch(() => undefined);
      } catch {
        trace = Promise.resolve(undefined);
      }
      stopped.push({ trace, until: now() + KEEP_MS });
    }
    const time = now();
    stopped = stopped.filter((kept) => kept.until > time);
    if (restart && !held && options.active() && state !== 'blocked' && state !== 'off') create();
    else if (state === 'on') state = 'paused';
  };
  const check = () => {
    if (held || !options.active()) {
      if (current) swap(false);
      if (timer !== undefined) clearTimeout(timer);
    } else if (!current && state === 'paused') create();
  };

  if (state === 'paused') check();
  scope.document?.addEventListener?.('visibilitychange', check);

  return {
    state: () => state,
    async cut(spans) {
      if (spans.length === 0 || (state !== 'on' && stopped.length === 0)) return [];
      // Reading means stopping: the samples so far end up in the stopped traces.
      swap(options.active());
      const traces = (await Promise.all(stopped.map((kept) => kept.trace))).filter((trace): trace is Trace => trace !== undefined);
      const interval = current?.profiler.sampleInterval || options.interval;
      return spans.flatMap(([from, to]) => {
        const profile = profileOf(traces, from, to, interval);
        return profile ? [profile] : [];
      });
    },
    check,
    hold(next) {
      held = next;
      check();
    },
    stop() {
      if (timer !== undefined) clearTimeout(timer);
      scope.document?.removeEventListener?.('visibilitychange', check);
      swap(false);
      stopped = [];
      if (state === 'on' || state === 'paused') state = 'off';
    },
  };
}

/**
 * One profile of a span of page time from the traces that cover it: only the samples in the span, and only the
 * stacks, frames and scripts they use, numbered anew. Cut to the limits by dropping the latest samples.
 */
export function profileOf(traces: readonly Trace[], from: number, to: number, interval: number): PerfProfilePayload | undefined {
  const picked: Array<{ trace: Trace; timestamp: number; stackId?: number }> = [];
  for (const trace of traces) {
    for (const sample of trace.samples) {
      if (sample.timestamp >= from && sample.timestamp <= to) picked.push({ trace, timestamp: sample.timestamp, ...(sample.stackId !== undefined && { stackId: sample.stackId }) });
    }
  }
  picked.sort((a, b) => a.timestamp - b.timestamp);
  if (!picked.some((sample) => sample.stackId !== undefined)) return undefined;
  let count = Math.min(picked.length, PERF_MAX_PROFILE_SAMPLES);
  for (;;) {
    const profile = build(picked.slice(0, count), from, to, interval);
    const truncated = count < picked.length;
    const fits = profile.frames.length <= PERF_MAX_PROFILE_FRAMES && profile.stacks.length <= PERF_MAX_PROFILE_STACKS && JSON.stringify(profile).length <= PERF_MAX_PROFILE_BYTES - 32;
    if (fits) return truncated ? { ...profile, truncated: true } : profile;
    if (count <= 1) return undefined;
    count = Math.floor(count / 2);
  }
}

function build(samples: Array<{ trace: Trace; timestamp: number; stackId?: number }>, from: number, to: number, interval: number): PerfProfilePayload {
  const resources: string[] = [];
  const frames: PerfProfilePayload['frames'] = [];
  const stacks: PerfProfilePayload['stacks'] = [];
  // Ids are per trace: the next profiler's trace has its own for the same function and the same stack, which become
  // one by what they are.
  const resourceIds = new Map<string, number>();
  const frameIds = new Map<string, number>();
  const stackIds = new Map<string, number>();
  const known = new Map<Trace, Map<number, number>>();
  const resourceOf = (url: string) => {
    let id = resourceIds.get(url);
    if (id === undefined) {
      id = resources.push(url) - 1;
      resourceIds.set(url, id);
    }
    return id;
  };
  const frameOf = (trace: Trace, id: number) => {
    const frame = trace.frames[id];
    const url = frame?.resourceId === undefined ? undefined : trace.resources[frame.resourceId]?.slice(0, 512);
    const name = (frame?.name ?? '').slice(0, 120);
    const key = `${name}\u0000${url ?? ''}\u0000${frame?.line ?? ''}\u0000${frame?.column ?? ''}`;
    let mine = frameIds.get(key);
    if (mine === undefined) {
      mine =
        frames.push({
          name,
          ...(url !== undefined && { resource: resourceOf(url) }),
          ...(frame?.line !== undefined && { line: frame.line }),
          ...(frame?.column !== undefined && { column: frame.column }),
        }) - 1;
      frameIds.set(key, mine);
    }
    return mine;
  };
  const stackOf = (trace: Trace, id: number): number => {
    const ofTrace = known.get(trace) ?? known.set(trace, new Map()).get(trace)!;
    const seen = ofTrace.get(id);
    if (seen !== undefined) return seen;
    const stack = trace.stacks[id];
    if (!stack) return -1;
    const parent = stack.parentId === undefined ? -1 : stackOf(trace, stack.parentId);
    const frame = frameOf(trace, stack.frameId);
    const key = `${frame}:${parent}`;
    let mine = stackIds.get(key);
    if (mine === undefined) {
      mine = stacks.push({ frame, ...(parent >= 0 && { parent }) }) - 1;
      stackIds.set(key, mine);
    }
    ofTrace.set(id, mine);
    return mine;
  };
  const times: number[] = [];
  const stackList: number[] = [];
  for (const sample of samples) {
    times.push(Math.round((sample.timestamp - from) * 10) / 10);
    stackList.push(sample.stackId === undefined ? -1 : stackOf(sample.trace, sample.stackId));
  }
  return { start: Math.round(from * 10) / 10, end: Math.round(to * 10) / 10, interval, resources, frames, stacks, times, stackOf: stackList };
}
