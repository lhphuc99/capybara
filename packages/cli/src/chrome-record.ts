import { createGunzip } from 'node:zlib';
import {
  fromCpuProfile,
  HEAP_CONFIRM_BYTES,
  RECORDING_DEFAULT_SECONDS,
  RECORDING_MAX_SECONDS,
  type CpuProfile,
  type PerfAction,
} from '@capybara-devtools/protocol';
import { startCoverage } from './chrome-coverage.js';
import { sumCoverage } from './coverage-bytes.js';
import { debug } from './debug.js';
import { recordedFunctions, } from './recorded-functions.js';
import { Recorder, within, type CdpRecordingHost, type Run } from './recorder.js';
import { TraceReader } from './trace-reader.js';

export interface PageRecorderHost extends CdpRecordingHost {
  /** The page's main frame. */
  frame: string;
  /** E.g. `Chrome 158`. */
  browserName(): string;
  /** What slows the page down now, '' for nothing. */
  conditions(): string;
  /** The Performance domain is on for the monitor, and stays so. */
  monitoring(): boolean;
  /** The page's dev server, when it runs on this computer. */
  origin(): string | undefined;
  /** The DOM domain is on for Chrome's overlays, and stays so. */
  keepsDom(): boolean;
}

type RecordAction = Extract<PerfAction, { kind: 'record' }>;

/** What DevTools records, without what it leaves out of sight and what costs most: on a page that changes all the time, style invalidations are 60% of a trace. */
const CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-v8.cpu_profiler',
  'v8.execute',
  'blink.user_timing',
  'loading',
  'latencyInfo',
  'toplevel',
];
const SCREENSHOTS = 'disabled-by-default-devtools.screenshot';
const TRACE_BUFFER_KB = 300_000;
/** Past this the trace is cut off, and says so. */
const MAX_TRACE_BYTES = 500 * 1024 * 1024;
const READ_BYTES = 1 << 20;
const SAVE_TIMEOUT_MS = 60_000;
/** Microseconds between samples; longer ones are sampled less often, as each sample takes its share of the answer. */
const SAMPLE_US = 100;
const LONG_SAMPLE_US = 250;
const LONG_SECONDS = 20;

/**
 * Records a page through Chrome's DevTools protocol, one recording at a time, into a file of the store. What it is of
 * is told in its page load's session as `perf.recording`: as it starts, while it is written, and summed up at the end.
 */
export class PageRecorder extends Recorder<PageRecorderHost> {
  constructor(host: PageRecorderHost) {
    super(host, 'The page or its browser closed before the recording was saved');
  }

