import { createGunzip } from 'node:zlib';
import {
  fromCpuProfile,
  HEAP_CONFIRM_BYTES,
  RECORDING_DEFAULT_SECONDS,
  RECORDING_MAX_SECONDS,
  type CpuProfile,
  type PerfAction,
  type PerfRecordingPayload,
  type RecordingKind,
  type RecordingView,
} from '@capybara-devtools/protocol';
import { startCoverage } from './chrome-coverage.js';
import { sumCoverage } from './coverage-bytes.js';
import { debug } from './debug.js';
import { recordedFunctions, type Locate } from './recorded-functions.js';
import type { RecordingStore, RecordingWriter } from './recordings.js';
import { TraceReader } from './trace-reader.js';

/** What recordings of any app's need of the server. */
export interface RecordingHost {
  store: RecordingStore;
  /** Tells a session of one, whether or not its app is still there. */
  tell(sessionId: string, recording: PerfRecordingPayload): void;
  locate(sessionId: string, positions: Parameters<Locate>[0]): ReturnType<Locate>;
}

export interface PageRecorderHost extends RecordingHost {
  /** Calls on the page's own session: a trace started on the browser's has no frames in it (spike 07). */
  call<T>(method: string, params?: object, timeout?: number): Promise<T>;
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
const HEAP_TIMEOUT_MS = 180_000;
/** Microseconds between samples; longer ones are sampled less often, as each sample takes its share of the answer. */
const SAMPLE_US = 100;
const LONG_SAMPLE_US = 250;
const LONG_SECONDS = 20;
const PROGRESS_MS = 500;
/** Enough of a snapshot to have its counts, which come first. */
const HEAD_CHARS = 4_096;
const MAX_HEAP_BYTES = 2 * 1024 * 1024 * 1024;

interface Run {
  recording: PerfRecordingPayload;
  /** The session it is of: none yet while the page reloads. */
  session?: string;
  /** Where it was asked for, which has it if no page load takes it. */
  from: string;
  writer: RecordingWriter;
  timer?: ReturnType<typeof setTimeout>;
  finishing?: Promise<void>;
  /** Page time 0 in microseconds of the browser's clock; read at the end after a reload. */
  zero?: number;
  save(run: Run): Promise<Saved>;
}

interface Saved {
  view?: RecordingView;
  done: Partial<PerfRecordingPayload>;
}

/**
 * Records a page through Chrome's DevTools protocol, one recording at a time, into a file of the store. What it is of
 * is told in its page load's session as `perf.recording`: as it starts, while it is written, and summed up at the end.
 */
export class PageRecorder {
  private run: Run | undefined;
  private starting = false;
  private ended = false;
  /** Who waits for an event of the page's session, by method. */
  private readonly listeners = new Map<string, (params: unknown) => void>();

  constructor(private readonly host: PageRecorderHost) {}

  /** Takes an event that is a recording's. */
  onEvent(method: string, params: unknown): boolean {
    const listener = this.listeners.get(method);
    listener?.(params);
    return listener !== undefined;
  }

