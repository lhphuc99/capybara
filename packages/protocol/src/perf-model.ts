import type {
  EventOf,
  PerfCommit,
  PerfEnvPayload,
  PerfFramePayload,
  PerfInteractionPayload,
  PerfMetricName,
  PerfMetricPayload,
  PerfNavigationPayload,
  PerfNavigationType,
  PerfRating,
  PerfResource,
  PerfSamplesPayload,
  PerfScript,
  PerfShiftPayload,
  PerfSource,
  PerfTimingPayload,
  SourcePosition,
} from './index.js';

// What a session's `perf.*` events add up to, as the UI shows it and `capybara mcp` reports it.

export type PerfEvent =
  | EventOf<'perf.env'>
  | EventOf<'perf.navigation'>
  | EventOf<'perf.metric'>
  | EventOf<'perf.interaction'>
  | EventOf<'perf.shift'>
  | EventOf<'perf.frame'>
  | EventOf<'perf.resources'>
  | EventOf<'perf.timing'>
  | EventOf<'perf.render'>
  | EventOf<'perf.samples'>;

interface Recorded {
  seq: number;
  ts: number;
}

export type PerfEnvEntry = PerfEnvPayload & Recorded;
export type PerfMetricEntry = PerfMetricPayload & Recorded;
export type PerfInteractionEntry = PerfInteractionPayload & Recorded;
export type PerfShiftEntry = PerfShiftPayload & Recorded;
export type PerfFrameEntry = PerfFramePayload & Recorded;
export type PerfTimingEntry = PerfTimingPayload & Recorded;
export type PerfResourceEntry = PerfResource & { seq: number };
export type PerfCommitEntry = PerfCommit & { seq: number };
export interface PerfSampleEntry {
  source: PerfSamplesPayload['source'];
  /** Epoch ms. */
  t: number;
  values: Record<string, number>;
}

export interface PerfNavigationView {
  id: number;
  /** `unknown` until its `perf.navigation` arrives, when only metrics did. */
  type: PerfNavigationType | 'unknown';
  url: string;
  /** Page time; missing until its `perf.navigation` arrives. */
  start?: number;
  timing?: PerfNavigationPayload['timing'];
  /** The latest value of each metric. */
  metrics: { [N in PerfMetricName]?: Extract<PerfMetricEntry, { name: N }> };
  seq: number;
}

export type PerfListKind = 'interactions' | 'shifts' | 'frames' | 'resources' | 'timings' | 'commits';

export interface PerfSlice {
  env: Partial<Record<PerfSource, PerfEnvEntry>>;
  /** By start, oldest first. */
  navigations: PerfNavigationView[];
  interactions: PerfInteractionEntry[];
  shifts: PerfShiftEntry[];
  frames: PerfFrameEntry[];
  resources: PerfResourceEntry[];
  timings: PerfTimingEntry[];
  commits: PerfCommitEntry[];
  samples: PerfSampleEntry[];
  /** Entries the app dropped to its rate limits, by list. */
  skipped: Partial<Record<PerfListKind, number>>;
}

/** Entries kept per list, oldest dropped first. */
export interface PerfLimits {
  navigations?: number;
  interactions?: number;
  shifts?: number;
  frames?: number;
  resources?: number;
  timings?: number;
  commits?: number;
  samples?: number;
}

export const PERF_LIMITS: Required<PerfLimits> = {
  navigations: 50,
  interactions: 1_000,
  shifts: 500,
  frames: 1_000,
  resources: 5_000,
  timings: 2_000,
  commits: 1_000,
  samples: 600,
};

/** Google's thresholds: up to the first is good, up to the second needs improvement, above is poor. */
export const METRIC_THRESHOLDS: Record<PerfMetricName, readonly [number, number]> = {
  LCP: [2_500, 4_000],
  INP: [200, 500],
  CLS: [0.1, 0.25],
  FCP: [1_800, 3_000],
  TTFB: [800, 1_800],
};

export function rateMetric(name: PerfMetricName, value: number): PerfRating {
  const [good, poor] = METRIC_THRESHOLDS[name];
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor';
}

