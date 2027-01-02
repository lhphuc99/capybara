import { appStart } from '@capybara-devtools/core';
import {
  describeScript,
  fromCpuProfile,
  HEAP_CONFIRM_BYTES,
  joinProfileChunks,
  PERF_MAX_LOCATE,
  RECORDING_DEFAULT_SECONDS,
  RECORDING_MAX_SECONDS,
  type PerfAction,
  type PerfControlName,
  type PerfProfilePayload,
  type ProfileChunk,
} from '@capybara-devtools/protocol';
import { debug } from './debug.js';
import { CdpError, METHOD_NOT_FOUND, type CdpCall, type EvaluateResult } from './metro-debugger.js';
import { recordedFunctions, type Locate } from './recorded-functions.js';
import { Recorder, within, type CdpRecordingHost, type Run } from './recorder.js';

const SAVE_TIMEOUT_MS = 60_000;

export interface MetroRecorderHost extends CdpRecordingHost {
  /** The app's JavaScript context. */
  contextId: number;
}

interface TracedEvent {
  name?: string;
  /** Of the profile it is a part of: each thread has its own, with its own numbers for the functions. */
  id?: unknown;
  args?: { data?: ProfileChunk };
}

/**
 * Records a React Native app through Metro's debugger. A CPU profile is taken as a trace of the sampler alone: React
 * Native refuses a second trace in words, where a second `Profiler` would take over the samples of the first without
 * either knowing.
 */
export class MetroRecorder extends Recorder<MetroRecorderHost> {
  constructor(host: MetroRecorderHost) {
    super(host, 'The app closed or reloaded before the recording was saved');
  }

  async record(sessionId: string, action: Extract<PerfAction, { kind: 'record' }>): Promise<{ id: string } | { heap: number }> {
    if (this.run || this.starting) throw new Error('Capybara is recording this app already. Stop that first.');
    this.starting = true;
    try {
      if (action.what === 'heap') {
        const { usedSize } = await this.host.call<{ usedSize: number }>('Runtime.getHeapUsage');
        if (usedSize > HEAP_CONFIRM_BYTES && action.confirm !== true) return { heap: usedSize };
        const begun = await this.begin(sessionId, 'heap', 0, false, async () => (run) => this.takeHeap(this.host, run, usedSize, 'app'));
        void this.finish(this.run!);
        return begun;
      }
      if (action.what !== 'cpu') throw new Error('A React Native app can record a CPU profile or a heap snapshot');
      const seconds = Math.min(Math.max(Number(action.seconds) || RECORDING_DEFAULT_SECONDS, 1), RECORDING_MAX_SECONDS);
      return await this.begin(sessionId, 'cpu', seconds, false, (run) => this.startProfile(run));
    } finally {
      this.starting = false;
    }
  }

  private async startProfile(run: Run): Promise<Run['save']> {
    const profiles = new Map<unknown, ProfileChunk[]>();
    let lost = false;
    const complete = new Promise<void>((resolve) =>
      this.listeners.set('Tracing.tracingComplete', (params) => {
        this.listeners.clear();
        lost = (params as { dataLossOccurred?: boolean }).dataLossOccurred === true;
        resolve();
        // Ended by someone else, as when React Native DevTools closed.
        void this.finish(run);
      }),
    );
    this.listeners.set('Tracing.dataCollected', (params) => {
      for (const event of (params as { value?: TracedEvent[] }).value ?? []) {
        if ((event.name === 'Profile' || event.name === 'ProfileChunk') && event.args?.data) {
          const chunks = profiles.get(event.id) ?? [];
          profiles.set(event.id, chunks);
          chunks.push(event.args.data);
        }
      }
    });
    await this.host.call('Tracing.start', { categories: 'disabled-by-default-v8.cpu_profiler' }, 10_000).catch((error: unknown) => {
      this.listeners.clear();
      throw new Error(startFailed(error instanceof Error ? error.message : String(error)));
    });
    return async () => {
      // Refused when it was ended by something else.
      await this.host.call('Tracing.end', {}, SAVE_TIMEOUT_MS).catch((error: unknown) => debug('Could not end a recording through Metro', error));
      await within(complete, SAVE_TIMEOUT_MS, 'The app did not hand the recording over in time');
      // The app's code runs on one thread, save what React Native has it do at once for the one that draws.
      const [profile] = [...profiles.values()].map(joinProfileChunks).sort((a, b) => (b?.samples.length ?? 0) - (a?.samples.length ?? 0));
      if (!profile) throw new Error('The app gave no samples: its JavaScript engine does not take any');
      await run.writer.write(JSON.stringify(profile));
      const read = fromCpuProfile(profile, run.zero ?? profile.startTime);
      const locate: Locate = (positions) => this.host.locate(run.session!, positions);
      await namePackages(read, locate);
      const { summary } = await recordedFunctions(read, locate);
      return {
        view: { profile: read },
        done: {
          start: read.start,
          duration: Math.round(read.end - read.start),
          cpu: summary,
          ...(lost && { notes: ['The app lost part of the samples: a shorter recording has them all.'] }),
        },
      };
    };
  }

  /** As the app dates what it measures, on the clock its samples go by. */
  protected async pageZero(): Promise<number> {
    const reply = await this.host.call<EvaluateResult>('Runtime.evaluate', {
      expression: `JSON.stringify((${appStart.toString()})())`,
      contextId: this.host.contextId,
      returnByValue: true,
    });
    const began = JSON.parse(String(reply.result?.value ?? 'null')) as { zero: number } | null;
    if (!began) throw new Error('The app has no clock to date a recording by');
    return began.zero * 1_000;
  }
}

/** Functions looked up at most, which is more than an app runs in a minute. */
const MAX_NAMED = 3_000;

/** An app and its packages are one bundle: which of them each function is of, its place in the source files tells. */
async function namePackages(profile: PerfProfilePayload, locate: Locate): Promise<void> {
  const frames = profile.frames.filter((frame) => frame.resource !== undefined && frame.line !== undefined).slice(0, MAX_NAMED);
  for (let from = 0; from < frames.length; from += PERF_MAX_LOCATE) {
    const some = frames.slice(from, from + PERF_MAX_LOCATE);
    const places = await locate(some.map(({ resource, line, column }) => ({ url: profile.resources[resource!]!, line: line!, column: column ?? 1 }))).catch(() => []);
    some.forEach((frame, index) => {
      const of = places[index] && describeScript({ url: undefined, fn: frame.name, invokerType: '' }, places[index]);
      if (of && of.kind !== 'app') frame.package = of.package ?? 'a package';
    });
  }
}

/** What this app's debugger can record. Ending a trace that this socket did not begin does nothing but say so. */
export async function recordable(call: CdpCall): Promise<PerfControlName[]> {
  const missing = (error: unknown) => !(error instanceof CdpError) || error.code === METHOD_NOT_FOUND;
  const [trace, heap] = await Promise.all([
    call('Tracing.end').then(
      () => true,
      (error: unknown) => !missing(error),
    ),
    call('Runtime.getHeapUsage').then(
      () => true,
      () => false,
    ),
  ]);
  return [...(trace ? (['profile'] as const) : []), ...(heap ? (['heap'] as const) : [])];
}

/** React Native's words for why it would not start, with what to do about it. */
function startFailed(message: string): string {
  if (/already been started/i.test(message)) return 'Something else is recording this app, such as React Native DevTools: it takes one recording at a time. End that first.';
  if (/multiple React Native hosts/i.test(message)) return `React Native does not record an app with several React Native instances in it: ${message}`;
  return message;
}
