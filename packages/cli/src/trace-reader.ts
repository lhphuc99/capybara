import {
  fromCpuProfile,
  joinProfileChunks,
  type PerfProfilePayload,
  type ProfileChunk,
  type RecordedTask,
  type RecordingView,
  type TraceSummary,
  type WorkGroup,
  type WorkTimes,
} from '@capybara-devtools/protocol';

/** The parts of a trace event this reads; `ts` and `dur` are microseconds. */
interface TraceEvent {
  name: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  id?: string;
  args?: {
    name?: string;
    snapshot?: string;
    data?: ProfileChunk & {
      frame?: string;
      processId?: number;
      frames?: Array<{ frame: string; processId?: number }>;
    };
  };
}

/** What the events of the main thread stand for; `other` is a task itself, whatever in it has no name here. */
const GROUP_OF: Record<string, WorkGroup> = {
  RunTask: 'other',
  ParseHTML: 'other',
  EventDispatch: 'script',
  FunctionCall: 'script',
  EvaluateScript: 'script',
  'v8.evaluateModule': 'script',
  'v8.compile': 'script',
  'v8.compileModule': 'script',
  'V8.CompileCode': 'script',
  TimerFire: 'script',
  FireAnimationFrame: 'script',
  FireIdleCallback: 'script',
  RunMicrotasks: 'script',
  UpdateLayoutTree: 'style',
  RecalculateStyles: 'style',
  ParseAuthorStyleSheet: 'style',
  Layout: 'layout',
  PrePaint: 'paint',
  Paint: 'paint',
  PaintImage: 'paint',
  'Decode Image': 'paint',
  UpdateLayerTree: 'paint',
  UpdateLayer: 'paint',
  Layerize: 'paint',
  Commit: 'paint',
  CompositeLayers: 'paint',
  MinorGC: 'gc',
  MajorGC: 'gc',
  'BlinkGC.AtomicPhase': 'gc',
};

const LONG_TASK_US = 50_000;
const MAX_TASKS = 10;
/** Pictures kept: enough to see a page load come in, without the file growing by tens of MB. */
const MAX_SHOTS = 60;
/** Shorter tasks and spans are too small to see at any zoom that shows the whole recording. */
const MIN_DRAWN_US = 50;
const MAX_DRAWN = 50_000;

interface Span {
  name: string;
  from: number;
  to: number;
}

interface Thread {
  pid: number;
  tid: number;
  spans: Span[];
}

/**
 * Chrome's trace, one event to a line: passes each on as it came and keeps what sums it up, so a trace of hundreds of
 * MB is never held whole. Of its metadata only what tells the browser and the clock goes on, as the rest has the path
 * of the browser's profile, and with it the name of this computer's user.
 */
export class TraceReader {
  private rest = '';
  private broken = '';
  private started = false;
  /** The events are over: what follows is metadata. */
  private after: string | undefined;
  private first = true;
  events = 0;
  private readonly mains = new Map<string, Thread>();
  private readonly pids = new Set<number>();
  private readonly profiles = new Map<string, { pid: number; tid: number; chunks: ProfileChunk[] }>();
  private shots: Array<{ ts: number; jpeg: string }> = [];
  private begun: number | undefined;
  private ended = 0;

  /** `frame`: the page's main frame, whose process is the one looked at. */
  constructor(private readonly frame: string) {}

  private get over(): boolean {
    return this.after !== undefined;
  }

  /** Takes the next part; returns what goes into the file. */
  push(text: string): string {
    if (this.over) {
      this.after += text;
      return '';
    }
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop()!;
    let out = '';
    for (const line of lines) out += this.line(line);
    if (this.over) {
      this.after += this.rest;
      this.rest = '';
    }
    return out;
  }

  /** The end of the file. */
  end(): string {
    let out = '';
    if (this.after === undefined && this.rest) out = this.line(this.rest);
    this.rest = '';
    const clean: Record<string, unknown> = {};
    try {
      const { metadata } = JSON.parse(`{"metadata":${/"metadata"\s*:\s*([\s\S]*)$/.exec(this.after ?? '')?.[1] ?? '{}}'}`) as { metadata: Record<string, unknown> };
      for (const key of ['clock-domain', 'product-version', 'os-name', 'source', 'startTime']) if (metadata[key] !== undefined) clean[key] = metadata[key];
    } catch {
      // A trace without metadata opens as well.
    }
    return `${out}${this.started ? '' : '{"traceEvents":[\n'}\n],"metadata":${JSON.stringify(clean)}}\n`;
  }

