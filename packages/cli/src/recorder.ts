import type { PerfRecordingPayload, RecordingKind, RecordingView } from '@capybara-devtools/protocol';
import { debug } from './debug.js';
import type { Locate } from './recorded-functions.js';
import type { RecordingStore, RecordingWriter } from './recordings.js';

/** What recordings of any app's need of the server. */
export interface RecordingHost {
  store: RecordingStore;
  /** Tells a session of one, whether or not its app is still there. */
  tell(sessionId: string, recording: PerfRecordingPayload): void;
  locate(sessionId: string, positions: Parameters<Locate>[0]): ReturnType<Locate>;
}

/** An app reached through the DevTools protocol. */
export interface CdpRecordingHost extends RecordingHost {
  /** Calls on the page's own session: a trace started on the browser's has no frames in it (spike 07). */
  call<T>(method: string, params?: object, timeout?: number): Promise<T>;
}

const HEAP_TIMEOUT_MS = 180_000;
const PROGRESS_MS = 500;
/** Enough of a snapshot to have its counts, which come first. */
const HEAD_CHARS = 4_096;
const MAX_HEAP_BYTES = 2 * 1024 * 1024 * 1024;

export interface Run {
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

export interface Saved {
  view?: RecordingView;
  done: Partial<PerfRecordingPayload>;
}

/** One recording at a time of one app, from its start to its file: what each kind does is its subclasses'. */
export abstract class Recorder<H extends RecordingHost> {
  protected run: Run | undefined;
  protected starting = false;
  private ended = false;
  /** Who waits for an event of the page's session, by method. */
  protected readonly listeners = new Map<string, (params: unknown) => void>();

  constructor(
    protected readonly host: H,
    /** What to say of a recording whose app went away before it was saved. */
    private readonly gone: string,
  ) {}

  /** When page time 0 was, in microseconds of the clock its recordings go by. */
  protected abstract pageZero(): Promise<number>;
  /** What slows the page down now, '' for nothing. */
  protected conditions(): string {
    return '';
  }
  /** For a recording from a page load's start. */
  protected reload(): Promise<unknown> {
    return Promise.reject(new Error('This cannot be reloaded as it is recorded'));
  }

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

  async stop(id: string): Promise<void> {
    const { run } = this;
    if (!run || run.recording.id !== id) throw new Error('This recording has ended already');
    await this.finish(run);
  }

  /** The tab, or Capybara's connection to it, is gone. */
  end(): void {
    this.ended = true;
    const { run } = this;
    if (run) void this.fail(run, new Error(this.gone));
  }

  protected async begin(sessionId: string, kind: RecordingKind, seconds: number, reload: boolean, start: (run: Run) => Promise<Run['save']>): Promise<{ id: string }> {
    const writer = await this.host.store.create(kind);
    const conditions = this.conditions();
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
      if (reload) await this.reload();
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

  protected tell(run: Run, change: Partial<PerfRecordingPayload> = {}): void {
    run.recording = { ...run.recording, ...change };
    if (run.session) this.host.tell(run.session, run.recording);
  }

  protected finish(run: Run): Promise<void> {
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
    this.tell(run, { state: 'failed', progress: undefined, error: this.ended ? this.gone : error instanceof Error ? error.message : String(error) });
    await run.writer.abort();
  }

  private release(run: Run): void {
    if (this.run === run) this.run = undefined;
  }

  // ---------------------------------------------------------------------------
  // Heap snapshot
  // ---------------------------------------------------------------------------

  /** Writes the heap through the DevTools protocol, which the app stands still for. */
  protected async takeHeap(host: CdpRecordingHost, run: Run, used: number, what = 'page'): Promise<Saved> {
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
      await host.call('HeapProfiler.takeHeapSnapshot', { reportProgress: true, captureNumericValue: false }, HEAP_TIMEOUT_MS);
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
        notes: [`It holds every string of the ${what}, as tokens and what people typed: share the file with care.`],
      },
    };
  }
}

export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(timer));
}
