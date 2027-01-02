import type {
  PerfCommitEntry,
  PerfFrameEntry,
  PerfInteractionEntry,
  PerfNavigationView,
  PerfResourceEntry,
  PerfShiftEntry,
  PerfSlice,
  PerfTaskEntry,
  PerfTimingEntry,
} from './perf-model.js';
import type { PageEvent, PageEvents } from './moment.js';
import { frameBlocking, inNavigation } from './perf-model.js';

// One time axis for a page load and what ran after it, as the UI's Timeline view and `capybara mcp` show it.

export type TimelineLaneKind = 'document' | 'resources' | 'frames' | 'shifts' | 'interactions' | 'commits' | 'timings' | 'tasks' | 'changes' | 'errors';
export type TimelineResourceGroup = 'script' | 'style' | 'font' | 'image' | 'fetch' | 'other';
export type TimelineMarkName = 'TTFB' | 'FCP' | 'LCP' | 'DOMContentLoaded' | 'Load' | 'Route' | 'JavaScript' | 'First render';

export type TimelineEntry = PerfResourceEntry | PerfFrameEntry | PerfShiftEntry | PerfInteractionEntry | PerfCommitEntry | PerfTimingEntry | PerfTaskEntry | PageEvent;

export interface TimelineItem {
  from: number;
  to: number;
  /** Row of its lane, from 0: entries that overlap go below one another, as in a waterfall. */
  row: number;
  /** Entries drawn as this one box. */
  count: number;
  /** The entry, when the box is one. */
  entry?: TimelineEntry;
  /** What colours the box, the largest of its entries: a frame's blocking time, a shift's score, else the duration. */
  weight: number;
  /** A layout shift right after input, which CLS leaves out. A merged box is muted only when all of it is. */
  muted?: boolean;
  /** None of its entries matches the search. */
  dim?: boolean;
  /** A request that failed is among its entries. */
  failed?: boolean;
}

export interface TimelineLane {
  kind: TimelineLaneKind;
  group?: TimelineResourceGroup;
  items: TimelineItem[];
  /** Rows the items take. */
  rows: number;
  /** Entries in the window, before boxes were merged. */
  total: number;
}

export interface TimelineMark {
  name: TimelineMarkName;
  /** A route's path. */
  label?: string;
  at: number;
}

export interface Timeline {
  /** The window shown. */
  from: number;
  to: number;
  /** Everything of the navigation. */
  start: number;
  end: number;
  /** The end of the load: the last of LCP, load and FCP, with some room after. */
  loaded: number;
  marks: TimelineMark[];
  lanes: TimelineLane[];
}

export interface TimelineOptions {
  from?: number;
  to?: number;
  /** Boxes closer than one column of the window are merged. Default 240. */
  columns?: number;
  /** One lane per type of resource instead of one for all. Default true. */
  resourceGroups?: boolean;
  /** Leaves out the modules a dev server serves one by one. */
  hideDev?: boolean;
  matches?: (kind: TimelineLaneKind, entry: TimelineEntry) => boolean;
  /** What the other tabs recorded meanwhile (`pageEventsOf`): lanes of their own, once there is any. */
  events?: PageEvents;
  /** Whether a resource was a request that failed. */
  failed?: (resource: PerfResourceEntry) => boolean;
}

/** The narrowest window zooming in gives, in ms. */
export const TIMELINE_MIN_SPAN = 50;
/** Rows a lane grows to before entries that overlap all of them are merged into one. */
export const TIMELINE_MAX_ROWS = 4;
const LOAD_ROOM = 0.1;