  private line(raw: string): string {
    if (this.after !== undefined) {
      this.after += `${raw}\n`;
      return '';
    }
    let text = raw.trim();
    let out = '';
    if (!this.started) {
      const open = text.indexOf('[');
      if (open < 0) return '';
      this.started = true;
      out = '{"traceEvents":[\n';
      text = text.slice(open + 1);
    }
    if (text.startsWith(',')) text = text.slice(1);
    const comma = text.endsWith(',');
    if (comma) text = text.slice(0, -1);
    text = this.broken + text;
    this.broken = '';
    if (!text) return out;
    let event = parse(text);
    if (!event) {
      // The last one, which the end of the list and what follows are on the same line as.
      const close = [text.lastIndexOf('],"'), text.lastIndexOf(']')].find((at) => at === 0 || (at > 0 && parse(text.slice(0, at)) !== undefined));
      if (close === undefined) {
        // An event on several lines, as no browser is known to write one: the rest of it is to come.
        this.broken = `${text}${comma ? ',' : ''}\n`;
        return out;
      }
      this.after = `${text.slice(close + 1)}\n`;
      text = text.slice(0, close);
      event = parse(text);
      if (!event) return out;
    }
    this.take(event);
    out += `${this.first ? '' : ',\n'}${text}`;
    this.first = false;
    return out;
  }

  private take(event: TraceEvent): void {
    this.events++;
    if (event.ts > 0) this.ended = Math.max(this.ended, event.ts + (event.dur ?? 0));
    const data = event.args?.data;
    switch (event.name) {
      case 'thread_name':
        if (event.args?.name === 'CrRendererMain') this.mains.set(`${event.pid}:${event.tid}`, { pid: event.pid, tid: event.tid, spans: [] });
        return;
      case 'TracingStartedInBrowser':
        // Other events go back further, to what was under way.
        this.begun = event.ts;
        for (const one of data?.frames ?? []) if (one.frame === this.frame && one.processId !== undefined) this.pids.add(one.processId);
        return;
      case 'FrameCommittedInBrowser':
        if (data?.frame === this.frame && data.processId !== undefined) this.pids.add(data.processId);
        return;
      case 'Profile':
      case 'ProfileChunk': {
        const key = `${event.pid}:${event.id}`;
        const known = this.profiles.get(key) ?? { pid: event.pid, tid: event.tid, chunks: [] };
        // The thread it is of is that of the first event; its parts come from the sampler's own.
        if (event.name === 'Profile') known.tid = event.tid;
        if (data) known.chunks.push(data);
        this.profiles.set(key, known);
        return;
      }
      case 'Screenshot':
        if (typeof event.args?.snapshot === 'string') this.shots.push({ ts: event.ts, jpeg: event.args.snapshot });
        // Every other one goes each time there are twice as many as wanted, so they stay spread over the whole time.
        if (this.shots.length >= MAX_SHOTS * 2) this.shots = this.shots.filter((_, index) => index % 2 === 0);
        return;
    }
    if (event.ph !== 'X' || GROUP_OF[event.name] === undefined || event.dur === undefined) return;
    this.mains.get(`${event.pid}:${event.tid}`)?.spans.push({ name: event.name, from: event.ts, to: event.ts + event.dur });
  }