export function emptyPerfSlice(): PerfSlice {
  return {
    env: {},
    navigations: [],
    interactions: [],
    shifts: [],
    frames: [],
    resources: [],
    timings: [],
    commits: [],
    samples: [],
    skipped: {},
  };
}

/** Empties the lists; what each source can measure and the Web Vitals of each navigation stay, as on the server. */
export function clearPerfRecords(slice: PerfSlice): PerfSlice {
  return { ...emptyPerfSlice(), env: slice.env, navigations: slice.navigations };
}

/**
 * Applies one `perf.*` event and returns the new slice; `slice` itself is left as it was. Calls that share `owned`
 * copy each list once, then change their copies in place, so a batch stays linear. Payloads arrive unchecked.
 */
export function applyPerfEvent(
  slice: PerfSlice,
  event: PerfEvent,
  owned: WeakSet<object> = new WeakSet(),
  limits: PerfLimits = {},
): PerfSlice {
  const p = event.payload as unknown;
  if (!p || typeof p !== 'object') return slice;
  const max = { ...PERF_LIMITS, ...limits };
  switch (event.kind) {
    case 'perf.env': {
      const env = event.payload;
      if (typeof env.source !== 'string') return slice;
      const draft = editable(slice, owned);
      draft.env = { ...draft.env, [env.source]: { ...env, seq: event.seq, ts: event.ts } };
      return draft;
    }
    case 'perf.navigation': {
      const nav = event.payload;
      if (typeof nav.id !== 'number' || typeof nav.start !== 'number') return slice;
      const draft = editable(slice, owned);
      const navigations = editableList(draft, 'navigations', owned);
      const index = navigations.findIndex((known) => known.id === nav.id);
      const metrics = index >= 0 ? navigations[index]!.metrics : {};
      const view: PerfNavigationView = { id: nav.id, type: nav.type, url: nav.url, start: nav.start, timing: nav.timing, metrics, seq: event.seq };
      if (index >= 0) navigations.splice(index, 1);
      insertByStart(navigations, view);
      if (navigations.length > max.navigations) navigations.splice(0, navigations.length - max.navigations);
      return draft;
    }
    case 'perf.metric': {
      const metric = event.payload;
      if (typeof metric.name !== 'string' || typeof metric.value !== 'number' || typeof metric.navigation !== 'number') return slice;
      const draft = editable(slice, owned);
      const navigations = editableList(draft, 'navigations', owned);
      let index = navigations.findIndex((known) => known.id === metric.navigation);
      if (index < 0) {
        navigations.push({ id: metric.navigation, type: 'unknown', url: '', metrics: {}, seq: event.seq });
        index = navigations.length - 1;
        if (navigations.length > max.navigations) {
          navigations.splice(0, 1);
          index--;
        }
      }
      const view = navigations[index]!;
      navigations[index] = { ...view, metrics: { ...view.metrics, [metric.name]: { ...metric, seq: event.seq, ts: event.ts } } };
      return draft;
    }
    case 'perf.interaction': {
      const interaction = event.payload;
      if (typeof interaction.start !== 'number' || typeof interaction.duration !== 'number') return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'interactions', owned);
      const entry = { ...interaction, seq: event.seq, ts: event.ts };
      // An interaction can be reported again once more of its events are in; it keeps its place.
      const known = findRecent(list, (item) => item.id === interaction.id);
      if (known >= 0) list[known] = entry;
      else list.push(entry);
      countSkipped(draft, 'interactions', interaction.skipped);
      trim(list, max.interactions);
      return draft;
    }
    case 'perf.shift':
      return pushEntry(slice, owned, 'shifts', event.payload, event, max.shifts);
    case 'perf.frame':
      return pushEntry(slice, owned, 'frames', event.payload, event, max.frames);
    case 'perf.timing':
      return pushEntry(slice, owned, 'timings', event.payload, event, max.timings);
    case 'perf.resources': {
      const { entries, skipped } = event.payload;
      if (!Array.isArray(entries)) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'resources', owned);
      for (const entry of entries) if (entry && typeof entry.url === 'string' && typeof entry.start === 'number') list.push({ ...entry, seq: event.seq });
      countSkipped(draft, 'resources', skipped);
      trim(list, max.resources);
      return draft;
    }
    case 'perf.render': {
      const { commits, skipped } = event.payload;
      if (!Array.isArray(commits)) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'commits', owned);
      for (const commit of commits) {
        if (commit && typeof commit.start === 'number' && Array.isArray(commit.components)) list.push({ ...commit, seq: event.seq });
      }
      countSkipped(draft, 'commits', skipped);
      trim(list, max.commits);
      return draft;
    }
    case 'perf.samples': {
      const { source, samples } = event.payload;
      if (!Array.isArray(samples)) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'samples', owned);
      for (const sample of samples) if (sample && typeof sample.t === 'number' && sample.values) list.push({ source, t: sample.t, values: sample.values });
      trim(list, max.samples);
      return draft;
    }
  }
  return slice;
}

