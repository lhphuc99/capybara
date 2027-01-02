import { PERF_MAX_MONITOR_MS, type PerfCommit, type PerfEnvPayload, type PerformanceCommands, type PerfSamplesPayload } from '@capybara-devtools/protocol';
import { getActiveClient, type Plugin, type PluginContext } from '../../client.js';
import { awaitFrameworks, type FrameworkLoader } from './await-frameworks.js';
import type { FrameworkReader } from './frameworks.js';
import type { PerfCollector, PerfEmit } from './observe.js';
import type { StackSampler } from './profile.js';
import { watchRenders } from './renders.js';

export { readFrameworks, type FrameworkHost, type FrameworkReader } from './frameworks.js';
export { observePerformance, type ObserveOptions, type PerfCollector, type PerfCollectorKind, type PerfEmit, type WebVitalsLike } from './observe.js';
export { appStart, observeNative, type NativeObserveOptions, type RawEvents } from './native.js';
export { timeTasks } from './tasks.js';
export { sampleStacks, type SamplerOptions, type StackSampler } from './profile.js';

export interface PerformancePluginOptions {
  /** Interactions quicker than this many ms are not recorded. Default 16, the shortest browsers report. */
  interactionThreshold?: number;
  /** Component render times, from development builds of React, Vue and Angular. Default true. */
  renders?: boolean;
  /** What the page loads, from Resource Timing. Default true. */
  resources?: boolean;
  /**
   * Which functions ran during a slow interaction or long frame, from samples of the call stacks, where the browser
   * can take them and the page is served with `Document-Policy: js-profiling`. Default true.
   */
  profile?: boolean;
}

/** What a platform measures with; the web SDK observes the page and its Web Vitals. */
export interface PerformancePlatform {
  build: 'development' | 'production';
  observe?: (emit: PerfEmit, isConnected: () => boolean, options: { threshold: number; resources: boolean; serialize: (value: unknown) => unknown; readers?: readonly FrameworkReader[] }) => PerfCollector;
  /** What reads Vue, Svelte and Angular, loaded once the page has one. */
  frameworks?: FrameworkLoader;
  /** Starts sampling numbers for `monitor` until `stop`. */
  monitor?: () => { read(): Record<string, number>; stop(): void };
  /** Whose numbers `monitor` reads. Default `page`. */
  samples?: PerfSamplesPayload['source'];
  /** What to say about the measuring from the start, e.g. what this app's runtime lacks. */
  notes?: () => string[];
  highlight?: (selector: string) => boolean;
  entryTypes?: () => string[];
  timeOrigin?: () => number | undefined;
  /** Whether the page is out of view now, as the measuring starts. */
  background?: () => boolean;
  /** Starts sampling call stacks; `connected` says whether anyone would get them. */
  profile?: (connected: () => boolean) => StackSampler;
}

/** Commits sent per batch, the slowest; the rest are counted as skipped. */
const COMMITS_PER_BATCH = 20;
/** Commits held while Capybara is not connected. */
const COMMITS_WAITING = 200;
const BATCH_MS = 1_000;
/** Without a connection it is looked for less and less often, as a timer that never ends keeps the app awake. */
const MAX_WAIT_MS = 10_000;
const SAMPLE_MS = 1_000;
/** Interactions and frames at least this long get a profile: under 10 samples say too little. */
const PROFILE_FROM_MS = 100;
/** A profile starts this much before what it is about and ends as much after, for what led to it. */
const PROFILE_MARGIN_MS = 20;
const PROFILES_PER_BATCH = 3;
const PROFILES_PER_MINUTE = 30;
/** How often sampling is stopped while no one is connected, and started again once someone is. */
const PROFILE_CHECK_MS = 5_000;

