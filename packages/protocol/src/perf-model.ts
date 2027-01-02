import type {
  CodePlace,
  EventOf,
  PerfCommit,
  PerfEnvPayload,
  PerfFramePayload,
  PerfFramework,
  PerfInteractionPayload,
  PerfMetricName,
  PerfMetricPayload,
  PerfNavigationPayload,
  PerfNavigationType,
  PerfPagePayload,
  PerfPressesPayload,
  PerfProfilePayload,
  PerfRating,
  PerfResource,
  PerfSamplesPayload,
  PerfScript,
  PerfShiftPayload,
  PerfStartup,
  PerfTaskPayload,
  PerfSource,
  PerfTimingPayload,
  ScriptPosition,
  SourcePosition,
} from './index.js';
import type { PerfRecordingPayload } from './recordings.js';
import type { NetworkEntry } from './session-model.js';
import { PERF_MAX_NOT_RESTORED, PERF_MAX_PAGE_FONTS, PERF_MAX_PAGE_IMAGES } from './limits.js';
import { conditionsAt, conditionsLabel } from './perf-conditions.js';
import { sumWhy, type PerfRenderWhy } from './render-why.js';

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
  | EventOf<'perf.samples'>
  | EventOf<'perf.profile'>
  | EventOf<'perf.page'>
  | EventOf<'perf.presses'>
  | EventOf<'perf.task'>
  | EventOf<'perf.recording'>;

/** Epoch ms of page time 0, by the page's two clocks as the entry was sent; from SDKs since 0.12. */
interface Dated {
  origin?: number;
}

interface Recorded extends Dated {
  seq: number;
  ts: number;
}

export type PerfEnvEntry = PerfEnvPayload & Recorded;
export type PerfMetricEntry = PerfMetricPayload & Recorded;
export type PerfInteractionEntry = PerfInteractionPayload & Recorded;
export type PerfShiftEntry = PerfShiftPayload & Recorded;
export type PerfFrameEntry = PerfFramePayload & Recorded;
export type PerfTimingEntry = PerfTimingPayload & Recorded;
export type PerfResourceEntry = PerfResource & Dated & { seq: number };
export type PerfCommitEntry = PerfCommit & Dated & { seq: number };
export type PerfProfileEntry = PerfProfilePayload & { seq: number };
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
  notRestored?: string[];
  /** What its server recorded the document's request under. */
  serverId?: string;
  startup?: PerfStartup;
  /** The latest value of each metric. */
  metrics: { [N in PerfMetricName]?: Extract<PerfMetricEntry, { name: N }> };
  /** What the page was made of, read after it loaded or when a viewer asked again. */
  page?: PerfPageEntry;
  seq: number;
  origin?: number;
}

/** What measures the session: the SDK in the app knows more than what reads it from outside. */
export const perfEnv = (slice: Pick<PerfSlice, 'env'>): PerfEnvEntry | undefined => slice.env.sdk ?? slice.env.chrome ?? slice.env.metro ?? slice.env.flutter;

const FRAMEWORKS: Record<PerfFramework['name'] | 'react', string> = { react: 'React', vue: 'Vue', svelte: 'Svelte', angular: 'Angular' };
export const frameworkName = (name: PerfFramework['name'] | undefined) => FRAMEWORKS[name ?? 'react'] ?? 'React';

/** What rendered these, by name: `React`, or `React and Vue` on a page of both. */
export function rendererName(commits: ReadonlyArray<Pick<PerfCommit, 'framework'>>): string {
  return [...new Set(commits.map((commit) => frameworkName(commit.framework)))].join(' and ') || 'React';
}

/** Why there are no render times on a page, when a framework was seen that did not give them. */
export function missingRenders(env: Pick<PerfEnvPayload, 'react' | 'frameworks' | 'notes' | 'build'> | undefined): string | undefined {
  if (env?.react?.profiling || env?.frameworks?.some((one) => one.renders)) return undefined;
  const other = env?.frameworks?.find((one) => one.note);
  if (other) {
    const name = frameworkName(other.name);
    return env?.build === 'production' && other.name !== 'svelte' ? `${name} render times come from development builds of ${name}; this is a production build.` : other.note;
  }
  if (!env?.react) return undefined;
  return (
    env.notes?.find((text) => text.startsWith('React reports render times')) ??
    (env.build === 'production' ? 'React render times come from development builds of React; this is a production build.' : 'React did not report render times for this page.')
  );
}

