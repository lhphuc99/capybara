import {
  METRIC_THRESHOLDS,
  METRO_SDK,
  isNewerVersion,
  looksMinified,
  nativeApp,
  perfEnv,
  rateMetric,
  wholePage,
  type PerfCommitEntry,
  type PerfFrameEntry,
  type PerfInteractionEntry,
  type PerfMetricEntry,
  type PerfMetricName,
  type PerfNavigationView,
  type PerfRating,
  type PerfResourceEntry,
  type PerfScript,
  type PerfShiftEntry,
  type PerfSlice,
  type PerfTarget,
  type PerfTimingEntry,
  type ScriptView,
  type SessionInfo,
} from '@capybara-devtools/protocol';

export const METRICS: PerfMetricName[] = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'];

export const METRIC_NAMES: Record<PerfMetricName, string> = {
  LCP: 'Largest Contentful Paint',
  INP: 'Interaction to Next Paint',
  CLS: 'Cumulative Layout Shift',
  FCP: 'First Contentful Paint',
  TTFB: 'Time to First Byte',
};

/** What each Web Vital measures, in a sentence or two, for whoever forgot: shown from the (i) beside its name. */
export const METRIC_MEANING: Record<PerfMetricName, string> = {
  LCP: 'When the largest image or block of text in view finished painting, counted from the start of the page load. It stands for the moment the main content shows.',
  INP: 'How long the page takes to paint its next frame after a click, tap or key press. A page’s INP is its slowest interaction, leaving one outlier out for every 50.',
  CLS: 'How much of what is in view moved without a click or key press just before. Each shift scores the share of the screen that moved times how far; CLS is the worst burst of shifts, up to 5 seconds long. It has no unit.',
  FCP: 'When the first text or image painted, counted from the start of the page load.',
  TTFB: 'When the first byte of the page arrived, counted from the start of the navigation: redirects, DNS, the connection and the server’s own work.',
};

/** How Google rates a Web Vital, in words: `Good: 2.5 s or less · Poor: over 4 s`. */
export function metricRatingText(name: PerfMetricName): string {
  const [good, poor] = METRIC_THRESHOLDS[name];
  const show = (value: number) => (name === 'CLS' ? String(value) : formatMs(value));
  return `Good: ${show(good)} or less · Poor: over ${show(poor)}`;
}

export type PerfTone = 'ok' | 'warn' | 'error';

export const RATING_TONE: Record<PerfRating, PerfTone> = { good: 'ok', 'needs-improvement': 'warn', poor: 'error' };
export const RATING_LABEL: Record<PerfRating, string> = { good: 'good', 'needs-improvement': 'needs improvement', poor: 'poor' };

/** A chart fill: the `--chart-*` slots, `q` for time spent queued and `n` for time with nothing known about it. */
export type ChartColor = 1 | 2 | 3 | 4 | 5 | 6 | 'q' | 'n' | 'l';

export interface Part {
  label: string;
  value: number;
  color: ChartColor;
}

/** Where a threshold track ends: half again past the poor threshold, so a poor value still has room. */
export function trackMax(name: PerfMetricName): number {
  return METRIC_THRESHOLDS[name][1] * 1.5;
}

function seconds(ms: number): string {
  return (ms / 1_000).toFixed(2).replace(/\.?0+$/, '');
}

/** A duration split for display: the number, and its unit in smaller type. */
export function milliseconds(value: number): [string, string] {
  if (value >= 1_000) return [seconds(value), 's'];
  if (value > 0 && value < 1) return [value.toFixed(1), 'ms'];
  return [String(Math.round(value)), 'ms'];
}

export function formatMs(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const [number, unit] = milliseconds(value);
  return `${number} ${unit}`;
}

/** Layout shift scores have no unit; tiny ones keep a third decimal rather than reading as 0. */
export function formatScore(value: number): string {
  if (value === 0) return '0';
  if (value < 0.001) return '<0.001';
  return value < 0.01 ? value.toFixed(3) : value.toFixed(2);
}

/** A metric's value split for display, as on its card. */
export function metricValue(name: PerfMetricName, value: number): [string, string] {
  return name === 'CLS' ? [formatScore(value), ''] : milliseconds(value);
}

export function formatMetric(name: PerfMetricName, value: number): string {
  const [number, unit] = metricValue(name, value);
  return unit ? `${number} ${unit}` : number;
}