export function performancePlugin(options: PerformancePluginOptions, platform: PerformancePlatform): Plugin {
  let ctx: PluginContext | undefined;
  let env: PerfEnvPayload = { source: 'sdk', build: platform.build };
  const samplesOf = platform.samples ?? 'page';
  let until = 0;
  let sampler: StackSampler | undefined;
  let monitorSampler: { read(): Record<string, number>; stop(): void } | undefined;
  let sampleTimer: ReturnType<typeof setInterval> | undefined;
  let collector: PerfCollector | undefined;

  const isConnected = () => getActiveClient()?.connected === true;
  const announce = (change: Partial<PerfEnvPayload>) => {
    env = { ...env, ...change };
    ctx?.emit('perf.env', env);
  };

  const stopSampling = () => {
    if (sampleTimer !== undefined) clearInterval(sampleTimer);
    sampleTimer = undefined;
    monitorSampler?.stop();
    monitorSampler = undefined;
  };
  const sample = () => {
    if (!monitorSampler || Date.now() > until) return stopSampling();
    try {
      ctx?.emit('perf.samples', { source: samplesOf, samples: [{ t: Date.now(), values: monitorSampler.read() }] });
    } catch {
      stopSampling();
    }
  };
  const announceProfiler = () => {
    if (sampler && env.profiler?.state !== sampler.state()) announce({ profiler: { state: sampler.state() } });
  };

  const commands: { [M in keyof PerformanceCommands]: (params: PerformanceCommands[M]['params']) => PerformanceCommands[M]['result'] } = {
    status: () => ({ env, monitoring: monitorSampler !== undefined && Date.now() <= until }),
    // Viewers cannot be told apart, so the latest end of all their leases wins.
    monitor: (params) => {
      const ttl = Math.min(Math.max(Number(params?.ttl) || 0, 0), PERF_MAX_MONITOR_MS);
      until = Math.max(until, Date.now() + ttl);
      if (!monitorSampler && platform.monitor && ttl > 0) {
        monitorSampler = platform.monitor();
        sampleTimer = setInterval(sample, SAMPLE_MS);
      }
      return { until };
    },
    highlight: (params) => ({ found: typeof params?.selector === 'string' && platform.highlight?.(params.selector) === true }),
    inspect: () => ({ sent: collector?.inspect?.() === true }),
    profile: (params) => {
      sampler?.hold(params?.hold === true);
      announceProfiler();
      return { state: sampler?.state() ?? 'off' };
    },
  };

  return {
    name: 'performance',
    commands,
    setup(context) {
      ctx = context;
      const teardowns: Array<() => void> = [stopSampling];
      announce({
        ...(platform.timeOrigin?.() !== undefined && { timeOrigin: platform.timeOrigin?.() }),
        ...(platform.entryTypes && { entryTypes: platform.entryTypes() }),
        ...(platform.background?.() && { background: true as const }),
        ...(platform.notes && platform.notes().length > 0 && { notes: platform.notes() }),
      });

      let emit: PerfEmit = context.emit;
      if (options.profile !== false && platform.profile) {
        const stacks = platform.profile(isConnected);
        sampler = stacks;
        announceProfiler();
        let spans: Array<[number, number]> = [];
        let cutting: ReturnType<typeof setTimeout> | undefined;
        const sent: number[] = [];
        let dropped = 0;
        const cut = async () => {
          cutting = undefined;
          // Spans that overlap are one moment: a slow click and the long frame it ran in.
          const merged: Array<[number, number]> = [];
          for (const span of spans.splice(0).sort((a, b) => a[0] - b[0])) {
            const last = merged.at(-1);
            if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
            else merged.push([...span]);
          }
          const time = Date.now();
          while (sent.length > 0 && time - sent[0]! > 60_000) sent.shift();
          const room = Math.max(0, Math.min(PROFILES_PER_BATCH, PROFILES_PER_MINUTE - sent.length));
          const chosen = merged.sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, room);
          dropped += merged.length - chosen.length;
          if (chosen.length === 0) return;
          try {
            for (const profile of await stacks.cut(chosen.sort((a, b) => a[0] - b[0]))) {
              sent.push(Date.now());
              ctx?.emit('perf.profile', dropped > 0 ? { ...profile, skipped: dropped } : profile);
              dropped = 0;
            }
          } catch {
            // A profile lost is a section missing, not a page broken.
          }
          announceProfiler();
        };
        emit = (kind, payload) => {
          context.emit(kind, payload);
          // The collector sends only once connected: the first thing it sends starts the sampling the plugin could
          // not start before.
          if (stacks.state() === 'paused') {
            stacks.check();
            announceProfiler();
          }
          if (kind !== 'perf.interaction' && kind !== 'perf.frame') return;
          const { start, duration } = payload as { start: number; duration: number };
          if (!(duration >= PROFILE_FROM_MS)) return;
          spans.push([start - PROFILE_MARGIN_MS, start + duration + PROFILE_MARGIN_MS]);
          cutting ??= setTimeout(() => void cut(), 0);
        };
        const checking = setInterval(() => {
          stacks.check();
          announceProfiler();
        }, PROFILE_CHECK_MS);
        teardowns.push(() => {
          clearInterval(checking);
          if (cutting !== undefined) clearTimeout(cutting);
          spans = [];
          stacks.stop();
          sampler = undefined;
        });
      }

      // What components took to render, from whichever framework says so.
      let commits: PerfCommit[] = [];
      let skipped = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wait = BATCH_MS;
      const flush = () => {
        timer = undefined;
        if (!isConnected()) {
          wait = Math.min(wait * 2, MAX_WAIT_MS);
          if (commits.length > 0) timer = setTimeout(flush, wait);
          return;
        }
        wait = BATCH_MS;
        const batch = commits.splice(0).sort((a, b) => b.duration - a.duration);
        skipped += Math.max(0, batch.length - COMMITS_PER_BATCH);
        const sent = batch.slice(0, COMMITS_PER_BATCH).sort((a, b) => a.start - b.start);
        if (sent.length > 0) context.emit('perf.render', skipped > 0 ? { commits: sent, skipped } : { commits: sent });
        skipped = 0;
      };
      const report = (commit: PerfCommit) => {
        if (options.renders === false) return;
        commits.push(commit);
        if (commits.length > COMMITS_WAITING) {
          skipped += commits.length - COMMITS_WAITING;
          commits = commits.slice(-COMMITS_WAITING);
        }
        if (timer !== undefined && wait > BATCH_MS && isConnected()) {
          clearTimeout(timer);
          timer = undefined;
          wait = BATCH_MS;
        }
        timer ??= setTimeout(flush, wait);
      };
      teardowns.push(() => {
        if (timer !== undefined) clearTimeout(timer);
      });

      const frameworks =
        platform.frameworks &&
        awaitFrameworks(platform.frameworks, {
          report,
          found: (framework) => announce({ frameworks: [...(env.frameworks ?? []).filter((one) => one.name !== framework.name), framework] }),
          failed: (name, error) => announce({ notes: [...(env.notes ?? []), `Stopped reading ${name}: ${error instanceof Error ? error.message : String(error)}`] }),
        });
      if (frameworks) teardowns.push(() => frameworks.stop());

      if (platform.observe) {
        const observed = platform.observe(emit, isConnected, {
          threshold: options.interactionThreshold ?? 16,
          resources: options.resources !== false,
          serialize: context.serialize,
          ...(frameworks && { readers: [frameworks.reader] }),
        });
        collector = observed;
        teardowns.push(() => {
          observed();
          collector = undefined;
        });
      }

      if (options.renders !== false) {
        const stop = watchRenders(
          report,
          (react) => {
            const notes = (env.notes ?? []).filter((note) => !note.startsWith('React reports render times'));
            if (react.note) notes.push(react.note);
            announce({ react: { version: react.version, profiling: react.profiling }, notes: notes.length > 0 ? notes : undefined });
          },
          (error) => {
            const note = `Stopped timing React renders: ${error instanceof Error ? error.message : String(error)}`;
            context.console.warn(`[capybara] ${note}`);
            announce({ notes: [...(env.notes ?? []), note] });
          },
        );
        teardowns.push(stop);
      }

      return () => {
        for (const teardown of teardowns) teardown();
        ctx = undefined;
      };
    },
  };
}