/** What the server is asked for a place of the page's code, and the key its answer goes by; undefined for one that needs no asking. */
export function placeToLocate(place: CodePlace): { key: string; position: ScriptPosition } | undefined {
  if ('url' in place) return { key: `${place.url} ${place.line}:${place.column}`, position: place };
  return place.fn && { key: `${place.fn.scripts.join(' ')} ${place.fn.length} ${place.fn.hash.join()}`, position: place.fn };
}

/** `src/App.tsx:42:7`, or the file alone where no line is known, as Vue keeps none. */
export const placeText = ({ file, line, column }: Pick<SourcePosition, 'file' | 'line' | 'column'>) => (line > 0 ? `${file}:${line}:${column}` : file);

/** `thread`: a key of `SessionModel.threads`. */
export type PerfTaskEntry = PerfTaskPayload & Recorded & { thread?: string };

export type PerfRecordingEntry = PerfRecordingPayload & { seq: number; ts: number };
export type PerfPageEntry = PerfPagePayload & Recorded;
export type PerfPressEntry = PerfPressesPayload['presses'][number] & { seq: number };

export type PerfListKind = 'tasks' | 'interactions' | 'shifts' | 'frames' | 'resources' | 'timings' | 'commits' | 'profiles' | 'presses';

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
  /** Sampled call stacks of slow moments, oldest first. */
  profiles: PerfProfileEntry[];
  /** Every press, quick ones too, oldest first: what a baseline knows an interaction done again by. */
  presses: PerfPressEntry[];
  samples: PerfSampleEntry[];
  /** What the page's workers did for long, oldest first. */
  tasks: PerfTaskEntry[];
  /** What was recorded of the page into files, oldest first. */
  recordings: PerfRecordingEntry[];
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
  profiles?: number;
  presses?: number;
  samples?: number;
  recordings?: number;
}

export const PERF_LIMITS: Required<PerfLimits> = {
  navigations: 50,
  interactions: 1_000,
  shifts: 500,
  frames: 1_000,
  resources: 5_000,
  timings: 2_000,
  commits: 1_000,
  profiles: 100,
  presses: 200,
  samples: 600,
  recordings: 50,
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
    profiles: [],
    presses: [],
    samples: [],
    tasks: [],
    recordings: [],
    skipped: {},
  };
}

/**
 * Empties the lists; what each source can measure, the Web Vitals of each navigation and recordings stay, as on the
 * server.
 */