  /** `zero`: when page time 0 was, in microseconds of the trace's clock. */
  finish(zero: number): TraceReading {
    const of = [...this.mains.values()].filter((main) => this.pids.size === 0 || this.pids.has(main.pid));
    // A page that moved to another process has two: the one that did more is what was recorded.
    const main = of.sort((a, b) => b.spans.length - a.spans.length)[0];
    const chunks = [...this.profiles.values()].find((one) => one.pid === main?.pid && one.tid === main.tid)?.chunks;
    const joined = chunks && joinProfileChunks(chunks);
    const start = this.begun ?? joined?.startTime ?? zero;
    const at = (ts: number) => round((ts - zero) / 1_000);
    const spans = (main?.spans ?? []).filter((span) => span.to > start).sort((a, b) => a.from - b.from || b.to - a.to);
    const work: WorkTimes = {};
    const drawn: NonNullable<RecordingView['work']> = {};
    const tasks: Array<{ span: Span; work: WorkTimes }> = [];
    const counts = { gc: 0, layouts: 0, styles: 0 };
    let gcTime = 0;

    const stack: Array<{ span: Span; group: WorkGroup; inner: number; task?: WorkTimes }> = [];
    const leave = () => {
      const { span, group, inner, task } = stack.pop()!;
      const own = Math.max(0, span.to - span.from - inner) / 1_000;
      for (const into of [work, task]) if (into && own > 0) into[group] = (into[group] ?? 0) + own;
      const around = stack.at(-1);
      if (around) around.inner += span.to - span.from;
    };
    for (const span of spans) {
      while (stack.length > 0 && stack.at(-1)!.span.to <= span.from) leave();
      const group = GROUP_OF[span.name]!;
      const nested = stack.some((one) => one.group === group);
      if (span.name === 'RunTask' && stack.length === 0) tasks.push({ span, work: {} });
      stack.push({ span, group, inner: 0, task: stack[0]?.task ?? (span.name === 'RunTask' ? tasks.at(-1)!.work : undefined) });
      if (span.name === 'UpdateLayoutTree' || span.name === 'RecalculateStyles') counts.styles++;
      if (span.name === 'Layout') counts.layouts++;
      if (group === 'gc' && !nested) {
        counts.gc++;
        gcTime += (span.to - span.from) / 1_000;
      }
      if (group !== 'script' && group !== 'other' && !nested && span.to - span.from >= MIN_DRAWN_US) {
        const list = (drawn[group] ??= []);
        if (list.length < MAX_DRAWN) list.push([round((span.from - start) / 1_000), round((span.to - span.from) / 1_000)]);
      }
    }
    while (stack.length > 0) leave();

    const long = tasks.filter(({ span }) => span.to - span.from >= LONG_TASK_US);
    const shots = this.shots.length > MAX_SHOTS ? this.shots.filter((_, index) => index % 2 === 0) : this.shots;
    return {
      start: at(start),
      duration: round((Math.max(this.ended, start) - start) / 1_000),
      summary: {
        work: rounded(work),
        tasks: [...long]
          .sort((a, b) => b.span.to - b.span.from - (a.span.to - a.span.from))
          .slice(0, MAX_TASKS)
          .sort((a, b) => a.span.from - b.span.from)
          .map(({ span, work: own }): RecordedTask => ({ start: at(span.from), duration: round((span.to - span.from) / 1_000), work: rounded(own) })),
        longTasks: long.length,
        gc: { count: counts.gc, duration: round(gcTime) },
        layouts: counts.layouts,
        styles: counts.styles,
        ...(shots.length > 0 && { shots: shots.map((shot) => at(shot.ts)) }),
      },
      shots: shots.map((shot) => shot.jpeg),
      tasks: tasks.filter(({ span }) => span.to - span.from >= MIN_DRAWN_US).slice(0, MAX_DRAWN).map(({ span }) => [round((span.from - start) / 1_000), round((span.to - span.from) / 1_000)]),
      work: drawn,
      ...(joined && { profile: fromCpuProfile(joined, zero) }),
    };
  }
}

export interface TraceReading {
  /** Page time. */
  start: number;
  duration: number;
  summary: Omit<TraceSummary, 'script' | 'samples' | 'interval' | 'functions'>;
  /** Base64 of each picture `summary.shots` has the time of. */
  shots: string[];
  tasks: NonNullable<RecordingView['tasks']>;
  work: NonNullable<RecordingView['work']>;
  profile?: PerfProfilePayload;
}

function parse(text: string): TraceEvent | undefined {
  try {
    const event = JSON.parse(text) as TraceEvent;
    return event && typeof event === 'object' && typeof event.name === 'string' ? event : undefined;
  } catch {
    return undefined;
  }
}

const round = (ms: number) => Math.round(ms * 100) / 100;
const rounded = (times: WorkTimes): WorkTimes => Object.fromEntries(Object.entries(times).map(([group, ms]) => [group, round(ms)]));