/**
 * The navigation a page time falls in: the latest that started at or before it. Times before the first navigation
 * belong to it, as do all times when no navigation has a start yet.
 */
export function navigationAt(slice: PerfSlice, start: number): PerfNavigationView | undefined {
  let found: PerfNavigationView | undefined;
  for (const navigation of slice.navigations) {
    if (navigation.start === undefined) continue;
    if (navigation.start <= start) found = navigation;
    else break;
  }
  return found ?? slice.navigations.find((navigation) => navigation.start !== undefined) ?? slice.navigations[0];
}

/** Entries of one navigation: from its start up to the next one's. */
export function inNavigation<T extends { start: number }>(slice: Pick<PerfSlice, 'navigations'>, list: readonly T[], navigation: PerfNavigationView): T[] {
  const started = slice.navigations.filter((known) => known.start !== undefined);
  const index = started.indexOf(navigation);
  if (index < 0) return slice.navigations.length <= 1 ? list.slice() : [];
  const from = index === 0 ? Number.NEGATIVE_INFINITY : navigation.start!;
  const to = started[index + 1]?.start ?? Number.POSITIVE_INFINITY;
  return list.filter((entry) => entry.start >= from && entry.start < to);
}

/** Long frames, React commits, layout shifts and resources that overlap a span of page time, e.g. one interaction. */
export function overlapping(slice: PerfSlice, start: number, end: number) {
  const within = (from: number, length: number) => from < end && from + length > start;
  return {
    frames: slice.frames.filter((frame) => within(frame.start, frame.duration)),
    commits: slice.commits.filter((commit) => within(commit.start, Math.max(commit.duration, 0.1))),
    shifts: slice.shifts.filter((shift) => shift.start >= start && shift.start <= end),
    resources: slice.resources.filter((resource) => within(resource.start, Math.max(resource.duration, 0.1))),
  };
}

export interface ComponentTotals {
  name: string;
  self: number;
  total: number;
  count: number;
  mounts: number;
  /** Commits it rendered in. */
  commits: number;
}

/** Components summed over commits, the most self time first. */
export function topComponents(commits: readonly PerfCommit[], limit = 20): ComponentTotals[] {
  const totals = new Map<string, ComponentTotals>();
  for (const commit of commits) {
    for (const component of commit.components) {
      const known = totals.get(component.name) ?? { name: component.name, self: 0, total: 0, count: 0, mounts: 0, commits: 0 };
      known.self += component.self;
      known.total += component.total;
      known.count += component.count;
      known.mounts += component.mounts ?? 0;
      known.commits++;
      totals.set(component.name, known);
    }
  }
  return [...totals.values()].sort((a, b) => b.self - a.self).slice(0, limit);
}

export interface ScriptView {
  /** The function's name, the original one where a source map gave it; empty when it has none. */
  name: string;
  /** Whose code it is: the app's, a package's, or react-dom passing an event on to the app's handlers. */
  kind: 'app' | 'library' | 'react-dispatch';
  /** The npm package of a library script, e.g. `react-dom`, when its path tells. */
  package?: string;
}

/**
 * Whose a script of a long frame is, from its URL and, once the server mapped it (`locate`), its source file. A
 * production bundle holds the app and its packages in one file, so only the mapped position tells them apart.
 */
