import { PERF_MAX_MONITOR_MS, type PerfCommit, type PerfEnvPayload, type PerformanceCommands } from '@capybara-devtools/protocol';
import { getActiveClient, type Plugin, type PluginContext } from '../../client.js';
import type { PerfEmit } from './observe.js';
import { watchRenders } from './renders.js';

export { observePerformance, type ObserveOptions, type PerfEmit, type WebVitalsLike } from './observe.js';

export interface PerformancePluginOptions {
  /** Interactions quicker than this many ms are not recorded. Default 16, the shortest browsers report. */
  interactionThreshold?: number;
  /** React component render times, from development builds of React. Default true. */
  renders?: boolean;
  /** What the page loads, from Resource Timing. Default true. */
  resources?: boolean;
}

/** What a platform measures with; the web SDK observes the page and its Web Vitals. */
export interface PerformancePlatform {
  build: 'development' | 'production';
  observe?: (emit: PerfEmit, isConnected: () => boolean, options: { threshold: number; resources: boolean; serialize: (value: unknown) => unknown }) => () => void;
  /** Starts sampling numbers for `monitor` until `stop`. */
  monitor?: () => { read(): Record<string, number>; stop(): void };
  highlight?: (selector: string) => boolean;
  entryTypes?: () => string[];
  timeOrigin?: () => number | undefined;
  /** Whether the page is out of view now, as the measuring starts. */
  background?: () => boolean;
}

/** React commits sent per batch, the slowest; the rest are counted as skipped. */
const COMMITS_PER_BATCH = 20;
/** Commits held while Capybara is not connected. */
const COMMITS_WAITING = 200;
const BATCH_MS = 1_000;
const SAMPLE_MS = 1_000;

export function performancePlugin(options: PerformancePluginOptions, platform: PerformancePlatform): Plugin {
  let ctx: PluginContext | undefined;
  let env: PerfEnvPayload = { source: 'sdk', build: platform.build };
  let until = 0;
  let sampler: { read(): Record<string, number>; stop(): void } | undefined;
  let sampleTimer: ReturnType<typeof setInterval> | undefined;

  const isConnected = () => getActiveClient()?.connected === true;
  const announce = (change: Partial<PerfEnvPayload>) => {
    env = { ...env, ...change };
    ctx?.emit('perf.env', env);
  };

  const stopSampling = () => {
    if (sampleTimer !== undefined) clearInterval(sampleTimer);
    sampleTimer = undefined;
    sampler?.stop();
    sampler = undefined;
  };
  const sample = () => {
    if (!sampler || Date.now() > until) return stopSampling();
    try {
      ctx?.emit('perf.samples', { source: 'page', samples: [{ t: Date.now(), values: sampler.read() }] });
    } catch {
      stopSampling();
    }
  };

  const commands: { [M in keyof PerformanceCommands]: (params: PerformanceCommands[M]['params']) => PerformanceCommands[M]['result'] } = {
    status: () => ({ env, monitoring: sampler !== undefined && Date.now() <= until }),
    // Viewers cannot be told apart, so the latest end of all their leases wins.
    monitor: (params) => {
      const ttl = Math.min(Math.max(Number(params?.ttl) || 0, 0), PERF_MAX_MONITOR_MS);
      until = Math.max(until, Date.now() + ttl);
      if (!sampler && platform.monitor && ttl > 0) {
        sampler = platform.monitor();
        sampleTimer = setInterval(sample, SAMPLE_MS);
      }
      return { until };
    },
    highlight: (params) => ({ found: typeof params?.selector === 'string' && platform.highlight?.(params.selector) === true }),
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
      });

      if (platform.observe) {
        teardowns.push(
          platform.observe(context.emit, isConnected, {
            threshold: options.interactionThreshold ?? 16,
            resources: options.resources !== false,
            serialize: context.serialize,
          }),
        );
      }

      if (options.renders !== false) {
        let commits: PerfCommit[] = [];
        let skipped = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const flush = () => {
          timer = undefined;
          if (!isConnected()) {
            if (commits.length > 0) timer = setTimeout(flush, BATCH_MS);
            return;
          }
          const batch = commits.splice(0).sort((a, b) => b.duration - a.duration);
          skipped += Math.max(0, batch.length - COMMITS_PER_BATCH);
          const sent = batch.slice(0, COMMITS_PER_BATCH).sort((a, b) => a.start - b.start);
          if (sent.length > 0) context.emit('perf.render', skipped > 0 ? { commits: sent, skipped } : { commits: sent });
          skipped = 0;
        };
        const stop = watchRenders(
          (commit) => {
            commits.push(commit);
            if (commits.length > COMMITS_WAITING) {
              skipped += commits.length - COMMITS_WAITING;
              commits = commits.slice(-COMMITS_WAITING);
            }
            timer ??= setTimeout(flush, BATCH_MS);
          },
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
        teardowns.push(() => {
          stop();
          if (timer !== undefined) clearTimeout(timer);
        });
      }

      return () => {
        for (const teardown of teardowns) teardown();
        ctx = undefined;
      };
    },
  };
}