export function clearPerfRecords(slice: PerfSlice): PerfSlice {
  return { ...emptyPerfSlice(), env: slice.env, navigations: slice.navigations, recordings: slice.recordings };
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
  const dated: Dated = typeof event.mono === 'number' ? { origin: event.ts - event.mono } : {};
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
      const known = index >= 0 ? navigations[index] : undefined;
      const notRestored = Array.isArray(nav.notRestored) ? nav.notRestored.filter((reason) => typeof reason === 'string').slice(0, PERF_MAX_NOT_RESTORED) : [];
      const view: PerfNavigationView = {
        id: nav.id,
        type: nav.type,
        url: nav.url,
        start: nav.start,
        timing: nav.timing,
        ...(notRestored.length > 0 && { notRestored }),
        ...(typeof nav.serverId === 'string' && { serverId: nav.serverId }),
        ...(typeof nav.startup?.bundle === 'number' && { startup: nav.startup }),
        metrics: known?.metrics ?? {},
        ...(known?.page && { page: known.page }),
        seq: event.seq,
        ...dated,
      };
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
      const entry = { ...interaction, seq: event.seq, ts: event.ts, ...dated };
      // An interaction can be reported again once more of its events are in; it keeps its place.
      const known = findRecent(list, (item) => item.id === interaction.id);
      if (known >= 0) list[known] = entry;
      else list.push(entry);
      countSkipped(draft, 'interactions', interaction.skipped);
      trim(list, max.interactions);
      return draft;
    }
    case 'perf.shift':
      return pushEntry(slice, owned, 'shifts', event.payload, { seq: event.seq, ts: event.ts, ...dated }, max.shifts);
    case 'perf.frame':
      return pushEntry(slice, owned, 'frames', event.payload, { seq: event.seq, ts: event.ts, ...dated }, max.frames);
    case 'perf.task':
      return pushEntry(slice, owned, 'tasks', { ...event.payload, ...(event.thread && { thread: event.thread }) }, { seq: event.seq, ts: event.ts, ...dated }, max.timings);
    case 'perf.recording': {
      const recording = event.payload;
      if (typeof recording.id !== 'string') return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'recordings', owned);
      const index = list.findIndex((known) => known.id === recording.id);
      if (recording.state === 'removed') {
        if (index >= 0) list.splice(index, 1);
        return draft;
      }
      const entry = { ...recording, seq: event.seq, ts: event.ts };
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      trim(list, max.recordings);
      return draft;
    }
    case 'perf.timing':
      return pushEntry(slice, owned, 'timings', event.payload, { seq: event.seq, ts: event.ts, ...dated }, max.timings);
    case 'perf.resources': {
      const { entries, skipped } = event.payload;
      if (!Array.isArray(entries)) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'resources', owned);
      for (const entry of entries) if (entry && typeof entry.url === 'string' && typeof entry.start === 'number') list.push({ ...entry, seq: event.seq, ...dated });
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
        if (commit && typeof commit.start === 'number' && Array.isArray(commit.components)) list.push({ ...commit, seq: event.seq, ...dated });
      }
      countSkipped(draft, 'commits', skipped);
      trim(list, max.commits);
      return draft;
    }
    case 'perf.profile': {
      const profile = event.payload;
      const shaped =
        typeof profile?.start === 'number' &&
        typeof profile.end === 'number' &&
        Array.isArray(profile.frames) &&
        Array.isArray(profile.stacks) &&
        Array.isArray(profile.resources) &&
        Array.isArray(profile.times) &&
        Array.isArray(profile.stackOf) &&
        profile.times.length === profile.stackOf.length;
      if (!shaped) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'profiles', owned);
      list.push({ ...profile, seq: event.seq });
      countSkipped(draft, 'profiles', profile.skipped);
      trim(list, max.profiles);
      return draft;
    }
    case 'perf.page': {
      const page = event.payload;
      if (typeof page?.navigation !== 'number' || typeof page.elements !== 'number' || typeof page.dpr !== 'number') return slice;
      const draft = editable(slice, owned);
      const navigations = editableList(draft, 'navigations', owned);
      let index = navigations.findIndex((known) => known.id === page.navigation);
      if (index < 0) {
        navigations.push({ id: page.navigation, type: 'unknown', url: '', metrics: {}, seq: event.seq });
        index = navigations.length - 1;
        if (navigations.length > max.navigations) {
          navigations.splice(0, 1);
          index--;
        }
      }
      const entry: PerfPageEntry = {
        ...page,
        ...(Array.isArray(page.images) && { images: page.images.slice(0, PERF_MAX_PAGE_IMAGES) }),
        ...(Array.isArray(page.fonts) && { fonts: page.fonts.slice(0, PERF_MAX_PAGE_FONTS) }),
        seq: event.seq,
        ts: event.ts,
      };
      if (!Array.isArray(page.images)) delete entry.images;
      if (!Array.isArray(page.fonts)) delete entry.fonts;
      navigations[index] = { ...navigations[index]!, page: entry };
      return draft;
    }
    case 'perf.presses': {
      const { presses } = event.payload;
      if (!Array.isArray(presses)) return slice;
      const draft = editable(slice, owned);
      const list = editableList(draft, 'presses', owned);
      for (const press of presses) if (press && typeof press.type === 'string' && typeof press.start === 'number') list.push({ ...press, seq: event.seq });
      countSkipped(draft, 'presses', event.payload.skipped);
      trim(list, max.presses);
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
 * When something the page timed happened, in ms since the epoch: what places it among logs, requests and state
 * changes. Undefined when the page never said when its clock began.
 */
export function epochOf(slice: Pick<PerfSlice, 'env'>, entry: { start: number; origin?: number }): number | undefined {
  const origin = entry.origin ?? perfEnv(slice)?.timeOrigin;
  return origin === undefined ? undefined : origin + entry.start;
}

/** Origins further apart than this are of before and after a sleep; closer ones are the two clocks' rounding. */
const SAME_ORIGIN_MS = 5;

/**
 * The other way round: when something dated by the wall clock happened in page time, by the entries the page sent
 * nearest to it. Undefined when the page never said when its clock began.
 */
export function pageClock(slice: PerfSlice): (epoch: number) => number | undefined {
  const spans: Array<{ from: number; to: number; origin: number }> = [];
  const dated = [slice.navigations, slice.interactions, slice.frames, slice.shifts, slice.resources, slice.timings, slice.commits]
    .flatMap((list: ReadonlyArray<{ start?: number; origin?: number }>) => list.flatMap(({ start, origin }) => (start === undefined || origin === undefined ? [] : [{ at: origin + start, origin }])))
    .sort((a, b) => a.at - b.at);
  for (const { at, origin } of dated) {
    const last = spans.at(-1);
    if (last && Math.abs(last.origin - origin) <= SAME_ORIGIN_MS) last.to = at;
    else spans.push({ from: at, to: at, origin });
  }
  const began = perfEnv(slice)?.timeOrigin;
  const away = (span: { from: number; to: number }, epoch: number) => Math.max(span.from - epoch, epoch - span.to, 0);
  return (epoch) => {
    let nearest: { from: number; to: number; origin: number } | undefined;
    for (const span of spans) if (!nearest || away(span, epoch) < away(nearest, epoch)) nearest = span;
    const origin = nearest?.origin ?? began;
    return origin === undefined ? undefined : epoch - origin;
  };
}

/** How much longer a frame or task took than it may, in ms: 50 for a task, the display's own budget for a Flutter frame. */
export function frameBlocking(frame: PerfFramePayload): number {
  if (frame.type === 'loaf') return frame.blocking;
  if (frame.type === 'flutter') return Math.max(0, Math.max(frame.build, frame.raster) - frame.budget);
  return Math.max(0, frame.duration - 50);
}

const RESOURCE_TYPES: Record<string, string> = { xhr: 'xmlhttprequest', image: 'img' };

/**
 * A slice of a native app with its requests as its resources: its runtime times few of them (none through Expo's fetch),
 * and the session has them all anyway.
 */
export function withRequests(slice: PerfSlice, network: readonly NetworkEntry[]): PerfSlice {
  const toPage = pageClock(slice);
  const resources: PerfResourceEntry[] = [];
  for (const request of network) {
    if (request.initiator === 'websocket' || request.state === 'open' || request.duration === undefined) continue;
    const start = toPage(request.ts);
    if (start === undefined) break;
    const { timing, responseBody } = request;
    resources.push({
      url: request.url,
      type: RESOURCE_TYPES[request.initiator] ?? request.initiator,
      start: Math.round(start * 10) / 10,
      duration: timing?.total ?? request.duration,
      ...(timing?.waiting !== undefined && { waiting: timing.waiting, download: timing.download ?? 0 }),
      ...(request.status !== undefined && { status: request.status }),
      ...(typeof responseBody?.size === 'number' && { size: responseBody.size }),
      seq: request.seq,
      origin: request.ts - start,
    });
  }
  return { ...slice, resources };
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

/**
 * A page load and the routes visited since as one, as a browser without soft navigations measures a page: the
 * load's own LCP, FCP and TTFB, and the worst CLS and INP of any of them. Undefined before the first navigation.
 */
export function wholePage(slice: Pick<PerfSlice, 'navigations'>): PerfNavigationView | undefined {
  const [first, ...rest] = slice.navigations;
  if (!first || rest.length === 0) return first;
  const metrics = { ...first.metrics };
  for (const { metrics: later } of rest) {
    if (later.CLS && !(metrics.CLS && metrics.CLS.value >= later.CLS.value)) metrics.CLS = later.CLS;
    if (later.INP && !(metrics.INP && metrics.INP.value >= later.INP.value)) metrics.INP = later.INP;
    // Only where the load's own never came, e.g. a page restored from the back/forward cache.
    metrics.LCP ??= later.LCP;
    metrics.FCP ??= later.FCP;
    metrics.TTFB ??= later.TTFB;
  }
  // What the page is made of now: read again on a later route, it describes that one.
  const page = [...slice.navigations].reverse().find((navigation) => navigation.page)?.page;
  return { ...first, metrics, ...(page && { page }) };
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
    tasks: slice.tasks.filter((task) => within(task.start, task.duration)),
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
  why?: PerfRenderWhy;
}

/** Components summed over commits, the most self time first. */
export function topComponents(commits: readonly PerfCommit[], limit = 20): ComponentTotals[] {
  const totals = new Map<string, ComponentTotals>();
  const whys = new Map<string, PerfRenderWhy[]>();
  for (const commit of commits) {
    for (const component of commit.components) {
      const known = totals.get(component.name) ?? { name: component.name, self: 0, total: 0, count: 0, mounts: 0, commits: 0 };
      known.self += component.self;
      known.total += component.total;
      known.count += component.count;
      known.mounts += component.mounts ?? 0;
      known.commits++;
      totals.set(component.name, known);
      if (component.why) {
        const list = whys.get(component.name);
        if (list) list.push(component.why);
        else whys.set(component.name, [component.why]);
      }
    }
  }
  const top = [...totals.values()].sort((a, b) => b.self - a.self).slice(0, limit);
  for (const component of top) {
    const why = sumWhy(whys.get(component.name) ?? []);
    if (why) component.why = why;
  }
  return top;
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
  const origin = (located?.package ? { name: located.package } : undefined) ?? packageOf(located?.file) ?? packageOf(script.url);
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
  // Vite's pre-bundled dependencies: `react-dom_client.js`, `@tanstack_react-query.js`, and chunks they share, named
  // by a hash: `chunk-ABC123.js`, `dist-DjuS9zF1.js` (Vite 8).
  const dep = /\/\.vite\/deps\/([^/?#]+?)(?:\.js)?(?:[?#]|$)/.exec(path);
  if (dep) {
    const parts = dep[1]!.split('_');
    const hash = /-([A-Za-z0-9_-]{8})$/.exec(dep[1]!)?.[1];
    if (dep[1]!.startsWith('chunk-') || (hash && /[A-Z]/.test(hash) && /\d/.test(hash))) return {};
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

// ---------------------------------------------------------------------------
// A baseline: what a page measured before a change, to compare what it measures after
// ---------------------------------------------------------------------------

/** Interactions a baseline keeps: the slowest with each element, of the slowest elements. */
export const PERF_MAX_BASELINE_INTERACTIONS = 200;
/** How long before a layout shift a press may have caused it, and how many presses are kept as its possible causes. */
const SHIFT_CAUSE_MS = 10_000;
const MAX_SHIFT_CAUSES = 5;
/** How long past the time of the baseline's largest shift a page runs before its CLS is compared: a shift is reported as its frame ends. */
const SETTLE_MS = 1_000;
/**
 * The browser reports no interaction under 16 ms: a press that took about that then may go unreported when it is done
 * again, so only those that took this long are waited for.
 */
const SURELY_REPORTED_MS = 32;

export interface PerfBaselineInteraction {
  /** `interactionKey` of the interaction. */
  key: string;
  /** `interactionLabelKey` of it, which still tells it after the change moved the element. */
  label?: string;
  duration: number;
  inputDelay: number;
  processing: number;
  presentation: number;
  /** What Capybara slowed the page down with then (`conditionsLabel`); missing at full speed. */
  conditions?: string;
}

export interface PerfBaseline {
  /** When it was taken, in ms since the epoch. */
  at: number;
  /** The session it was taken of, and the last of its events that it counts: what came later can be compared with it. */
  session: string;
  seq: number;
  /** The page it was taken on. */
  url: string;
  build?: PerfEnvPayload['build'];
  /** The page's Web Vitals then (`wholePage`). */
  metrics: Partial<Record<PerfMetricName, number>>;
  /** The slowest interaction with each element then. */
  interactions: PerfBaselineInteraction[];
  /** The interaction INP pointed at then. INP is compared once it was done again. */
  inp?: PerfBaselineKey;
  /**
   * When the largest layout shift came, in page time, and what was pressed in the 10 s before it, if anything: any
   * of it may be what made the page shift. CLS is compared once the page has had as long to shift: since it
   * loaded, or since those were pressed again.
   */
  shift?: { at: number; after?: Array<PerfBaselineKey & { start: number; duration?: number }> };
  /** What there was to fix then, by `PerfInsight.id`: one gone since is fixed, once its metric was measured again. */
  insights?: string[];
  /** What Capybara slowed the page down with as each Web Vital was measured (`conditionsLabel`); missing at full speed. */
  conditions?: Partial<Record<PerfMetricName, string>>;
}

/** What tells an interaction of the baseline: `interactionKey`, and `interactionLabelKey` when it has one. */
export interface PerfBaselineKey {
  key: string;
  label?: string;
  /** What to call it when asking for it to be done again: what the element says, else the end of its selector. */
  name?: string;
}

const KEY_EVENT = /^(?:key|input|beforeinput)/;
const kindOf = (type: string) => (KEY_EVENT.test(type) ? 'key' : 'pointer');

/** What makes two interactions the same one, done again: the element, and whether it was pressed or typed into. */
export function interactionKey(entry: Pick<PerfInteractionPayload, 'type' | 'target'>): string | undefined {
  return entry.target ? `${kindOf(entry.type)} ${entry.target.selector}` : undefined;
}

/** The same by what the element says and which component renders it, for when a change gave it another selector. */
export function interactionLabelKey(entry: Pick<PerfInteractionPayload, 'type' | 'target'>): string | undefined {
  const target = entry.target;
  if (!target?.text) return undefined;
  const tag = (target.selector.split(' > ').at(-1) ?? '').replace(/[.:#[].*$/, '');
  return `${kindOf(entry.type)} ${tag} ${target.text} ${target.component ?? ''}`;
}

/**
 * The interaction INP points at, when it is still listed. web-vitals names the first event of the frame and the
 * list the longest: a tap's pointerup and click start within a millisecond or two of each other.
 */
export function inpInteraction<T extends Pick<PerfInteractionPayload, 'start' | 'duration'>>(interactions: readonly T[], inp: Extract<PerfMetricPayload, { name: 'INP' }> | undefined): T | undefined {
  const time = inp?.attribution?.time;
  if (inp === undefined || time === undefined) return undefined;
  const near = interactions.filter((entry) => Math.abs(entry.start - time) <= 16);
  return near.find((entry) => entry.duration === inp.value) ?? near[0];
}

const nameOf = (selector: string, text?: string) => (text ? `“${text}”` : (selector.split(' > ').at(-1) ?? selector));

const keysOf = (entry: Pick<PerfInteractionPayload, 'type' | 'target'>): PerfBaselineKey | undefined => {
  const key = interactionKey(entry);
  const label = interactionLabelKey(entry);
  return key ? { key, ...(label && { label }), name: nameOf(entry.target!.selector, entry.target!.text) } : undefined;
};

/**
 * What Capybara slowed the page down with as it measured what it did at a page time (`conditionsLabel`): '' at full
 * speed. Without the page's clock, the conditions set last.
 */
export function measuredUnder(slice: Pick<PerfSlice, 'env'>, pageTime: number): string {
  const env = slice.env.chrome;
  if (!env?.conditions) return '';
  const origin = perfEnv(slice)?.timeOrigin;
  return conditionsLabel(conditionsAt(env, origin === undefined ? Number.POSITIVE_INFINITY : origin + pageTime));
}

/**
 * When a Web Vital was measured, in page time: as its navigation started (`start`) for those of a load, at the
 * moment for INP and CLS.
 */
function metricTime(metric: PerfMetricEntry | undefined, start = 0): number {
  if (metric?.name === 'INP' || metric?.name === 'CLS') return metric.attribution?.time ?? start;
  return start;
}

/** What Capybara slowed the page down with as it measured a Web Vital (`conditionsLabel`): '' at full speed. */
export function metricConditions(slice: Pick<PerfSlice, 'env'>, metric: PerfMetricEntry, start = 0): string {
  return measuredUnder(slice, metricTime(metric, start));
}

/** What a session measures now, to compare with after a change. `seq` is the last event the slice was made of. */
export function baselineOf(slice: PerfSlice, taken: Pick<PerfBaseline, 'at' | 'session' | 'seq' | 'url'>): PerfBaseline {
  const page = wholePage(slice);
  const metrics: PerfBaseline['metrics'] = {};
  const conditions: NonNullable<PerfBaseline['conditions']> = {};
  for (const metric of Object.values(page?.metrics ?? {})) {
    metrics[metric.name] = metric.value;
    const under = measuredUnder(slice, metricTime(metric));
    if (under) conditions[metric.name] = under;
  }
  const pressed = inpInteraction(slice.interactions, page?.metrics.INP);
  // Past what the list keeps, or cleared: INP itself still names the element, as the list would have.
  const named = page?.metrics.INP?.attribution;
  const inp = (pressed && keysOf(pressed)) ?? (named?.target ? { key: `${named.type === 'keyboard' ? 'key' : 'pointer'} ${named.target}`, name: nameOf(named.target) } : undefined);
  const cls = page?.metrics.CLS;
  const at = cls?.attribution?.time;
  let shift: PerfBaseline['shift'];
  if (cls && cls.value > 0 && at !== undefined) {
    // A shift that counts comes 500 ms or more after input: a banner a click brings in, and its leaving seconds later.
    const after = new Map<string, PerfBaselineKey & { start: number; duration: number }>();
    for (const entry of [...slice.interactions].sort((a, b) => a.start - b.start)) {
      const keys = entry.start <= at && at - entry.start <= SHIFT_CAUSE_MS ? keysOf(entry) : undefined;
      if (!keys) continue;
      // Deleted first, so that the map stays in the order of the last press of each.
      after.delete(keys.key);
      after.set(keys.key, { ...keys, start: entry.start, duration: entry.duration });
    }
    shift = { at, ...(after.size > 0 && { after: [...after.values()].slice(-MAX_SHIFT_CAUSES) }) };
  }
  const slowest = new Map<string, PerfBaselineInteraction>();
  for (const entry of slice.interactions) {
    const key = interactionKey(entry);
    if (!key || (slowest.get(key)?.duration ?? -1) >= entry.duration) continue;
    const label = interactionLabelKey(entry);
    const under = measuredUnder(slice, entry.start);
    slowest.set(key, {
      key,
      ...(label && { label }),
      duration: entry.duration,
      inputDelay: entry.inputDelay,
      processing: entry.processing,
      presentation: entry.presentation,
      ...(under && { conditions: under }),
    });
  }
  const interactions = [...slowest.values()].sort((a, b) => b.duration - a.duration).slice(0, PERF_MAX_BASELINE_INTERACTIONS);
  const build = perfEnv(slice)?.build;
  return {
    ...taken,
    ...(build && { build }),
    metrics,
    interactions,
    ...(inp && { inp }),
    ...(shift && { shift }),
    ...(Object.keys(conditions).length > 0 && { conditions }),
  };
}

/** The latest page time a session is known to have reached, from what it recorded. */
function pageTime(slice: PerfSlice): number {
  const origin = perfEnv(slice)?.timeOrigin;
  const sample = slice.samples.at(-1);
  const ends = [slice.interactions, slice.frames, slice.commits, slice.resources].map((list) => {
    const last = list.at(-1);
    return last ? last.start + last.duration : 0;
  });
  return Math.max(0, ...ends, slice.shifts.at(-1)?.start ?? 0, slice.timings.at(-1)?.start ?? 0, origin !== undefined && sample ? sample.t - origin : 0);
}

const pagePath = (url: string) => url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i, '').replace(/#.*$/, '');

/** What has to happen before a Web Vital says something next to the baseline's: as the end of "to compare, …", and in a few words. */
export interface PerfBaselineWait {
  wait: string;
  hint: string;
}

const RELOAD: PerfBaselineWait = { wait: 'reload the page to measure it again', hint: 'reload to compare' };

/** Asks for interactions of the baseline to be done again, by what they are called. */
function redo(wait: string, wanted: PerfBaselineKey[]): PerfBaselineWait {
  const names = wanted.map((one) => one.name ?? one.key.slice(one.key.indexOf(' ') + 1).split(' > ').at(-1)!);
  const verb = wanted[0]!.key.startsWith('key ') ? 'type in' : 'press';
  return { wait: `${wait} (${names.join(', ')})`, hint: `${verb} ${names[0]} again${names.length > 1 ? ` (+${names.length - 1})` : ''} to compare` };
}

/** The baseline and the page were measured under different conditions, so their numbers do not compare. */
function underOther(then: string, now: string): PerfBaselineWait {
  const baseline = then ? `at ${then}` : 'at full speed';
  return { wait: `measure it as the baseline was, ${baseline} (now ${now || 'full speed'})`, hint: `baseline ${baseline}` };
}

/** Asks for the page to run until a page time, in ms: what shifted it then took that long. */
function runUntil(time: number): PerfBaselineWait {
  const seconds = Math.ceil(time / 1_000);
  return { wait: `let the page run ${seconds} s, as long as it had to shift then`, hint: `compares at ${seconds} s` };
}

/**
 * The baseline's value of a Web Vital when comparing the page's with it says something, else what has to happen
 * first; undefined when the baseline has none, or was taken on another page.
 *
 * LCP, FCP and TTFB are measured once as a page loads, so they compare after a reload. INP and CLS add up what was
 * done on the page since it loaded. On the page the baseline was taken of they can only grow, so a fix shows after
 * a reload; and a page just reloaded has a low INP because the slow interaction was not done yet, not because it
 * got faster.
 */
export function baselineMetric(
  slice: PerfSlice,
  baseline: PerfBaseline,
  session: { id: string; url?: string },
  name: PerfMetricName,
): { value: number } | PerfBaselineWait | undefined {
  const found = comparedMetric(slice, baseline, session, name);
  if (!found || !('value' in found)) return found;
  const then = baseline.conditions?.[name] ?? '';
  const now = measuredUnder(slice, metricTime(wholePage(slice)?.metrics[name]));
  return then === now ? found : underOther(then, now);
}

function comparedMetric(
  slice: PerfSlice,
  baseline: PerfBaseline,
  session: { id: string; url?: string },
  name: PerfMetricName,
): { value: number } | PerfBaselineWait | undefined {
  const value = baseline.metrics[name];
  if (value === undefined) return undefined;
  const reloaded = session.id !== baseline.session;
  const samePage = pagePath(baseline.url) === pagePath(session.url ?? '');
  /**
   * Interactions since the baseline that are the one given, done again, the latest last. Presses count too: a fix can
   * make one quicker than the 16 ms the browser times.
   */
  const again = (wanted: PerfBaselineKey) =>
    [...slice.interactions, ...slice.presses]
      .filter((entry) => (reloaded || entry.seq > baseline.seq) && (interactionKey(entry) === wanted.key || (wanted.label !== undefined && interactionLabelKey(entry) === wanted.label)))
      .sort((a, b) => a.start - b.start);
  /** Without a reload the page still counts what the baseline did: only a number that grew since says something. */
  const grew = () => (wholePage(slice)?.metrics[name]?.value ?? 0) > value;
  switch (name) {
    case 'LCP':
    case 'FCP':
    case 'TTFB':
      if (!samePage) return undefined;
      return reloaded ? { value } : RELOAD;
    case 'INP': {
      if (!baseline.inp) return undefined;
      const slowest = redo('do the interaction that was the slowest again', [baseline.inp]);
      if (!reloaded) return grew() ? { value } : { wait: `reload the page, then ${slowest.wait}`, hint: RELOAD.hint };
      return again(baseline.inp).length > 0 ? { value } : slowest;
    }
    case 'CLS': {
      if (!samePage) return undefined;
      if (!reloaded) return grew() || value === 0 ? { value } : RELOAD;
      // Nothing had moved then, so whatever moves now is new.
      if (!baseline.shift) return { value };
      const { at, after } = baseline.shift;
      const now = pageTime(slice);
      if (!after) return now >= at + SETTLE_MS ? { value } : runUntil(at + SETTLE_MS);
      // Which of them made the page shift cannot be told, so all of them, each given the time it had then. A quick one
      // that may go unreported is not waited for, and the page is then given as long as it had too.
      const waited = after.filter((cause) => cause.duration === undefined || cause.duration >= SURELY_REPORTED_MS);
      const left = waited.filter((cause) => again(cause).length === 0);
      if (left.length > 0) return redo('do again what was done just before the page shifted', left);
      const settled = Math.max(...(waited.length < after.length ? [at] : []), ...waited.map((cause) => again(cause).at(-1)!.start + (at - cause.start))) + SETTLE_MS;
      return now >= settled ? { value } : runUntil(settled);
    }
  }
}

/**
 * The baseline's measurement of the same interaction, if it has one. Not for an interaction the baseline was itself
 * taken of (one of `session` up to the baseline's `seq`): that would compare it with itself, or with a slower one
 * of the same moment.
 */
export function baselineInteraction(
  baseline: PerfBaseline | undefined,
  entry: Pick<PerfInteractionPayload, 'type' | 'target'> & { seq?: number },
  session?: string,
): PerfBaselineInteraction | undefined {
  if (!baseline || (session === baseline.session && (entry.seq ?? Number.POSITIVE_INFINITY) <= baseline.seq)) return undefined;
  const key = interactionKey(entry);
  if (!key) return undefined;
  const same = baseline.interactions.find((known) => known.key === key);
  if (same) return same;
  const label = interactionLabelKey(entry);
  if (!label) return undefined;
  // Only when it can be one element: two buttons may say the same.
  const alike = baseline.interactions.filter((known) => known.label === label);
  return alike.length === 1 ? alike[0] : undefined;
}

/**
 * The baseline's measurement of an interaction was taken under other conditions than this one (`baseline` and `now`
 * as `conditionsLabel`), so the two do not compare; undefined when they do.
 */
export function interactionUnderOther(
  slice: Pick<PerfSlice, 'env'>,
  before: PerfBaselineInteraction,
  entry: Pick<PerfInteractionPayload, 'start'>,
): { baseline: string; now: string } | undefined {
  const baseline = before.conditions ?? '';
  const now = measuredUnder(slice, entry.start);
  return baseline === now ? undefined : { baseline, now };
}

/**
 * Which sessions share a baseline: those of one app at one origin. A page gets a new session with every reload, and
 * a baseline is for comparing across them.
 */
export function perfAppKey(info: { appName: string; platform: string; url?: string }): string {
  // Scheme and host; an app without a URL is told apart by its platform.
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i.exec(info.url ?? '')?.[0];
  return `${info.appName} ${origin ?? info.platform}`;
}

function editable(slice: PerfSlice, owned: WeakSet<object>): PerfSlice {
  if (owned.has(slice)) return slice;
  const copy = { ...slice };
  owned.add(copy);
  return copy;
}

function editableList<K extends PerfListKind | 'navigations' | 'samples' | 'recordings'>(slice: PerfSlice, key: K, owned: WeakSet<object>): PerfSlice[K] {
  const list = slice[key];
  if (owned.has(list)) return list;
  const copy = list.slice() as PerfSlice[K];
  owned.add(copy);
  slice[key] = copy;
  return copy;
}

function pushEntry<K extends 'shifts' | 'frames' | 'timings' | 'tasks'>(
  slice: PerfSlice,
  owned: WeakSet<object>,
  key: K,
  payload: { start?: unknown; skipped?: unknown },
  recorded: Recorded,
  max: number,
): PerfSlice {
  if (typeof payload.start !== 'number') return slice;
  const draft = editable(slice, owned);
  const list = editableList(draft, key, owned) as Array<PerfSlice[K][number]>;
  list.push({ ...payload, ...recorded } as PerfSlice[K][number]);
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