export function describeScript(script: Pick<PerfScript, 'url' | 'fn' | 'invokerType'>, located?: SourcePosition | null): ScriptView {
  const name = located?.name || script.fn || '';
  const origin = packageOf(located?.file) ?? packageOf(script.url);
  if (!origin) return { name, kind: 'app' };
  const pkg = origin.name;
  // React listens at the root for every event, so its event listeners are it dispatching one.
  if (pkg === 'react-dom' && (/^dispatch/.test(name) || script.invokerType === 'event-listener')) return { name, kind: 'react-dispatch', package: pkg };
  return pkg ? { name, kind: 'library', package: pkg } : { name, kind: 'library' };
}

/** The package a path is in; `name` is missing for a dev server's shared chunk of several. Undefined for app code. */
function packageOf(path: string | undefined): { name?: string } | undefined {
  if (!path) return undefined;
  // Next.js ships its own copies of react-dom and others.
  const vendored = /node_modules\/next\/dist\/compiled\/(@[^/]+\/[^/]+|[^/@][^/]*)/.exec(path);
  if (vendored) return { name: vendored[1] };
  // Vite's pre-bundled dependencies: `react-dom_client.js`, `@tanstack_react-query.js`, `chunk-ABC123.js`.
  const dep = /\/\.vite\/deps\/([^/?#]+?)(?:\.js)?(?:[?#]|$)/.exec(path);
  if (dep) {
    const parts = dep[1]!.split('_');
    if (dep[1]!.startsWith('chunk-')) return {};
    return { name: parts[0]!.startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0] };
  }
  // The last one: pnpm nests `node_modules/.pnpm/react-dom@19/node_modules/react-dom`.
  const installed = [...path.matchAll(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/.@][^/]*)/g)].at(-1);
  if (installed) return { name: installed[1] };
  // Bundler chunks named after what they hold, as Turbopack's `node_modules_react-dom_…js`.
  if (/\/chunks\/[^/]*node_modules/.test(path)) return /react-dom/.test(path) ? { name: 'react-dom' } : {};
  return undefined;
}

/** A name a minifier made, as production builds have them: one or two characters. Real names that short are rare. */
export function looksMinified(name: string): boolean {
  return name.length > 0 && name.length <= 2;
}

function editable(slice: PerfSlice, owned: WeakSet<object>): PerfSlice {
  if (owned.has(slice)) return slice;
  const copy = { ...slice };
  owned.add(copy);
  return copy;
}

function editableList<K extends PerfListKind | 'navigations' | 'samples'>(slice: PerfSlice, key: K, owned: WeakSet<object>): PerfSlice[K] {
  const list = slice[key];
  if (owned.has(list)) return list;
  const copy = list.slice() as PerfSlice[K];
  owned.add(copy);
  slice[key] = copy;
  return copy;
}

function pushEntry<K extends 'shifts' | 'frames' | 'timings'>(
  slice: PerfSlice,
  owned: WeakSet<object>,
  key: K,
  payload: { start?: unknown; skipped?: unknown },
  event: { seq: number; ts: number },
  max: number,
): PerfSlice {
  if (typeof payload.start !== 'number') return slice;
  const draft = editable(slice, owned);
  const list = editableList(draft, key, owned) as Array<PerfSlice[K][number]>;
  list.push({ ...payload, seq: event.seq, ts: event.ts } as PerfSlice[K][number]);
  countSkipped(draft, key, payload.skipped);
  trim(list, max);
  return draft;
}

function countSkipped(slice: PerfSlice, key: PerfListKind, skipped: unknown) {
  if (typeof skipped !== 'number' || skipped <= 0) return;
  slice.skipped = { ...slice.skipped, [key]: (slice.skipped[key] ?? 0) + skipped };
}

function trim(list: unknown[], max: number) {
  if (list.length > max) list.splice(0, list.length - max);
}

/** Updates come for recent entries, so search the last few from the end. */
function findRecent<T>(list: readonly T[], match: (item: T) => boolean): number {
  for (let i = list.length - 1; i >= 0 && i >= list.length - 50; i--) if (match(list[i]!)) return i;
  return -1;
}

function insertByStart(navigations: PerfNavigationView[], view: PerfNavigationView) {
  let index = navigations.length;
  while (index > 0) {
    const previous = navigations[index - 1]!;
    if (previous.start === undefined || previous.start <= view.start!) break;
    index--;
  }
  navigations.splice(index, 0, view);
}
