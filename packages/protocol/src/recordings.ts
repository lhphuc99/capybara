import type { PerfProfilePayload, SourcePosition } from './index.js';
import type { LighthouseSummary } from './lighthouse.js';

// What Capybara records of a page when asked: a trace, a CPU profile, a heap snapshot, which code ran. The recording is
// a file on the computer Capybara runs on, too large for the events of a session, which only tell of it and sum it up.

export type RecordingKind = 'trace' | 'cpu' | 'heap' | 'coverage' | 'lighthouse';

export const RECORDING_NAMES: Record<RecordingKind, string> = { trace: 'Trace', cpu: 'CPU profile', heap: 'Heap snapshot', coverage: 'Coverage', lighthouse: 'Lighthouse' };

/** Seconds a recording may go on. */
export const RECORDING_MAX_SECONDS = 60;
export const RECORDING_DEFAULT_SECONDS = 10;
/** A heap this large is asked about first: the page stands still while it is written, and the file is about three times its size. */
export const HEAP_CONFIRM_BYTES = 300 * 1024 * 1024;
/** Under this path the server gives a recording to viewers on its own computer: `<id>` downloads the file, `<id>/view` is its `RecordingView`, `<id>/report` the page Lighthouse made. */
export const RECORDINGS_PATH = '/recordings/';

/** What the main thread did: running JavaScript, working out styles, layout, painting, collecting garbage. */
export type WorkGroup = 'script' | 'style' | 'layout' | 'paint' | 'gc' | 'other';
export const WORK_GROUPS: WorkGroup[] = ['script', 'style', 'layout', 'paint', 'gc', 'other'];
export type WorkTimes = Partial<Record<WorkGroup, number>>;

export interface RecordedFunction {
  name: string;
  kind: 'app' | 'package' | 'browser';
  package?: string;
  /** Where it is defined in the script as served, 1-based. */
  url?: string;
  line?: number;
  column?: number;
  /** Where that is in the source files, as the server mapped it when it was recorded. */
  at?: SourcePosition;
  /** Ms with it on top of the stack, and anywhere on it. */
  self: number;
  total: number;
}

/** A task of the main thread that ran for 50 ms or more. Times are on the page's clock. */
export interface RecordedTask {
  start: number;
  duration: number;
  work: WorkTimes;
  /** The function with the most time of its own in it. */
  top?: RecordedFunction;
}

export interface CpuSummary {
  /** Ms with JavaScript running. */
  script: number;
  samples: number;
  /** Ms between samples. */
  interval: number;
  /** The functions with the most time of their own. */
  functions: RecordedFunction[];
}

export interface TraceSummary extends CpuSummary {
  work: WorkTimes;
  /** The longest ones, in the order they ran. */
  tasks: RecordedTask[];
  /** How many there were. */
  longTasks: number;
  gc: { count: number; duration: number };
  layouts: number;
  styles: number;
  /** When each picture of the page was taken, on the page's clock; `<id>/shots/<index>` is the picture. */
  shots?: number[];
}

export interface HeapSummary {
  /** Bytes of JavaScript objects as the snapshot was taken. */
  used: number;
  nodes: number;
  edges: number;
}

/** Objects of one class in a heap snapshot, by the name of their constructor; `(closure)`, `(string)` and the like for what has none. */
export interface HeapClass {
  name: string;
  count: number;
  /** Bytes of the objects themselves, without what they hold. */
  self: number;
  /** The engine's or the browser's own, which the page's code never sees. */
  engine?: true;
  /** DOM nodes that are in no page any more, which something still holds. */
  detached?: number;
}

export interface HeapOverview {
  classes: HeapClass[];
  /** How many classes there are. */
  count: number;
  detached: number;
  size: number;
}

/** What a class has more of in the second of two snapshots of a page. */
export interface HeapGrowthRow extends HeapClass {
  before: { count: number; self: number };
  /** Objects that were not there when the first was taken, and the bytes of them. */
  added: number;
  addedSelf: number;
}

export interface HeapGrowth {
  rows: HeapGrowthRow[];
  count: number;
  size: number;
  sizeBefore: number;
}

/** Why an object is still there: what holds what holds it, from the page's `window` down. */
export interface HeapPath {
  self: number;
  /** How many more objects of the class are held the same way. */
  same?: number;
  /** The first is what nothing holds. `via` is the property, variable or index that leads to it. */
  steps: Array<{ name: string; via?: string }>;
}

/** Asked of a session with a `heap` action; which one answers depends on what is given. */
export type HeapAnswer = { overview: HeapOverview } | { growth: HeapGrowth } | { paths: HeapPath[] };

export interface CoverageFile {
  /** A source file, or the script or style sheet itself where it has no map. */
  file: string;
  kind: 'js' | 'css';
  package?: string;
  total: number;
  /** Bytes that ran, or whose rules matched something. */
  used: number;
}

export interface CoverageSummary {
  js: { total: number; used: number };
  css: { total: number; used: number };
  /** The files with the most bytes unused. */
  files: CoverageFile[];
  /** How many there were. */
  count: number;
}

export interface PerfRecordingPayload {
  id: string;
  kind: RecordingKind;
  /** `removed` takes it off the list. */
  state: 'recording' | 'saving' | 'done' | 'failed' | 'removed';
  /** Epoch ms. */
  startedAt: number;
  /** Page time it began at. */
  start?: number;
  /** Ms it may go on for while it records, and went on for after. */
  duration?: number;
  /** 0 to 1, while the page's heap is written, or Lighthouse is installed. */
  progress?: number;
  /** Bytes of the file as it downloads. */
  size?: number;
  file?: string;
  /** What slowed the page down meanwhile, as `4× CPU · Slow 4G`. */
  conditions?: string;
  /** The page was reloaded as it began. */
  reload?: true;
  /** It stopped early, as the browser's or Capybara's limit was reached. */
  truncated?: true;
  /** The file is gone, to keep all of them under Capybara's limit. */
  gone?: true;
  notes?: string[];
  error?: string;
  trace?: TraceSummary;
  cpu?: CpuSummary;
  heap?: HeapSummary;
  coverage?: CoverageSummary;
  lighthouse?: LighthouseSummary;
}

/** What the browser itself did on the main thread, `[start, duration]` in ms from the recording's start. */
export type WorkSpans = Partial<Record<Exclude<WorkGroup, 'script' | 'other'>, Array<[number, number]>>>;

/** A trace or CPU profile as the UI draws it. */
export interface RecordingView {
  profile?: PerfProfilePayload;
  /** Main-thread tasks, `[start, duration]` in ms from the recording's start. */
  tasks?: Array<[number, number]>;
  work?: WorkSpans;
  /** All of them. */
  coverage?: CoverageFile[];
}