  async record(sessionId: string, action: RecordAction): Promise<{ id: string } | { heap: number }> {
    if (this.run || this.starting) throw new Error('Capybara is recording this page already. Stop that first.');
    const seconds = Math.min(Math.max(Number(action.seconds) || RECORDING_DEFAULT_SECONDS, 1), RECORDING_MAX_SECONDS);
    this.starting = true;
    try {
      switch (action.what) {
        case 'trace':
          return await this.begin(sessionId, 'trace', seconds, action.reload === true, (run) => this.startTrace(run, action.shots === true));
        case 'cpu':
          return await this.begin(sessionId, 'cpu', seconds, action.reload === true, () => this.startProfile(seconds));
        case 'coverage':
          return await this.begin(sessionId, 'coverage', seconds, action.reload === true, () => this.startCoverage(action.reload === true));
        case 'heap': {
          const { usedSize } = await this.host.call<{ usedSize: number }>('Runtime.getHeapUsage');
          if (usedSize > HEAP_CONFIRM_BYTES && action.confirm !== true) return { heap: usedSize };
          const begun = await this.begin(sessionId, 'heap', 0, false, async () => (run) => this.takeHeap(this.host, run, usedSize));
          void this.finish(this.run!);
          return begun;
        }
        default:
          throw new Error('Unknown recording');
      }
    } finally {
      this.starting = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Trace
  // ---------------------------------------------------------------------------

  private async startTrace(run: Run, shots: boolean): Promise<Run['save']> {
    const complete = new Promise<{ stream?: string; streamCompression?: string; dataLossOccurred?: boolean }>((resolve) =>
      this.listeners.set('Tracing.tracingComplete', (params) => {
        this.listeners.delete('Tracing.tracingComplete');
        this.listeners.delete('Tracing.bufferUsage');
        resolve(params as { stream?: string });
        // Chrome ends it on its own when another client does.
        void this.finish(run);
      }),
    );
    this.listeners.set('Tracing.bufferUsage', (params) => {
      if (((params as { percentFull?: number }).percentFull ?? 0) < 0.95) return;
      run.recording.truncated = true;
      void this.finish(run);
    });
    await this.host
      .call(
        'Tracing.start',
        {
          transferMode: 'ReturnAsStream',
          streamFormat: 'json',
          streamCompression: 'gzip',
          bufferUsageReportingInterval: 1_000,
          traceConfig: {
            recordMode: 'recordUntilFull',
            traceBufferSizeInKb: TRACE_BUFFER_KB,
            includedCategories: shots ? [...CATEGORIES, SCREENSHOTS] : CATEGORIES,
            excludedCategories: ['*'],
          },
        },
        10_000,
      )
      .catch((error: unknown) => {
        this.listeners.clear();
        if (/already been started/i.test(String(error))) throw new Error(`Something else is recording a trace in ${this.host.browserName()}, which takes one at a time. End that first.`);
        throw error;
      });
    return async () => {
      // Refused when Chrome ended it by itself.
      await this.host.call('Tracing.end').catch((error: unknown) => debug('Could not end a trace', error));
      const { stream, streamCompression, dataLossOccurred } = await within(complete, SAVE_TIMEOUT_MS, 'The browser did not hand the trace over in time');
      if (!stream) throw new Error('The browser gave no trace');
      const reader = new TraceReader(this.host.frame);
      const truncated = await this.readStream(stream, streamCompression === 'gzip', (text) => {
        const out = reader.push(text);
        return out ? run.writer.write(out) : undefined;
      });
      await run.writer.write(reader.end());
      const reading = reader.finish(run.zero ?? (await this.pageZero()));
      for (const shot of reading.shots) await run.writer.shot(Buffer.from(shot, 'base64'));
      const functions = reading.profile && (await recordedFunctions(reading.profile, (positions) => this.host.locate(run.session!, positions), reading.summary.tasks));
      const notes = [
        ...(dataLossOccurred ? ['The browser lost part of the trace: a shorter one, or one without other tabs busy, has it all.'] : []),
        ...(shots && reading.shots.length === 0 ? ['The browser took no pictures of the page, as when nothing on it changed or it was not in view.'] : []),
      ];
      return {
        view: { tasks: reading.tasks, work: reading.work, ...(reading.profile && { profile: reading.profile }) },
        done: {
          start: reading.start,
          duration: reading.duration,
          ...((truncated || run.recording.truncated) && { truncated: true as const }),
          ...(notes.length > 0 && { notes }),
          trace: {
            ...reading.summary,
            ...(functions?.summary ?? { script: reading.summary.work.script ?? 0, samples: 0, interval: 0, functions: [] }),
            tasks: functions?.tasks ?? reading.summary.tasks,
          },
        },
      };
    };
  }

  /** Reads what the browser kept for a handle; true when it was cut off at the limit. */
  private async readStream(handle: string, gzipped: boolean, take: (text: string) => Promise<void> | undefined): Promise<boolean> {
    const decoder = new TextDecoder();
    const unzip = gzipped ? createGunzip() : undefined;
    let size = 0;
    let truncated = false;
    const pass = async (bytes: Uint8Array) => {
      size += bytes.byteLength;
      if (size > MAX_TRACE_BYTES) truncated = true;
      else await take(decoder.decode(bytes, { stream: true }));
    };
    const unzipped = unzip && (async () => { for await (const bytes of unzip) await pass(bytes as Buffer); })();
    try {
      for (;;) {
        const { data, base64Encoded, eof } = await this.host.call<{ data: string; base64Encoded?: boolean; eof: boolean }>('IO.read', { handle, size: READ_BYTES }, SAVE_TIMEOUT_MS);
        const bytes = Buffer.from(data, base64Encoded ? 'base64' : 'utf8');
        if (!unzip) await pass(bytes);
        else if (!unzip.write(bytes)) await new Promise<void>((resolve) => unzip.once('drain', resolve));
        if (eof || truncated) break;
      }
      unzip?.end();
      await unzipped;
    } finally {
      unzip?.destroy();
      unzipped?.catch(() => {});
      void this.host.call('IO.close', { handle }).catch(() => {});
    }
    return truncated;
  }

  // ---------------------------------------------------------------------------
  // CPU profile
  // ---------------------------------------------------------------------------

  private async startProfile(seconds: number): Promise<Run['save']> {
    await this.host.call('Profiler.enable');
    await this.host.call('Profiler.setSamplingInterval', { interval: seconds > LONG_SECONDS ? LONG_SAMPLE_US : SAMPLE_US });
    await this.host.call('Profiler.start');
    return async (run) => {
      const { profile } = await this.host.call<{ profile: CpuProfile }>('Profiler.stop', {}, SAVE_TIMEOUT_MS);
      void this.host.call('Profiler.disable').catch(() => {});
      await run.writer.write(JSON.stringify(profile));
      const read = fromCpuProfile(profile, run.zero ?? (await this.pageZero()));
      const { summary } = await recordedFunctions(read, (positions) => this.host.locate(run.session!, positions));
      return { view: { profile: read }, done: { start: read.start, duration: Math.round(read.end - read.start), cpu: summary } };
    };
  }

  // ---------------------------------------------------------------------------
  // Coverage
  // ---------------------------------------------------------------------------

  private async startCoverage(reloads: boolean): Promise<Run['save']> {
    const read = await startCoverage({
      call: (method, params, timeout) => this.host.call(method, params, timeout),
      listen: (method, listener) => this.listeners.set(method, listener),
      origin: () => this.host.origin(),
      keepsDom: () => this.host.keepsDom(),
    });
    return async (run) => {
      const { summary, files } = sumCoverage(await read());
      this.listeners.clear();
      await run.writer.write(JSON.stringify({ url: this.host.origin(), files }, null, 2));
      const notes = reloads ? [] : ['What ran before the recording began counts as unused: reload the page with it to have all of it.'];
      return { view: { coverage: files }, done: { coverage: summary, ...(notes.length > 0 && { notes }) } };
    };
  }

  protected override conditions(): string {
    return this.host.conditions();
  }

  protected override reload(): Promise<unknown> {
    return this.host.call('Page.reload', {});
  }

  /** When page time 0 was, in microseconds of the clock traces and profiles go by. */
  protected async pageZero(): Promise<number> {
    await this.host.call('Performance.enable', { timeDomain: 'timeTicks' }).catch(() => {});
    const { metrics } = await this.host.call<{ metrics: Array<{ name: string; value: number }> }>('Performance.getMetrics');
    if (!this.host.monitoring()) void this.host.call('Performance.disable').catch(() => {});
    return (metrics.find((metric) => metric.name === 'NavigationStart')?.value ?? 0) * 1_000_000;
  }
}