/** A page time, in seconds since the page began to load. */
export function formatAt(start: number): string {
  const seconds = start / 1_000;
  if (Math.abs(seconds) < 100) return `${seconds.toFixed(2)} s`;
  // An app runs for longer than a page is looked at: `12:04.5`.
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(Math.floor((seconds - minutes * 60) * 10) / 10).toFixed(1).padStart(4, '0')}`;
}

export interface Delta {
  /** e.g. `↓ 82%`. */
  text: string;
  better: boolean;
}

/** Changes smaller than this, or than a tenth of the baseline, are noise: an event's duration is rounded to 8 ms. */
const TIME_FLOOR = 16;
const SCORE_FLOOR = 0.005;

/**
 * How a measurement compares with its baseline: the change in percent, or in its own unit from a baseline of next
 * to nothing. Undefined for a change too small to tell from noise. Lower is better for every metric.
 */
export function compare(now: number, before: number, score = false): Delta | undefined {
  const change = now - before;
  const floor = score ? SCORE_FLOOR : TIME_FLOOR;
  if (Math.abs(change) < floor || Math.abs(change) < before * 0.1) return undefined;
  const arrow = change < 0 ? '↓' : '↑';
  const amount = before > floor ? `${Math.round(Math.abs(change / before) * 100)}%` : score ? formatScore(Math.abs(change)) : formatMs(Math.abs(change));
  return { text: `${arrow} ${amount}`, better: change < 0 };
}

export function rateInteraction(duration: number): PerfRating {
  return rateMetric('INP', duration);
}

/** The phases of an interaction, as INP splits it. */
export function interactionParts(entry: { type?: string; inputDelay: number; processing: number; presentation: number }): Part[] {
  return [
    { label: 'Input delay', value: entry.inputDelay, color: 4 },
    { label: 'Processing', value: entry.processing, color: 1 },
    // A React Native press ends with its views mounted, which their drawing follows.
    { label: entry.type === 'press' || entry.type === 'key' ? 'Rendering and mounting' : 'Presentation delay', value: entry.presentation, color: 2 },
  ];
}

export function largestPart(parts: readonly Part[]): Part {
  return parts.reduce((largest, part) => (part.value > largest.value ? part : largest), parts[0]!);
}

/** A resource's steps; without them (another origin without Timing-Allow-Origin) one bar for the whole of it. */
export function resourceParts(resource: Pick<PerfResourceEntry, 'duration' | 'dns' | 'connect' | 'tls' | 'waiting' | 'download' | 'worker'>): Part[] {
  if (resource.waiting === undefined && resource.download === undefined) return [{ label: 'Total', value: resource.duration, color: 'n' }];
  const dns = resource.dns ?? 0;
  const connect = resource.connect ?? 0;
  const tls = Math.min(resource.tls ?? 0, connect);
  const waiting = resource.waiting ?? 0;
  const download = resource.download ?? 0;
  const worker = resource.worker ?? 0;
  const queued = Math.max(0, resource.duration - dns - connect - waiting - download - worker);
  return [
    { label: 'Queued', value: queued, color: 'q' },
    ...(worker > 0 ? [{ label: 'Service worker', value: worker, color: 'l' as const }] : []),
    { label: 'DNS', value: dns, color: 5 },
    { label: 'Connect', value: connect - tls, color: 6 },
    { label: 'TLS', value: tls, color: 2 },
    { label: 'Waiting', value: waiting, color: 4 },
    { label: 'Download', value: download, color: 3 },
  ];
}

export const WATERFALL_LEGEND: Part[] = [
  { label: 'DNS', value: 0, color: 5 },
  { label: 'Connect', value: 0, color: 6 },
  { label: 'TLS', value: 0, color: 2 },
  { label: 'Waiting', value: 0, color: 4 },
  { label: 'Download', value: 0, color: 3 },
];

/** A label at `fraction` of an axis, kept inside it: the ends align to the label's edge instead of its middle. */
export function labelShift(fraction: number): string | undefined {
  if (fraction < 0.08) return 'none';
  if (fraction > 0.88) return 'translateX(-100%)';
  return undefined;
}

/** An axis tick in milliseconds, with as many decimals as its step needs. */
export function tickLabel(value: number, step: number): string {
  if (value === 0) return '0';
  if (step < 1) return `${Number(value.toFixed(2))} ms`;
  return formatMs(value);
}

/** Round steps for an axis that runs from 0 to `max`, about `count` of them. */
export function axisTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0];
  const raw = max / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= raw) ?? raw) || 1;
  const ticks: number[] = [];
  for (let tick = 0; tick <= max + step * 1e-9; tick += step) ticks.push(Math.round(tick * 1_000) / 1_000);
  return ticks;
}

/** The navigations people pick from, newest first. */
export function navigationsNewestFirst(slice: PerfSlice): PerfNavigationView[] {
  return [...slice.navigations].reverse();
}

export function navigationLabel(navigation: PerfNavigationView): string {
  const where = pathOf(navigation.url) || 'the page';
  switch (navigation.type) {
    case 'soft-navigation':
      return `Route ${where}`;
    case 'back-forward-cache':
      return `Back to ${where}`;
    case 'reload':
      return `Reload of ${where}`;
    case 'prerender':
      return `Prerendered ${where}`;
    case 'startup':
      return 'App start';
    case 'back-forward':
      return `Back to ${where}`;
    default:
      return `Page load ${where}`;
  }
}

export function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/** The tab's badge: poor metrics of the latest navigation in red, else interactions of 200 ms or more. */
export function perfBadge(slice: PerfSlice): { total: number; alerts: number } {
  const page = wholePage(slice);
  const alerts = page ? METRICS.filter((name) => page.metrics[name]?.rating === 'poor').length : 0;
  let total = 0;
  for (const entry of slice.interactions) if (entry.duration >= 200) total++;
  return { total, alerts };
}

/** The first SDK release with the performance plugin; every Capybara npm package shares its version. */
const PERF_SDK_VERSION = '0.9.0';

/** `react-native`: an app whose SDK measures nothing yet; `flutter`: one that has drawn no frame since Capybara reads it. */
export type PerfAvailability = 'ready' | 'waiting' | 'old-sdk' | 'off' | 'react-native' | 'flutter';

/**
 * Whether the session can show performance, and if not why. An SDK as new as the server counts as new enough, which
 * keeps a development checkout (where every package is still at the last release) from reading as outdated.
 */
export function perfAvailability(info: SessionInfo, slice: PerfSlice, serverVersion?: string): PerfAvailability {
  const { interactions, shifts, frames, resources, timings, commits, navigations, samples, recordings } = slice;
  if (navigations.length + interactions.length + shifts.length + frames.length + resources.length + timings.length + commits.length + samples.length + recordings.length > 0) return 'ready';
  const app = nativeApp(info);
  // No page load says that it is measured, and one that runs well has nothing slow to tell; it can still be recorded.
  if (app && Object.values(slice.env).some((env) => env?.controls?.length)) return 'ready';
  if (app === 'flutter') return app;
  if (perfEnv(slice) || info.plugins?.includes('performance')) return 'waiting';
  if (app) return info.sdk.name === METRO_SDK ? 'waiting' : app;
  const outdated = isNewerVersion(PERF_SDK_VERSION, info.sdk.version) && (serverVersion === undefined || isNewerVersion(serverVersion, info.sdk.version));
  return outdated || !info.plugins ? 'old-sdk' : 'off';
}

/** Which dev server served the page, from what it loaded; the banner names it. */
export function devServerName(resources: readonly PerfResourceEntry[]): string | undefined {
  for (const resource of resources) {
    if (resource.url.includes('/@vite/client') || resource.url.includes('/node_modules/.vite/')) return 'Vite dev server';
    if (resource.url.includes('/_next/static/') || resource.url.includes('/__nextjs')) return 'Next.js dev server';
  }
  return undefined;
}

/** An element as one line: its selector, which is what finds it again. */
export function targetText(target: PerfTarget | undefined): string {
  return target?.selector ?? 'an element no longer on the page';
}

const NTH = /:nth-of-type\(\d+\)/g;

/** The end of a selector that tells its element apart: its own part with an id or class, else that with its parent's. */
export function selectorLabel(selector: string): string {
  const parts = selector.split(' > ');
  const last = parts.at(-1) ?? selector;
  return /[#.]/.test(last) ? last.replace(NTH, '') : parts.slice(-2).join(' > ');
}

/** An element as people tell it apart: its id, else its label, else its class, else the end of its selector. */
export function targetLabel(target: PerfTarget | undefined): string {
  if (!target) return 'an element no longer on the page';
  // A press beside an open menu or dialog lands on no element.
  if (target.selector === 'html' || target.selector === 'body') return 'the page itself';
  const last = target.selector.split(' > ').at(-1) ?? target.selector;
  if (last.includes('#')) return last.replace(NTH, '');
  if (target.text) {
    const tag = last.replace(/[.:[].*$/, '');
    // An app's control is a component, and what it says tells more than that it is a Pressable.
    if (/^[A-Z]/.test(tag)) return `“${target.text}”`;
    return `${tag === 'a' ? 'link' : tag} “${target.text}”`;
  }
  return selectorLabel(target.selector);
}

export function fileOf(url: string | undefined): string {
  if (!url) return '';
  const path = url.split(/[?#]/)[0] ?? url;
  return path.split('/').pop() || path;
}

/**
 * What to call a script: React's event dispatch, its function's name, or what the browser called it from when it has
 * no name or, in a production build, only the one a minifier gave it. `mapped` names came from a source map.
 */
export function scriptLabel(script: Pick<PerfScript, 'invoker'>, view: ScriptView, production: boolean, mapped = false): string {
  if (view.kind === 'react-dispatch') return 'React event dispatch';
  if (view.name && (mapped || !production || !looksMinified(view.name))) return view.name;
  return script.invoker || 'anonymous';
}

const EVENT_PROP = /^on(?:Click|ClickCapture|AuxClick|ContextMenu|Pointer(?:Down|Up)|Mouse(?:Down|Up)|Touch(?:Start|End)|Key(?:Down|Up|Press)|Change|Input|BeforeInput)$/;

/**
 * Whether a handler's name is only the prop it was passed as: a function written inline has no name of its own, and
 * JavaScript then names it after the prop, e.g. `onClick`.
 */
export function isInlineHandler(handler: string): boolean {
  return EVENT_PROP.test(handler);
}

/** A component or handler name worth showing: in a production build, not one a minifier made. */
export function readableName(name: string | undefined, production: boolean): string | undefined {
  return name && !(production && looksMinified(name)) ? name : undefined;
}

/** Where a frame's time went, from Long Animation Frame timings: tasks, then animation frame callbacks, then rendering. */
export function frameParts(frame: PerfFrameEntry): Part[] {
  if (frame.type === 'flutter') {
    const { build, raster, duration } = frame;
    return [
      { label: 'Build', value: build, color: 1 },
      { label: 'Raster', value: raster, color: 2 },
      // Waiting for the UI thread to begin, and for the raster thread to get to it.
      { label: 'Waiting', value: Math.max(0, duration - build - raster), color: 'l' },
    ];
  }
  if (frame.type !== 'loaf') return [{ label: 'Long task', value: frame.duration, color: 'n' }];
  const end = frame.start + frame.duration;
  const renderStart = frame.renderStart && frame.renderStart > frame.start ? Math.min(frame.renderStart, end) : end;
  const styleStart = frame.styleStart && frame.styleStart >= renderStart ? Math.min(frame.styleStart, end) : renderStart;
  return [
    { label: 'Tasks', value: renderStart - frame.start, color: 1 },
    { label: 'Animation frame callbacks', value: styleStart - renderStart, color: 'l' },
    { label: 'Style, layout and paint', value: end - styleStart, color: 2 },
  ];
}

// Text a search box matches against, per kind of entry.

export function interactionSearchText(entry: PerfInteractionEntry): string {
  const { target } = entry;
  return [entry.type, target?.selector, target?.text, target?.component, target?.handler].filter(Boolean).join(' ');
}

export function shiftSearchText(entry: PerfShiftEntry): string {
  return entry.sources.map((source) => [source.target?.selector, source.target?.text, source.target?.component].filter(Boolean).join(' ')).join(' ');
}

export function frameSearchText(entry: PerfFrameEntry): string {
  if (entry.type !== 'loaf') return entry.type === 'flutter' ? 'frame build raster' : 'long task';
  return entry.scripts.map((script) => `${script.invoker} ${script.fn ?? ''} ${script.url ?? ''}`).join(' ');
}

export function resourceSearchText(entry: PerfResourceEntry): string {
  return `${entry.url} ${entry.type} ${entry.protocol ?? ''}`;
}

export function timingSearchText(entry: PerfTimingEntry): string {
  return `${entry.name} ${entry.kind}`;
}

export function commitSearchText(entry: PerfCommitEntry): string {
  return entry.components.map((component) => component.name).join(' ');
}

/** The phrase under a metric's value: what it points at, in a few words. */
/** `interaction` is the target of the interaction INP points at, when it is still listed: it reads better than a selector. */
export function metricCause(metric: PerfMetricEntry, interaction?: PerfTarget): string | undefined {
  switch (metric.name) {
    case 'LCP': {
      const a = metric.attribution;
      if (!a) return undefined;
      const element = a.target ? selectorLabel(a.target) : undefined;
      return a.url ? `${element ?? 'an image'} · loading took ${formatMs(a.loadDelay + a.loadDuration)}` : `${element ?? 'text'} · render delay ${formatMs(a.renderDelay)}`;
    }
    case 'INP': {
      const a = metric.attribution;
      if (!a) return undefined;
      const part = largestPart(interactionParts(a));
      return `${interaction ? targetLabel(interaction) : a.target ? selectorLabel(a.target) : 'an element now gone'} · ${part.label.toLowerCase()} ${formatMs(part.value)}`;
    }
    case 'CLS': {
      const a = metric.attribution;
      if (!a?.target) return metric.value === 0 ? 'nothing moved' : undefined;
      const element = selectorLabel(a.target);
      return a.value !== undefined ? `${element} · largest ${formatScore(a.value)}` : element;
    }
    case 'FCP':
      return metric.attribution ? `${formatMs(metric.attribution.toFcp)} after the first byte` : undefined;
    case 'TTFB': {
      const a = metric.attribution;
      return a ? `server ${formatMs(a.request)} · connection ${formatMs(a.dns + a.connection)}` : undefined;
    }
  }
}