  /** A page load of the tab opened its session: a recording that reloaded the page is of it. */
  adopt(sessionId: string): void {
    const { run } = this;
    if (!run || run.session) return;
    run.session = sessionId;
    this.tell(run);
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
          const begun = await this.begin(sessionId, 'heap', 0, false, async () => (run) => this.takeHeap(run, usedSize));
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

  async stop(id: string): Promise<void> {
    const { run } = this;
    if (!run || run.recording.id !== id) throw new Error('This recording has ended already');
    await this.finish(run);
  }

  /** The tab, or Capybara's connection to it, is gone. */
  end(): void {
    this.ended = true;
    const { run } = this;
    if (run) void this.fail(run, new Error('The page or its browser closed before the recording was saved'));
  }

  private async begin(sessionId: string, kind: RecordingKind, seconds: number, reload: boolean, start: (run: Run) => Promise<Run['save']>): Promise<{ id: string }> {
    const writer = await this.host.store.create(kind);
    const conditions = this.host.conditions();
    const run: Run = {
      recording: {
        id: writer.id,
        kind,
        state: 'recording',
        startedAt: Date.now(),
        duration: seconds * 1_000,
        ...(reload && { reload: true as const }),
        ...(conditions && { conditions }),
      },
      from: sessionId,
      ...(!reload && { session: sessionId }),
      writer,
      save: () => Promise.reject(new Error('Not started')),
    };
    try {
      if (!reload) run.zero = await this.pageZero();
      run.save = await start(run);
      run.recording.startedAt = Date.now();
      this.run = run;
      if (reload) await this.host.call('Page.reload', {});
    } catch (error) {
      if (this.run === run) this.run = undefined;
      await writer.abort();
      throw error;
    }
    if (seconds > 0) {
      run.timer = setTimeout(() => void this.finish(run), seconds * 1_000);
      run.timer.unref?.();
    }
    this.tell(run);
    return { id: run.recording.id };
  }

  private tell(run: Run, change: Partial<PerfRecordingPayload> = {}): void {
    run.recording = { ...run.recording, ...change };
    if (run.session) this.host.tell(run.session, run.recording);
  }

  private finish(run: Run): Promise<void> {
    return (run.finishing ??= (async () => {
      clearTimeout(run.timer);
      try {
        // A page load that never opened a session, as one Capybara does not read.
        run.session ??= run.from;
        this.tell(run, { state: 'saving', duration: Date.now() - run.recording.startedAt });
        const { view, done } = await run.save(run);
        const { size, name } = await run.writer.finish(run.session, view);
        this.release(run);
        this.tell(run, { state: 'done', size, file: name, progress: undefined, ...done });
      } catch (error) {
        await this.fail(run, error);
      }
    })());
  }

  private async fail(run: Run, error: unknown): Promise<void> {
    clearTimeout(run.timer);
    this.release(run);
    if (run.recording.state === 'failed' || run.recording.state === 'done') return;
    debug(`Recording a ${run.recording.kind} failed`, error);
    run.session ??= run.from;
    this.tell(run, { state: 'failed', progress: undefined, error: this.ended ? 'The page or its browser closed before the recording was saved' : error instanceof Error ? error.message : String(error) });
    await run.writer.abort();
  }

  private release(run: Run): void {
    if (this.run === run) this.run = undefined;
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

  // ---------------------------------------------------------------------------
  // Heap snapshot
  // ---------------------------------------------------------------------------

  private async takeHeap(run: Run, used: number): Promise<Saved> {
    let writing = Promise.resolve();
    let size = 0;
    let head = '';
    let told = 0;
    this.listeners.set('HeapProfiler.addHeapSnapshotChunk', (params) => {
      const { chunk } = params as { chunk: string };
      if (head.length < HEAD_CHARS) head += chunk.slice(0, HEAD_CHARS);
      size += chunk.length;
      if (size <= MAX_HEAP_BYTES) writing = writing.then(() => run.writer.write(chunk));
      // Kept by `writing`, which is awaited below.
      writing.catch(() => {});
    });
    this.listeners.set('HeapProfiler.reportHeapSnapshotProgress', (params) => {
      const { done, total } = params as { done: number; total: number };
      if (Date.now() - told < PROGRESS_MS || !(total > 0)) return;
      told = Date.now();
      this.tell(run, { progress: Math.min(1, Math.round((done / total) * 100) / 100) });
    });
    try {
      // Never enabled nor disabled: disabling has V8 number the objects anew, and the next snapshot would compare with
      // this one as if every object were new.
      await this.host.call('HeapProfiler.takeHeapSnapshot', { reportProgress: true, captureNumericValue: false }, HEAP_TIMEOUT_MS);
      await writing;
    } finally {
      this.listeners.clear();
    }
    if (size > MAX_HEAP_BYTES) throw new Error(`The heap is too large to keep a snapshot of: over ${Math.round(MAX_HEAP_BYTES / 1024 / 1024 / 1024)} GB`);
    const counted = (name: string) => Number(new RegExp(`"${name}":(\\d+)`).exec(head)?.[1] ?? 0);
    return {
      done: {
        duration: Date.now() - run.recording.startedAt,
        heap: { used, nodes: counted('node_count'), edges: counted('edge_count') },
        notes: ['It holds every string of the page, as tokens and what people typed: share the file with care.'],
      },
    };
  }

  /** When page time 0 was, in microseconds of the clock traces and profiles go by. */
  private async pageZero(): Promise<number> {
    await this.host.call('Performance.enable', { timeDomain: 'timeTicks' }).catch(() => {});
    const { metrics } = await this.host.call<{ metrics: Array<{ name: string; value: number }> }>('Performance.getMetrics');
    if (!this.host.monitoring()) void this.host.call('Performance.disable').catch(() => {});
    return (metrics.find((metric) => metric.name === 'NavigationStart')?.value ?? 0) * 1_000_000;
  }
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(timer));
}