const FONT = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)(?:[?#]|$)/i;
const STYLE = /\.css(?:[?#]|$)/i;

/** What a resource is, from what started it and, for those CSS starts, its file name. */
export function resourceGroup(resource: Pick<PerfResourceEntry, 'type' | 'url'>): TimelineResourceGroup {
  if (FONT.test(resource.url)) return 'font';
  switch (resource.type) {
    case 'script':
      return 'script';
    case 'img':
    case 'image':
      return 'image';
    case 'fetch':
    case 'xmlhttprequest':
    case 'beacon':
      return 'fetch';
    case 'link':
    case 'css':
      return IMAGE.test(resource.url) ? 'image' : STYLE.test(resource.url) || resource.type === 'link' ? 'style' : 'other';
    default:
      return IMAGE.test(resource.url) ? 'image' : 'other';
  }
}

const GROUPS: TimelineResourceGroup[] = ['script', 'style', 'font', 'image', 'fetch', 'other'];

/** When the navigation reached each step, on the page's clock. Page loads have them all; routes only paint times. */
export function timelineMarks(navigation: PerfNavigationView): TimelineMark[] {
  const start = navigation.start ?? 0;
  const { timing, metrics } = navigation;
  const marks: TimelineMark[] = [];
  const add = (name: TimelineMarkName, value: number | undefined) => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) marks.push({ name, at: start + value });
  };
  add('TTFB', timing?.responseStart ?? metrics.TTFB?.value);
  add('FCP', metrics.FCP?.value);
  add('LCP', metrics.LCP?.value);
  add('DOMContentLoaded', timing?.domContentLoaded);
  add('Load', timing?.load);
  add('JavaScript', navigation.startup?.bundle);
  add('First render', navigation.startup?.render);
  return marks.sort((a, b) => a.at - b.at);
}

interface Lists {
  resources: PerfResourceEntry[];
  frames: PerfFrameEntry[];
  shifts: PerfShiftEntry[];
  interactions: PerfInteractionEntry[];
  commits: PerfCommitEntry[];
  timings: PerfTimingEntry[];
  tasks: PerfTaskEntry[];
  changes: PageEvent[];
  errors: PageEvent[];
}

/** Entries of one navigation, or of the whole session when there is none. */
function listsOf(slice: PerfSlice, navigation: PerfNavigationView | undefined, hideDev: boolean, events?: PageEvents): Lists {
  const of = <T extends { start: number }>(list: T[]) => (navigation ? inNavigation(slice, list, navigation) : list);
  const resources = of(slice.resources);
  return {
    resources: hideDev ? resources.filter((resource) => !resource.dev) : resources,
    frames: of(slice.frames),
    shifts: of(slice.shifts),
    interactions: of(slice.interactions),
    commits: of(slice.commits),
    timings: of(slice.timings),
    tasks: of(slice.tasks),
    changes: of(events?.changes ?? []),
    errors: of(events?.errors ?? []),
  };
}

/** The path of a route, for its mark. */
function pathOf(url: string): string {
  const path = /^[a-z][\w+.-]*:\/\/[^/?#]*([^#]*)/i.exec(url)?.[1];
  return path || url;
}

const span = (entry: { start: number; duration?: number }) => [entry.start, entry.start + Math.max(entry.duration ?? 0, 0)] as const;

function extentOf(navigation: PerfNavigationView | undefined, lists: Lists, marks: TimelineMark[]) {
  const start = navigation?.start ?? 0;
  let end = start;
  for (const list of Object.values(lists) as Array<Array<{ start: number; duration?: number }>>) {
    for (const entry of list) end = Math.max(end, span(entry)[1]);
  }
  for (const mark of marks) end = Math.max(end, mark.at);
  if (navigation?.timing?.responseEnd !== undefined) end = Math.max(end, start + navigation.timing.responseEnd);
  end = Math.max(end, start + 1);
  const painted = marks.filter((mark) => mark.name === 'LCP' || mark.name === 'Load' || mark.name === 'FCP' || mark.name === 'First render').map((mark) => mark.at);
  const loaded = painted.length > 0 ? Math.min(end, start + (Math.max(...painted) - start) * (1 + LOAD_ROOM)) : end;
  return { start, end, loaded: Math.max(loaded, start + Math.min(TIMELINE_MIN_SPAN, end - start)) };
}

/**
 * Boxes of one lane in the window. An entry goes in a row free at its start, and joins the box before it when less
 * than `gap` separates them and both entries are small at this zoom, so zooming in always parts them; when every row
 * is taken it joins the row that frees up first.
 */
function boxes<T extends TimelineEntry>(
  kind: TimelineLaneKind,
  entries: readonly T[],
  range: (entry: T) => readonly [number, number],
  weight: (entry: T) => number,
  window: { from: number; to: number; gap: number },
  options: TimelineOptions,
  muted?: (entry: T) => boolean,
  failed?: (entry: T) => boolean,
): { items: TimelineItem[]; rows: number; total: number } {
  const visible = entries
    .map((entry) => ({ entry, range: range(entry) }))
    .filter(({ range: [from, to] }) => to >= window.from && from <= window.to)
    .sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  const items: TimelineItem[] = [];
  /** The last box of each row, and the length of the last entry in it. */
  const rows: Array<{ box: TimelineItem; last: number }> = [];
  const small = window.gap * 3;
  const join = (box: TimelineItem, to: number, own: { weight: number; muted: boolean; dim: boolean; failed: boolean }) => {
    box.to = Math.max(box.to, to);
    box.count++;
    box.weight = Math.max(box.weight, own.weight);
    delete box.entry;
    if (!own.muted) delete box.muted;
    if (!own.dim) delete box.dim;
    if (own.failed) box.failed = true;
  };
  for (const { entry, range: [from, to] } of visible) {
    const own = {
      weight: weight(entry),
      muted: muted?.(entry) === true,
      dim: options.matches ? !options.matches(kind, entry) : false,
      failed: failed?.(entry) === true,
    };
    // Of the rows free at its start, the one freed last, which keeps rows full and boxes few. A row ending in a mark
    // at this very time is not free: the two would sit on one another however far one zooms in.
    let free = -1;
    rows.forEach(({ box }, row) => {
      const open = box.to < from || (box.to === from && box.to > box.from);
      if (open && (free < 0 || box.to > rows[free]!.box.to)) free = row;
    });
    const length = to - from;
    if (free >= 0 && from - rows[free]!.box.to < window.gap && length < small && rows[free]!.last < small) {
      join(rows[free]!.box, to, own);
      rows[free]!.last = length;
      continue;
    }
    if (free < 0 && rows.length >= TIMELINE_MAX_ROWS) {
      const first = rows.reduce((earliest, row) => (row.box.to < earliest.box.to ? row : earliest));
      join(first.box, to, own);
      first.last = length;
      continue;
    }
    const row = free >= 0 ? free : rows.length;
    const box: TimelineItem = { from, to, row, count: 1, entry, weight: own.weight, ...(own.muted && { muted: true }), ...(own.dim && { dim: true }), ...(own.failed && { failed: true }) };
    rows[row] = { box, last: length };
    items.push(box);
  }
  return { items, rows: rows.length, total: visible.length };
}

/**
 * What happened during one navigation on one time axis: when it reached each step, and resources, long frames,
 * layout shifts, interactions, React commits and marks as boxes. Boxes closer than a column apart are drawn as one,
 * so a page with thousands of resources still has about `columns` boxes in a row, and a lane has at most four rows.
 */
export function timelineOf(slice: PerfSlice, navigation: PerfNavigationView | undefined, options: TimelineOptions = {}): Timeline {
  const lists = listsOf(slice, navigation, options.hideDev === true, options.events);
  // The whole session: the page load's marks, and where each route began.
  const first = slice.navigations.find((known) => known.start !== undefined) ?? slice.navigations[0];
  const shown = navigation ?? first;
  const marks = shown ? timelineMarks(shown) : [];
  if (!navigation) {
    for (const route of slice.navigations) {
      if (route !== first && route.start !== undefined) marks.push({ name: 'Route', at: route.start, label: pathOf(route.url) });
    }
    marks.sort((a, b) => a.at - b.at);
  }
  const { start, end, loaded } = extentOf(shown, lists, marks);
  const from = Math.max(start, Math.min(options.from ?? start, end));
  const to = Math.min(end, Math.max(options.to ?? loaded, from + 1));
  const window = { from, to, gap: (to - from) / Math.max(options.columns ?? 240, 1) };
  const lanes: TimelineLane[] = [];

  const timing = shown?.timing;
  if (timing?.responseEnd !== undefined) {
    const docFrom = start + (timing.requestStart ?? 0);
    const docTo = start + timing.responseEnd;
    if (docTo >= from && docFrom <= to) lanes.push({ kind: 'document', items: [{ from: docFrom, to: docTo, row: 0, count: 1, weight: docTo - docFrom }], rows: 1, total: 1 });
  }

  const resourceLane = (group: TimelineResourceGroup | undefined, list: PerfResourceEntry[]) => {
    const lane = boxes('resources', list, span, (entry) => entry.duration, window, options, undefined, options.failed);
    if (lane.total > 0) lanes.push({ kind: 'resources', ...(group && { group }), ...lane });
  };
  if (options.resourceGroups === false) resourceLane(undefined, lists.resources);
  else for (const group of GROUPS) resourceLane(group, lists.resources.filter((resource) => resourceGroup(resource) === group));

  const lane = <T extends TimelineEntry>(kind: TimelineLaneKind, list: readonly T[], range: (entry: T) => readonly [number, number], weight: (entry: T) => number, muted?: (entry: T) => boolean) => {
    lanes.push({ kind, ...boxes(kind, list, range, weight, window, options, muted) });
  };
  lane('frames', lists.frames, span, frameBlocking);
  lane('shifts', lists.shifts, (shift) => [shift.start, shift.start] as const, (shift) => shift.value, (shift) => shift.hadRecentInput);
  lane('interactions', lists.interactions, span, (interaction) => interaction.duration);
  lane('commits', lists.commits, span, (commit) => commit.duration);
  lane('timings', lists.timings, span, (timing) => timing.duration ?? 0);
  if (lists.tasks.length > 0) lane('tasks', lists.tasks, span, (task) => task.duration);
  if (lists.changes.length > 0) lane('changes', lists.changes, span, () => 0);
  if (lists.errors.length > 0) lane('errors', lists.errors, span, () => 0);

  return { from, to, start, end, loaded, marks, lanes };
}

export type TimelineWindowAction =
  /** `factor` above 1 zooms in, around `at` (page time), else around the middle. */
  | { zoom: number; at?: number }
  /** A share of the window: 0.25 moves a quarter of it later. */
  | { pan: number }
  /** A part of the window, from 0 (its start) to 1 (its end), as where a drag across the lanes began and ended. */
  | { select: readonly [number, number] }
  | 'loaded'
  | 'all';

/** The window after zooming, panning or selecting; it never leaves the navigation nor gets narrower than 50 ms. */
export function timelineWindow(current: Pick<Timeline, 'from' | 'to' | 'start' | 'end' | 'loaded'>, action: TimelineWindowAction): { from: number; to: number } {
  const { start, end } = current;
  const full = end - start;
  const fit = (from: number, length: number) => {
    const width = Math.min(Math.max(length, Math.min(TIMELINE_MIN_SPAN, full)), full);
    // Widened to the narrowest window: around the middle of what was asked for.
    const wanted = width > length ? from + length / 2 - width / 2 : from;
    const left = Math.min(Math.max(wanted, start), end - width);
    return { from: left, to: left + width };
  };
  if (action === 'all') return { from: start, to: end };
  if (action === 'loaded') return { from: start, to: current.loaded };
  const width = current.to - current.from;
  if ('zoom' in action) {
    const at = Math.min(Math.max(action.at ?? current.from + width / 2, current.from), current.to);
    const factor = action.zoom > 0 ? action.zoom : 1;
    return fit(at - (at - current.from) / factor, width / factor);
  }
  if ('pan' in action) return fit(current.from + width * action.pan, width);
  const [a, b] = [Math.min(...action.select), Math.max(...action.select)].map((share) => Math.min(Math.max(share, 0), 1)) as [number, number];
  return fit(current.from + width * a, width * (b - a));
}

// ---------------------------------------------------------------------------
// The same timeline as steps in order, for a reader of text
// ---------------------------------------------------------------------------

export type TimelineStep =
  | { kind: 'mark'; at: number; name: TimelineMarkName; value: number }
  | { kind: 'resources'; at: number; end: number; group: TimelineResourceGroup; count: number; dev: boolean; slowest: PerfResourceEntry; lcp?: boolean }
  | { kind: 'frame'; at: number; end: number; entry: PerfFrameEntry }
  | { kind: 'shift'; at: number; entry: PerfShiftEntry }
  | { kind: 'interaction'; at: number; end: number; entry: PerfInteractionEntry }
  | { kind: 'commit'; at: number; end: number; entry: PerfCommitEntry }
  | { kind: 'timing'; at: number; end?: number; entry: PerfTimingEntry }
  | { kind: 'task'; at: number; end: number; entry: PerfTaskEntry }
  | { kind: 'change'; at: number; entry: PageEvent }
  | { kind: 'error'; at: number; entry: PageEvent };

/** Resources of one type that load one after another within this many ms are one step. */
const BURST_GAP = 50;

/**
 * What happened during a navigation in the order it happened, `limit` steps at most: the marks always, then the
 * errors, then the steps that took the longest or moved the most. Resources of one type loaded together are one step, named by the
 * slowest of them. Times are on the page's clock.
 */
export function timelineSteps(slice: PerfSlice, navigation: PerfNavigationView, options: { limit?: number; hideDev?: boolean; events?: PageEvents } = {}): { steps: TimelineStep[]; omitted: number } {
  const lists = listsOf(slice, navigation, options.hideDev === true, options.events);
  const steps: Array<TimelineStep & { rank: number }> = [];
  const start = navigation.start ?? 0;

  for (const mark of timelineMarks(navigation)) steps.push({ kind: 'mark', at: mark.at, name: mark.name, value: mark.at - start, rank: Number.POSITIVE_INFINITY });

  const lcpUrl = navigation.metrics.LCP?.attribution?.url;
  for (const group of GROUPS) {
    const list = lists.resources.filter((resource) => resourceGroup(resource) === group).sort((a, b) => a.start - b.start);
    let burst: PerfResourceEntry[] = [];
    let burstEnd = Number.NEGATIVE_INFINITY;
    const flush = () => {
      if (burst.length === 0) return;
      const slowest = burst.reduce((worst, resource) => (resource.duration > worst.duration ? resource : worst));
      const at = burst[0]!.start;
      const lcp = lcpUrl !== undefined && burst.some((resource) => resource.url === lcpUrl);
      steps.push({ kind: 'resources', at, end: burstEnd, group, count: burst.length, dev: burst.every((resource) => resource.dev === true), slowest, ...(lcp && { lcp: true }), rank: lcp ? Number.MAX_VALUE : burstEnd - at });
      burst = [];
      burstEnd = Number.NEGATIVE_INFINITY;
    };
    for (const resource of list) {
      if (burst.length > 0 && resource.start > burstEnd + BURST_GAP) flush();
      burst.push(resource);
      burstEnd = Math.max(burstEnd, resource.start + resource.duration);
    }
    flush();
  }
  for (const frame of lists.frames) steps.push({ kind: 'frame', at: frame.start, end: frame.start + frame.duration, entry: frame, rank: frame.duration });
  for (const shift of lists.shifts) {
    if (!shift.hadRecentInput) steps.push({ kind: 'shift', at: shift.start, entry: shift, rank: shift.value * 2_000 });
  }
  for (const interaction of lists.interactions) steps.push({ kind: 'interaction', at: interaction.start, end: interaction.start + interaction.duration, entry: interaction, rank: interaction.duration });
  for (const commit of lists.commits) steps.push({ kind: 'commit', at: commit.start, end: commit.start + commit.duration, entry: commit, rank: commit.duration });
  for (const timing of lists.timings) {
    steps.push({ kind: 'timing', at: timing.start, ...(timing.duration !== undefined && { end: timing.start + timing.duration }), entry: timing, rank: timing.duration ?? 1 });
  }
  for (const task of lists.tasks) steps.push({ kind: 'task', at: task.start, end: task.start + task.duration, entry: task, rank: task.duration });
  for (const change of lists.changes) steps.push({ kind: 'change', at: change.start, entry: change, rank: 1 });
  // An error is worth a line however short.
  for (const error of lists.errors) steps.push({ kind: 'error', at: error.start, entry: error, rank: Number.MAX_VALUE });

  const limit = Math.max(options.limit ?? 40, 1);
  const kept = steps.length <= limit ? steps : [...steps].sort((a, b) => b.rank - a.rank).slice(0, limit);
  const ordered = kept.sort((a, b) => a.at - b.at || (a.kind === 'mark' ? -1 : b.kind === 'mark' ? 1 : 0)).map(({ rank: _rank, ...step }) => step as TimelineStep);
  return { steps: ordered, omitted: steps.length - kept.length };
}
