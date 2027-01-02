import type { CodePlace, PerfLcpElement, PerfMetricName, PerfScript, PerfShiftCause, PerfTarget } from './index.js';
import type {
  PerfCommitEntry,
  PerfFrameEntry,
  PerfInteractionEntry,
  PerfMetricEntry,
  PerfNavigationView,
  PerfPageEntry,
  PerfRecordingEntry,
  PerfResourceEntry,
  PerfShiftEntry,
  PerfSlice,
} from './perf-model.js';
import { describeScript, frameBlocking, frameworkName, inNavigation, inpInteraction, METRIC_THRESHOLDS, rendererName, topComponents, type ComponentTotals } from './perf-model.js';
import { resourceGroup } from './perf-timeline.js';
import { mainReason, type PropChangeKind } from './render-why.js';

// What to fix, worked out from what the page measured: rules that the UI and `capybara mcp` both read. Each names
// the element, file or code it is about and the time it costs now; none estimates a score.

export type PerfInsightRule =
  | 'lcp-server'
  | 'lcp-load-delay'
  | 'lcp-load-duration'
  | 'lcp-render-delay'
  | 'lcp-lazy'
  | 'lcp-priority'
  | 'lcp-background'
  | 'lcp-oversized'
  | 'render-blocking'
  | 'inp-input-delay'
  | 'inp-processing'
  | 'inp-presentation'
  | 'forced-layout'
  | 'blocking-pause'
  | 'long-tasks-load'
  | 'third-party'
  | 'rerender'
  | 'shift-after'
  | 'shift-unsized-media'
  | 'shift-font'
  | 'shift-animation'
  | 'image-oversized'
  | 'offscreen-eager'
  | 'font-display'
  | 'viewport'
  | 'dom-size'
  | 'bfcache-blocked'
  | 'preconnect'
  | 'http1'
  | 'uncompressed'
  | 'duplicate-requests'
  | 'unused-code'
  | 'page-weight'
  | 'press-input-delay'
  | 'press-processing'
  | 'press-mount'
  | 'startup'
  | 'jank-build'
  | 'jank-raster';

/** The last three are a native app's. */
export type PerfInsightGroup = 'LCP' | 'INP' | 'CLS' | 'load' | 'press' | 'start' | 'frames';

export type PerfInsightEvidence =
  | { view: 'interactions'; label: string; entry: PerfInteractionEntry }
  | { view: 'frames'; label: string; entry: PerfFrameEntry }
  | { view: 'shifts'; label: string; entry: PerfShiftEntry }
  | { view: 'resources'; label: string; entry: PerfResourceEntry }
  | { view: 'renders'; label: string; entry: PerfCommitEntry }
  | { view: 'recordings'; label: string; entry: PerfRecordingEntry };

export interface PerfInsight {
  /** The rule and what it is about, the same after a reload: a baseline knows it again by this. */
  id: string;
  rule: PerfInsightRule;
  group: PerfInsightGroup;
  title: string;
  why: string;
  fix: string[];
  /** What it costs now, which is the most fixing it can win. */
  stake: { metric?: PerfMetricName; ms?: number; score?: number; bytes?: number };
  evidence: PerfInsightEvidence[];
  /** The element to highlight in the page. */
  target?: string;
  /** Where in the app's code. */
  source?: CodePlace;
  /** Why the number may be off, as on a development build. */
  caveat?: string;
}

export interface PerfInsightsInput {
  slice: PerfSlice;
  /** Whose Web Vitals: one navigation, or the whole page as the UI shows it when no route is picked. */
  navigation: PerfNavigationView | undefined;
  production: boolean;
  /** The page's address, which tells its own server from others. */
  pageUrl?: string;
  /** Set for an app, which has rules of its own (`nativeApp`). */
  app?: 'react-native' | 'flutter';
}

export interface PerfInsights {
  insights: PerfInsight[];
  /** Rules left out because their numbers mean nothing on a development build. */
  skipped: PerfInsightRule[];
}

type Draft = Omit<PerfInsight, 'rule' | 'group'>;

interface Facts {
  navigation: PerfNavigationView | undefined;
  /** Every navigation of the session: a back/forward one may not be the one asked about. */
  navigations: PerfNavigationView[];
  /** What the page was made of, read after it loaded. */
  page?: PerfPageEntry;
  start: number;
  resources: PerfResourceEntry[];
  frames: PerfFrameEntry[];
  shifts: PerfShiftEntry[];
  interactions: PerfInteractionEntry[];
  commits: PerfCommitEntry[];
  /** The newest recording of which code a page load used. */
  coverage?: PerfRecordingEntry;
  production: boolean;
  pageOrigin?: string;
  pageDomain?: string;
  server?: 'vite' | 'next';
  lcp?: Extract<PerfMetricEntry, { name: 'LCP' }>;
  inp?: Extract<PerfMetricEntry, { name: 'INP' }>;
  fcp?: Extract<PerfMetricEntry, { name: 'FCP' }>;
  ttfb?: Extract<PerfMetricEntry, { name: 'TTFB' }>;
}

interface Rule {
  rule: PerfInsightRule;
  group: PerfInsightGroup;
  /** On a development build: still say it, say it with a caveat, or leave it out. */
  dev: 'report' | 'note' | 'skip';
  find(facts: Facts): Draft[];
}

// ---------------------------------------------------------------------------
// Words and numbers
// ---------------------------------------------------------------------------

const ms = (value: number) => (value < 1_000 ? `${Math.round(value)} ms` : `${Number((value / 1_000).toFixed(2))} s`);
const kb = (bytes: number) => (bytes < 1_048_576 ? `${Math.round(bytes / 1_024)} KB` : `${Number((bytes / 1_048_576).toFixed(1))} MB`);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const fileOf = (url: string) => (url.split(/[?#]/)[0] ?? url).split('/').pop() || url;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function hostOf(url: string): string | undefined {
  return /^[a-z][\w+.-]*:\/\/([^/?#:]+)/i.exec(url)?.[1]?.toLowerCase();
}
function originOf(url: string): string | undefined {
  return /^([a-z][\w+.-]*:\/\/[^/?#]+)/i.exec(url)?.[1]?.toLowerCase();
}
const LOCAL = /^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|.*\.localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)$/;
/** Suffixes under which a name of two labels is still one site, as `shop.co.uk`. */
const SHARED_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'co.jp', 'co.kr', 'co.nz', 'co.in', 'com.br', 'com.vn', 'com.cn', 'com.sg', 'co.za', 'com.mx', 'com.tr']);

/** The site a host belongs to: `cdn.shop.example.com` → `example.com`. */
export function siteOf(host: string): string {
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  const two = labels.slice(-2).join('.');
  return SHARED_SUFFIXES.has(two) ? labels.slice(-3).join('.') : two;
}

function elementName(target: PerfTarget | string | undefined): string {
  if (!target) return 'an element';
  const selector = typeof target === 'string' ? target : target.selector;
  const text = typeof target === 'string' ? undefined : target.text;
  const last = selector.split(' > ').at(-1) ?? selector;
  return text ? `“${text}”` : last;
}

function scriptName(script: PerfScript): string {
  const view = describeScript(script);
  if (view.kind === 'react-dispatch') return 'React’s event dispatch';
  return script.fn || (script.url ? fileOf(script.url) : script.invoker);
}

const resourceOf = (resources: readonly PerfResourceEntry[], url: string | undefined) => (url ? resources.find((entry) => entry.url === url) : undefined);
/** Bytes a file costs: over the network, or its size when it came from a cache. */
const bytesOf = (entry: PerfResourceEntry | undefined) => (entry?.transfer ? entry.transfer : entry?.size);
const pixels = ([width, height]: [number, number]) => `${width}×${height}`;
/**
 * Device pixels per CSS pixel an image should be made for: an image twice the size it is shown is what a 2x screen
 * needs, as most are, so a page measured on a 1x screen does not make it too large.
 */
const screenOf = (page: PerfPageEntry) => Math.max(page.dpr, 2);
const screenText = (page: PerfPageEntry) => (page.dpr > 2 ? `this ${page.dpr}x screen` : 'a 2x screen');
/** The share of an image's file that is pixels the screen does not show. */
const wasted = (natural: [number, number], shown: [number, number], dpr: number) => {
  const needed = shown[0] * shown[1] * dpr * dpr;
  const own = natural[0] * natural[1];
  return needed > 0 && own > needed ? 1 - needed / own : 0;
};

/** The LCP element as a line of facts: `img · lazy-loaded · no width and height · 2400×900 file shown at 849×318`. */
export function lcpElementFacts(element: PerfLcpElement): string {
  const facts = [element.background ? `CSS background of a ${element.tag}` : element.tag];
  if (element.lazy) facts.push('lazy-loaded');
  if (element.priority) facts.push(`fetchpriority ${element.priority}`);
  if (element.preloaded) facts.push('preloaded');
  if (element.sized === false) facts.push('no width and height');
  if (element.natural) facts.push(element.shown ? `${pixels(element.natural)} file shown at ${pixels(element.shown)}` : `${pixels(element.natural)} file`);
  return facts.join(' · ');
}

/** What likely moved the page, in a few words: `image banner.jpg with no size`, `web font Inter`, `animation of height on div#banner`. */
export function shiftCauseText(cause: PerfShiftCause): string {
  switch (cause.kind) {
    case 'font':
      return `web font ${cause.family ?? (cause.url ? fileOf(cause.url) : '')}`.trim();
    case 'animation':
      return `animation of ${cause.property ?? 'layout'} on ${elementName(cause.target)}`;
    default:
      return `${cause.kind} ${cause.url ? fileOf(cause.url) : elementName(cause.target)} with no size`;
  }
}

function longest<T>(list: readonly T[], size: (item: T) => number): T | undefined {
  return list.reduce<T | undefined>((best, item) => (best === undefined || size(item) > size(best) ? item : best), undefined);
}

/** What a dev server serves its modules from, which its URLs tell. */
export function devServerOf(resources: readonly Pick<PerfResourceEntry, 'url'>[]): 'vite' | 'next' | undefined {
  for (const resource of resources) {
    if (resource.url.includes('/@vite/client') || resource.url.includes('/node_modules/.vite/')) return 'vite';
    if (resource.url.includes('/_next/static/') || resource.url.includes('/__nextjs')) return 'next';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const LCP_RULES: Rule[] = [
  {
    rule: 'lcp-server',
    group: 'LCP',
    dev: 'note',
    find({ lcp, ttfb, navigation }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a || a.ttfb < Math.max(a.loadDelay, a.loadDuration, a.renderDelay)) return [];
      const redirect = navigation?.timing?.redirect ?? 0;
      const parts = ttfb?.attribution;
      const before = parts ? parts.waiting + parts.cache + parts.dns + parts.connection : undefined;
      const server = parts?.request;
      const slowServer = server !== undefined ? server > 600 : a.ttfb > 800;
      if (!slowServer && !(before !== undefined && before >= 300)) return [];
      return [
        {
          id: 'lcp-server',
          title: slowServer ? 'The server is slow to send the page' : 'The page’s request waits before it is sent',
          why: slowServer
            ? `The first byte of the page came after ${ms(a.ttfb)}${server !== undefined ? `, ${ms(server)} of it the server working on its answer` : ''}: the largest part of the LCP of ${ms(lcp.value)}.`
            : redirect >= 100
              ? `${ms(before!)} passed before the request was sent, ${ms(redirect)} of it redirects. That is the largest part of the LCP of ${ms(lcp.value)}.`
              : `${ms(before!)} passed before the request was sent: redirects, a service worker or setting up the connection. That is the largest part of the LCP of ${ms(lcp.value)}.`,
          fix: slowServer
            ? ['Find what the server does before it answers: slow queries, calls to other services, rendering that could be cached.', 'Cache the page, or send its first part before the rest is ready.']
            : ['Link to the page’s final address, so no redirect comes first.', 'Check what a service worker does before it lets the request through.'],
          stake: { metric: 'LCP', ms: a.ttfb },
          evidence: [],
        },
      ];
    },
  },
  {
    rule: 'lcp-load-delay',
    group: 'LCP',
    dev: 'report',
    find({ lcp, resources, start, server }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a?.url || a.loadDelay < 200 || a.loadDelay < lcp.value * 0.3) return [];
      // What the element is says why, more exactly: lazy, a background, or an image not asked for first.
      const element = a.element;
      if (element && (element.lazy || element.background || (element.tag === 'img' && element.priority !== 'high' && !element.preloaded))) return [];
      const resource = resources.find((entry) => entry.url === a.url);
      const began = resource?.start ?? start + a.ttfb + a.loadDelay;
      const before = longest(
        resources.filter((entry) => !entry.dev && entry.url !== a.url && entry.start + entry.duration <= began && entry.start + entry.duration >= began - 150),
        (entry) => entry.start + entry.duration,
      );
      const background = resource?.type === 'css';
      const fix = background
        ? ['Show it with an <img> the HTML has, or preload it: <link rel="preload" as="image" href="…">.']
        : ['Put the image in the HTML the server sends, not in what JavaScript renders later.', 'Give it fetchpriority="high", or preload it with <link rel="preload" as="image">.'];
      if (server === 'next' && !background) fix.unshift('With next/image, give this image priority.');
      return [
        {
          id: `lcp-load-delay:${a.target ?? fileOf(a.url)}`,
          title: 'The LCP image starts loading late',
          why: `${fileOf(a.url)} starts loading ${ms(a.loadDelay)} after the page’s first byte${
            background ? ': it is a CSS background, which the browser finds only once the stylesheet is in' : before ? `, right after ${fileOf(before.url)} finished: the page found it only then` : ''
          }.`,
          fix,
          stake: { metric: 'LCP', ms: a.loadDelay },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
        },
      ];
    },
  },
  {
    rule: 'lcp-load-duration',
    group: 'LCP',
    dev: 'note',
    find({ lcp, resources }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a?.url || a.loadDuration < 300 || a.loadDuration < Math.max(a.ttfb, a.loadDelay, a.renderDelay)) return [];
      const resource = resources.find((entry) => entry.url === a.url);
      const size = resource?.size ?? resource?.transfer;
      return [
        {
          id: `lcp-load-duration:${a.target ?? fileOf(a.url)}`,
          title: 'The LCP image takes long to download',
          why: `${fileOf(a.url)} takes ${ms(a.loadDuration)} to download${size ? `: it is ${kb(size)}` : ''}.`,
          fix: ['Serve it at the size it is shown, as WebP or AVIF.', 'Serve it from a server close to your users, with long caching.'],
          stake: { metric: 'LCP', ms: a.loadDuration },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          caveat: 'Images on a development server are often not optimized yet.',
        },
      ];
    },
  },
  {
    rule: 'lcp-render-delay',
    group: 'LCP',
    dev: 'note',
    find({ lcp, frames, resources, start }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a || a.renderDelay < 200 || a.renderDelay < lcp.value * 0.3) return [];
      const painted = start + lcp.value;
      const ready = painted - a.renderDelay;
      const busy = frames.filter((frame) => frame.start < painted && frame.start + frame.duration > ready);
      const scripts = busy.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts : []));
      const script = longest(scripts, (item) => item.duration);
      const blocking = resources.filter((entry) => entry.renderBlocking && entry.start < painted && entry.start + entry.duration > ready);
      const what = a.url ? 'image' : 'text';
      return [
        {
          id: `lcp-render-delay:${a.target ?? 'lcp'}`,
          title: `The LCP ${what} waits ${ms(a.renderDelay)} to be painted`,
          why: `It ${a.url ? 'has loaded' : 'is in the page'} ${ms(a.renderDelay)} before it is painted${
            busy.length > 0
              ? `: ${plural(busy.length, 'long frame')} keep the page busy then${script ? `, the longest script ${scriptName(script)} (${ms(script.duration)})` : ''}`
              : blocking.length > 0
                ? `: ${fileOf(blocking[0]!.url)} still blocks rendering`
                : ''
          }.`,
          fix:
            busy.length > 0
              ? ['Split or defer the scripts that run while the page loads.', 'Render the element without waiting for other data.']
              : blocking.length > 0
                ? ['Load that file without blocking rendering.']
                : ['Show the element as soon as it can be: avoid hiding it until other things load.'],
          stake: { metric: 'LCP', ms: a.renderDelay },
          evidence: busy.map((frame) => ({ view: 'frames' as const, label: `Long frame at ${ms(frame.start)}`, entry: frame })),
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
          caveat: 'Development builds run scripts slower, so part of this wait is the build.',
        },
      ];
    },
  },
  {
    rule: 'lcp-lazy',
    group: 'LCP',
    dev: 'report',
    find({ lcp, resources, server }) {
      const a = lcp?.attribution;
      if (!lcp || !a?.element?.lazy || (lcp.rating === 'good' && a.loadDelay < 100)) return [];
      const resource = resourceOf(resources, a.url);
      const fix = ['Remove loading="lazy" from it: the browser then asks for it as soon as it reads the tag.', 'Keep loading="lazy" for the images further down the page.'];
      if (server === 'next') fix.unshift('With next/image, give it priority, which drops the lazy loading.');
      return [
        {
          id: `lcp-lazy:${a.target ?? fileOf(a.url ?? 'lcp')}`,
          title: 'The LCP image is lazy-loaded',
          why: `${a.url ? fileOf(a.url) : 'The image'} has loading="lazy": the browser asks for it only once layout shows it in view, ${ms(a.loadDelay)} after the page’s first byte here. It is the largest thing on the first screen.`,
          fix,
          stake: { metric: 'LCP', ms: a.loadDelay },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
        },
      ];
    },
  },
  {
    rule: 'lcp-priority',
    group: 'LCP',
    dev: 'report',
    find({ lcp, resources, start, server }) {
      const a = lcp?.attribution;
      const element = a?.element;
      if (!lcp || lcp.rating === 'good' || !a?.url || element?.tag !== 'img' || element.lazy || element.priority === 'high' || element.preloaded || a.loadDelay < 100) return [];
      const resource = resourceOf(resources, a.url);
      const began = resource?.start ?? start + a.ttfb + a.loadDelay;
      const before = resources.filter((entry) => !entry.dev && entry.url !== a.url && entry.start >= start + a.ttfb && entry.start < began).length;
      const fix = ['Give it fetchpriority="high": the browser then asks for it before other images and scripts.', 'Or preload it in the head: <link rel="preload" as="image" href="…" fetchpriority="high">.'];
      if (server === 'next') fix.unshift('With next/image, give it priority.');
      return [
        {
          id: `lcp-priority:${a.target ?? fileOf(a.url)}`,
          title: 'The LCP image is not asked for first',
          why: `${fileOf(a.url)} starts loading ${ms(a.loadDelay)} after the page’s first byte${before > 0 ? `, after ${plural(before, 'other request')}` : ''}: nothing tells the browser it is the one that matters.`,
          fix,
          stake: { metric: 'LCP', ms: a.loadDelay },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
        },
      ];
    },
  },
  {
    rule: 'lcp-background',
    group: 'LCP',
    dev: 'report',
    find({ lcp, resources }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a?.url || !a.element?.background || a.loadDelay < 200) return [];
      const resource = resourceOf(resources, a.url);
      return [
        {
          id: `lcp-background:${a.target ?? fileOf(a.url)}`,
          title: 'The LCP image is a CSS background',
          why: `${fileOf(a.url)} is the background of ${elementName(a.target)}: the browser finds it only once the styles that set it are in, ${ms(a.loadDelay)} after the page’s first byte.`,
          fix: ['Show it with an <img> in the HTML, with fetchpriority="high".', 'Or preload it in the head: <link rel="preload" as="image" href="…">.'],
          stake: { metric: 'LCP', ms: a.loadDelay },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
        },
      ];
    },
  },
  {
    rule: 'lcp-oversized',
    group: 'LCP',
    dev: 'note',
    find({ lcp, resources, page }) {
      const a = lcp?.attribution;
      const element = a?.element;
      // How many device pixels a CSS pixel is comes with the page's facts.
      if (!lcp || !page || !a?.url || !element?.natural || !element.shown) return [];
      const ratio = screenOf(page);
      const needed = element.shown[0] * element.shown[1] * ratio * ratio;
      if (needed <= 0 || element.natural[0] * element.natural[1] < needed * 4) return [];
      const resource = resourceOf(resources, a.url);
      const bytes = bytesOf(resource);
      const waste = bytes ? bytes * wasted(element.natural, element.shown, ratio) : 0;
      if (waste < 51_200 || (lcp.rating === 'good' && waste < 102_400)) return [];
      return [
        {
          id: `lcp-oversized:${a.target ?? fileOf(a.url)}`,
          title: 'The LCP image is much larger than it is shown',
          why: `${fileOf(a.url)} is ${pixels(element.natural)} pixels, shown at ${pixels(element.shown)}: about ${kb(waste)} of its ${kb(bytes!)} are more pixels than ${screenText(page)} shows.`,
          fix: ['Serve it at the size it is shown (twice that for 2x screens), with srcset and sizes for other screens.', 'As WebP or AVIF it is smaller still.'],
          stake: { metric: 'LCP', bytes: waste },
          evidence: resource ? [{ view: 'resources', label: fileOf(resource.url), entry: resource }] : [],
          ...(a.target && { target: a.target }),
          ...(a.source && { source: a.source }),
          caveat: 'Images on a development server are often not optimized yet.',
        },
      ];
    },
  },
  {
    rule: 'render-blocking',
    group: 'load',
    dev: 'report',
    find({ fcp, lcp, resources, start }) {
      // A first paint that is fast enough, with a fast LCP too, is worth no change.
      if (!fcp || (fcp.rating === 'good' && (!lcp || lcp.rating === 'good'))) return [];
      const painted = start + fcp.value;
      const list = resources.filter((entry) => entry.renderBlocking && !entry.dev && entry.duration >= 50 && entry.start + entry.duration <= painted + 1);
      if (list.length === 0) return [];
      const span = Math.max(...list.map((entry) => entry.start + entry.duration)) - Math.min(...list.map((entry) => entry.start));
      if (span < 100) return [];
      const names = list.map((entry) => fileOf(entry.url));
      return [
        {
          id: 'render-blocking',
          title: `${plural(list.length, 'file')} ${list.length === 1 ? 'blocks' : 'block'} the first paint`,
          why: `The page paints nothing until ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''} ${list.length === 1 ? 'has' : 'have'} loaded: ${ms(span)} before the first paint.`,
          fix: ['Inline the CSS the first screen needs and load the rest later.', 'Give scripts in the head defer or async.'],
          stake: { metric: 'FCP', ms: span },
          evidence: list.map((entry) => ({ view: 'resources' as const, label: fileOf(entry.url), entry })),
        },
      ];
    },
  },
];

/** The interaction INP points at, else the slowest; only one of 200 ms or more is worth a rule. */
function slowInteraction({ interactions, inp }: Facts): PerfInteractionEntry | undefined {
  const chosen = inpInteraction(interactions, inp) ?? longest(interactions, (entry) => entry.duration);
  return chosen && chosen.duration >= 200 ? chosen : undefined;
}

const interactionName = (entry: PerfInteractionEntry) => `${entry.type === 'keydown' || entry.type === 'keyup' ? 'Typing in' : 'Pressing'} ${elementName(entry.target)}`;
const interactionEvidence = (entry: PerfInteractionEntry) => ({ view: 'interactions' as const, label: `${entry.type} at ${ms(entry.start)}`, entry });

const VIRTUALIZE = 'Keep long lists virtualized, so only the rows in view render.';
const NATIVE_LIST = 'Show long lists in a FlatList or FlashList, which render only the rows near the screen.';

/** A rule's words for a page, as an app's. */
const native = (draft: Draft): Draft => ({
  ...draft,
  stake: { ms: draft.stake.ms },
  why: draft.why.replace('to the page at once', 'to the screen at once'),
  fix: draft.fix.map((step) => (step === VIRTUALIZE ? NATIVE_LIST : step)),
});
const STABLE_KIND: Partial<Record<PropChangeKind, string>> = { function: 'a new function', object: 'a new object', children: 'new elements' };

/** How each framework is told to skip a component that has nothing new to show. */
const SKIP: Record<string, (name: string) => string> = {
  Vue: (name) => `Pass each ${name} only what it shows, so its props stay the same and Vue skips it; v-memo does that for a row of plain elements.`,
  Angular: (name) => `Give ${name} changeDetection: ChangeDetectionStrategy.OnPush, so Angular checks it only when an input or a signal it reads changes.`,
};
const RENDER_LESS: Record<string, string> = {
  React: 'Render less: memo components that render again with the same props, and keep long lists virtualized.',
  Vue: 'Render less: keep the props of components that show nothing new the same, and keep long lists virtualized.',
  Angular: 'Render less: components with OnPush change detection, and long lists virtualized.',
};

/** What to do about a component that rendered many times in one interaction, from why its updates rendered. */
function rerenderInsight(entry: PerfInteractionEntry, component: ComponentTotals, commits: number, by: string): Draft {
  const { name, count, self, mounts, why } = component;
  const over = commits > 1 ? `, over ${plural(commits, 'commit')}` : '';
  const base = { id: `rerender:${name}`, stake: { metric: 'INP' as const, ms: self }, evidence: [interactionEvidence(entry)] };
  if (mounts >= count / 2) {
    return {
      ...base,
      title: `${name} mounts ${plural(mounts, 'time')} for one ${entry.type}`,
      why: `${interactionName(entry)} mounts ${name} ${plural(mounts, 'time')}, ${ms(self)} of its own${over}: it adds them all to the page at once.`,
      fix: [VIRTUALIZE, 'Or show a first part, and the rest when it is asked for.'],
    };
  }
  const title = `${name} renders ${plural(count, 'time')} for one ${entry.type}`;
  const head = `${interactionName(entry)} renders ${name} ${plural(count, 'time')}, ${ms(self)} of its own${over}`;
  const main = mainReason(why);
  if (!why || !main || main.count === 0) {
    return {
      ...base,
      title,
      why: `${head}: most of them likely show nothing new.`,
      fix: [SKIP[by]?.(name) ?? `Wrap ${name} in memo, and keep the props it gets the same between renders (useCallback, useMemo).`, VIRTUALIZE],
    };
  }
  const seen = `In ${main.count.toLocaleString('en-US')} of the ${plural(why.sampled, 'update')} Capybara looked at`;
  const memo = (first = 'Wrap') => `${first} ${name} in memo, so it skips renders whose props are the same.`;
  const changed = why.changed ?? [];
  const unstable = changed.filter((prop) => prop.kind !== 'value');
  const makeOnce = (props: typeof changed) => {
    const functions = props.filter((prop) => prop.kind === 'function').map((prop) => prop.name);
    const objects = props.filter((prop) => prop.kind !== 'function').map((prop) => prop.name);
    const ways = [functions.length > 0 && `useCallback for ${functions.join(', ')}`, objects.length > 0 && `useMemo (or a constant outside the component) for ${objects.join(', ')}`];
    return ways.filter(Boolean).join('; ');
  };
  switch (main.reason) {
    case 'parent':
      return {
        ...base,
        title,
        why: `${head}. ${seen}, its props were the same as before: it rendered only because ${why.by ?? 'a component above it'} did.`,
        fix: [memo(), ...(unstable.length > 0 ? [`Its other updates got new functions or objects as props: make them once (${makeOnce(unstable)}), or memo will not skip those.`] : []), VIRTUALIZE],
      };
    case 'props': {
      const values = changed.filter((prop) => prop.kind === 'value');
      // A value that changes in most updates makes them needed; functions and objects may be new but hold the same.
      if (unstable.length === 0 || (values.length > 0 && values[0]!.count >= main.count / 2)) {
        const names = values.map((prop) => prop.name).join(', ');
        return {
          ...base,
          title,
          why: `${head}. ${seen}, its props changed${names ? `: ${names}` : ''}.`,
          fix: [
            `If each ${name} shows only part of what changes, pass it just that (as selected={item.id === selectedId} rather than selectedId), so the others get the same props and memo can skip them.`,
            VIRTUALIZE,
          ],
        };
      }
      return {
        ...base,
        title,
        why: `${head}. ${seen}, it got new functions or objects as props: ${unstable.map((prop) => `${prop.name} (${STABLE_KIND[prop.kind]})`).join(', ')}.`,
        fix: [`Make them once where what they hold does not change: ${makeOnce(unstable)}.`, memo('Then wrap'), VIRTUALIZE],
      };
    }
    case 'state':
      return {
        ...base,
        title,
        why: `${head}. ${seen}, it rendered on its own: a state or a store it reads changed.`,
        fix: [
          `If each ${name} reads a shared store, select only what it shows, and keep the selector from making a new object or array each time (useShallow in Zustand, shallowEqual in React Redux).`,
          VIRTUALIZE,
        ],
      };
    case 'context':
      return {
        ...base,
        title,
        why: `${head}. ${seen}, a context it reads changed.`,
        fix: ['Make the context value with useMemo, so it changes only when what it holds does.', `Split the context, so ${name} reads only the values it uses.`, VIRTUALIZE],
      };
  }
}

const INP_RULES: Rule[] = [
  {
    rule: 'inp-input-delay',
    group: 'INP',
    dev: 'report',
    find(facts) {
      const entry = slowInteraction(facts);
      if (!entry || entry.inputDelay < Math.max(entry.processing, entry.presentation)) return [];
      const busy = facts.frames.filter((frame) => frame.start <= entry.start + entry.inputDelay && frame.start + frame.duration > entry.start - 1);
      const script = longest(
        busy.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts.filter((item) => item.start < entry.start + entry.inputDelay) : [])),
        (item) => item.duration,
      );
      return [
        {
          id: `inp-input-delay:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} waits ${ms(entry.inputDelay)} before its handler runs`,
          why: `The page was busy when it was ${entry.type.startsWith('key') ? 'typed in' : 'pressed'}${script ? `: ${scriptName(script)} was running (${ms(script.duration)})` : ''}.`,
          fix: ['Split long tasks so the browser can handle input between them, e.g. await scheduler.yield() or setTimeout.', 'Defer work that is not needed yet.'],
          stake: { metric: 'INP', ms: entry.inputDelay },
          evidence: [interactionEvidence(entry), ...busy.map((frame) => ({ view: 'frames' as const, label: `Long frame at ${ms(frame.start)}`, entry: frame }))],
          ...(entry.target && { target: entry.target.selector }),
        },
      ];
    },
  },
  {
    rule: 'inp-processing',
    group: 'INP',
    dev: 'report',
    find(facts) {
      const entry = slowInteraction(facts);
      if (!entry || entry.processing < Math.max(entry.inputDelay, entry.presentation)) return [];
      const end = entry.start + entry.duration;
      const commits = facts.commits.filter((commit) => commit.start < end && commit.start + commit.duration > entry.start);
      const rendered = sum(commits.map((commit) => commit.duration));
      const top = longest(
        commits.flatMap((commit) => commit.components),
        (component) => component.self,
      );
      const by = rendererName(commits);
      const handler = entry.target?.handler;
      const who = handler ? `${handler}${entry.target?.component ? ` in ${entry.target.component}` : ''}` : 'Its handlers';
      return [
        {
          id: `inp-processing:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} spends ${ms(entry.processing)} in JavaScript`,
          why: `${who} and what ${handler ? 'it' : 'they'} set off run for ${ms(entry.processing)}${rendered > 0 ? `; ${by} renders for ${ms(rendered)}${top ? `, most of it in ${top.name} (${ms(top.self)})` : ''}` : ''}.`,
          fix: [
            'Do only what the next frame needs in the handler; move the rest after it, e.g. with setTimeout.',
            ...(rendered > 0 ? [RENDER_LESS[by] ?? RENDER_LESS.React!] : []),
          ],
          stake: { metric: 'INP', ms: entry.processing },
          evidence: [interactionEvidence(entry), ...commits.map((commit) => ({ view: 'renders' as const, label: `${frameworkName(commit.framework)} commit at ${ms(commit.start)}`, entry: commit }))],
          ...(entry.target && { target: entry.target.selector }),
          ...(entry.target?.source && { source: entry.target.source }),
          ...(rendered > 0 && !facts.production && { caveat: `${by}’s development build renders several times slower than production.` }),
        },
      ];
    },
  },
  {
    rule: 'inp-presentation',
    group: 'INP',
    dev: 'report',
    find(facts) {
      const entry = slowInteraction(facts);
      if (!entry || entry.presentation < Math.max(entry.inputDelay, entry.processing)) return [];
      const end = entry.start + entry.duration;
      const during = facts.commits.filter((commit) => commit.start < end && commit.start + commit.duration > entry.start);
      const mounts = sum(
        during.flatMap((commit) => commit.components.map((component) => component.mounts ?? 0)),
      );
      return [
        {
          id: `inp-presentation:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} takes ${ms(entry.presentation)} to paint after its handlers`,
          why: `After the handlers, the browser spends ${ms(entry.presentation)} on style, layout and paint${mounts > 0 ? `; ${rendererName(during)} mounted ${plural(mounts, 'component')}` : ''}.`,
          fix: ['Change less of the page at once: show a first part, keep long lists virtualized.', 'Avoid CSS that is costly to lay out and paint on what changes, as large shadows, filters or animated sizes.'],
          stake: { metric: 'INP', ms: entry.presentation },
          evidence: [interactionEvidence(entry)],
          ...(entry.target && { target: entry.target.selector }),
        },
      ];
    },
  },
  {
    rule: 'rerender',
    group: 'INP',
    dev: 'report',
    find({ interactions, commits }) {
      let worst: { entry: PerfInteractionEntry; component: ComponentTotals; commits: number; by: string } | undefined;
      for (const entry of interactions) {
        const end = entry.start + entry.duration;
        const during = commits.filter((commit) => commit.start < end && commit.start + commit.duration > entry.start);
        const component = topComponents(during, Number.POSITIVE_INFINITY).find((totals) => totals.count >= 50 && totals.self >= 20);
        if (component && (!worst || component.self > worst.component.self)) worst = { entry, component, commits: during.length, by: rendererName(during.filter((commit) => commit.components.some((one) => one.name === component.name))) };
      }
      return worst ? [rerenderInsight(worst.entry, worst.component, worst.commits, worst.by)] : [];
    },
  },
];

const FRAME_RULES: Rule[] = [
  {
    rule: 'forced-layout',
    group: 'load',
    dev: 'report',
    find({ frames, interactions }) {
      const forced = frames
        .filter((frame): frame is Extract<PerfFrameEntry, { type: 'loaf' }> => frame.type === 'loaf')
        .map((frame) => ({ frame, time: sum(frame.scripts.map((script) => script.forcedLayout ?? 0)) }))
        .filter((item) => item.time >= 30);
      const worst = longest(forced, (item) => item.time);
      if (!worst) return [];
      const script = longest(worst.frame.scripts, (item) => item.forcedLayout ?? 0)!;
      const during = interactions.some((entry) => worst.frame.start < entry.start + entry.duration && worst.frame.start + worst.frame.duration > entry.start);
      return [
        {
          id: `forced-layout:${scriptName(script)}`,
          title: `${scriptName(script)} makes the browser lay out the page mid-script`,
          why: `It reads sizes or positions after changing the page, so the browser lays the page out right then: ${ms(sum(forced.map((item) => item.time)))} in ${plural(forced.length, 'long frame')}.`,
          fix: ['Read sizes and positions (offsetWidth, getBoundingClientRect) before changing the page, not between changes.', 'Or move the reads to requestAnimationFrame.'],
          stake: { ...(during && { metric: 'INP' as const }), ms: worst.time },
          evidence: forced.map((item) => ({ view: 'frames' as const, label: `Long frame at ${ms(item.frame.start)}`, entry: item.frame })),
        },
      ];
    },
  },
  {
    rule: 'blocking-pause',
    group: 'load',
    dev: 'report',
    find({ frames }) {
      const paused = frames.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts.filter((script) => (script.pause ?? 0) >= 50).map((script) => ({ frame, script })) : []));
      const worst = longest(paused, (item) => item.script.pause ?? 0);
      if (!worst) return [];
      return [
        {
          id: `blocking-pause:${scriptName(worst.script)}`,
          title: `${scriptName(worst.script)} stops the page for ${ms(worst.script.pause!)}`,
          why: 'Something synchronous holds the page: a synchronous XMLHttpRequest, or alert(), confirm() or prompt().',
          fix: ['Use fetch or an asynchronous XMLHttpRequest.', 'Show a <dialog> instead of alert(), confirm() or prompt().'],
          stake: { ms: worst.script.pause! },
          evidence: [{ view: 'frames', label: `Long frame at ${ms(worst.frame.start)}`, entry: worst.frame }],
        },
      ];
    },
  },
  {
    rule: 'long-tasks-load',
    group: 'LCP',
    dev: 'note',
    find({ lcp, frames, start, pageDomain }) {
      if (!lcp || lcp.rating === 'good') return [];
      const painted = start + lcp.value;
      const early = frames.filter((frame) => frame.start < painted && frame.start >= start);
      const blocking = sum(early.map((frame) => (frame.type === 'loaf' ? frame.blocking : Math.max(frame.duration - 50, 0))));
      if (blocking < 200) return [];
      const scripts = early.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts : [])).sort((a, b) => b.duration - a.duration);
      const whose = (script: PerfScript) => {
        const host = script.url ? hostOf(script.url) : undefined;
        if (host && pageDomain && siteOf(host) !== pageDomain) return 'another site';
        return describeScript(script).kind === 'app' ? 'your code' : 'a package';
      };
      const named = scripts.slice(0, 3).map((script) => `${script.url ? fileOf(script.url) : scriptName(script)} ${ms(script.duration)} (${whose(script)})`);
      return [
        {
          id: 'long-tasks-load',
          title: `Scripts keep the page busy for ${ms(blocking)} before the LCP`,
          why: `Long frames before the largest paint block the page for ${ms(blocking)}${named.length > 0 ? `: ${named.join(', ')}` : ''}.`,
          fix: ['Load what the first screen does not need later, with import().', 'Split long start-up work into smaller tasks.'],
          stake: { metric: 'LCP', ms: blocking },
          evidence: early.map((frame) => ({ view: 'frames' as const, label: `Long frame at ${ms(frame.start)}`, entry: frame })),
          caveat: 'A development server serves modules one by one and runs them slower; part of this is the build.',
        },
      ];
    },
  },
  {
    rule: 'third-party',
    group: 'load',
    dev: 'report',
    find({ frames, resources, lcp, start, pageDomain }) {
      if (!pageDomain) return [];
      const painted = lcp ? start + lcp.value : Number.POSITIVE_INFINITY;
      const sites = new Map<string, { script: number; bytes: number }>();
      const add = (url: string | undefined, script: number, bytes: number) => {
        const host = url ? hostOf(url) : undefined;
        if (!host || LOCAL.test(host)) return;
        const site = siteOf(host);
        if (site === pageDomain) return;
        const known = sites.get(site) ?? { script: 0, bytes: 0 };
        sites.set(site, { script: known.script + script, bytes: known.bytes + bytes });
      };
      for (const frame of frames) if (frame.type === 'loaf') for (const script of frame.scripts) add(script.url, script.duration, 0);
      for (const resource of resources) if (resource.start < painted) add(resource.url, 0, resource.transfer ?? 0);
      const heavy = [...sites].filter(([, site]) => site.script >= 250 || site.bytes >= 102_400).sort((a, b) => b[1].script - a[1].script || b[1].bytes - a[1].bytes);
      if (heavy.length === 0) return [];
      const named = heavy.slice(0, 3).map(([site, { script, bytes }]) => `${site}: ${[script > 0 && `${ms(script)} of script`, bytes > 0 && `${kb(bytes)} before the LCP`].filter(Boolean).join(', ')}`);
      return [
        {
          id: 'third-party',
          title: heavy.length === 1 ? `Code from ${heavy[0]![0]} is heavy` : `Code from ${heavy.length} other sites is heavy`,
          why: `${named.join('; ')}.`,
          fix: ['Load it after the page is usable, or only where it is needed.', 'Check whether a lighter version or a facade (a placeholder until it is used) would do.'],
          stake: { ms: Math.max(...heavy.map(([, site]) => site.script)) },
          evidence: [],
        },
      ];
    },
  },
];

const SHIFT_RULES: Rule[] = [
  {
    rule: 'shift-after',
    group: 'CLS',
    dev: 'note',
    find({ shifts, commits, resources }) {
      // Only what happened right before counts: a wider window blames whatever finished loading nearby.
      const SOON = 100;
      const found: Draft[] = [];
      // A shift whose likely cause the page found is told by the rules for those causes.
      for (const shift of [...shifts].filter((entry) => !entry.hadRecentInput && entry.value >= 0.05 && !entry.causes?.length).sort((a, b) => b.value - a.value)) {
        const mounted = commits
          .filter((commit) => commit.start + commit.duration <= shift.start + 1 && commit.start + commit.duration >= shift.start - SOON)
          .flatMap((commit) => commit.components.filter((component) => (component.mounts ?? 0) > 0));
        const loaded = resources.filter(
          (entry) => !entry.dev && /^(?:img|image|css|link)$/.test(entry.type) && entry.start + entry.duration <= shift.start + 1 && entry.start + entry.duration >= shift.start - SOON,
        );
        const component = longest(mounted, (item) => item.self);
        const resource = longest(loaded, (entry) => entry.start + entry.duration);
        if (!component && !resource) continue;
        const moved = shift.sources.map((source) => elementName(source.target)).filter(Boolean)[0] ?? 'part of the page';
        const cause = component ? `${component.name} appears` : `${fileOf(resource!.url)} finishes loading`;
        found.push({
          id: `shift-after:${shift.sources[0]?.target?.selector ?? 'page'}`,
          title: `${moved} moves when ${cause}`,
          why: `At ${ms(shift.start)} ${moved} moves (${shift.value.toFixed(2)}), likely because ${cause} just before.`,
          fix: ['Reserve the space it will take before it appears: min-height, aspect-ratio, or width and height on images.', 'Or put it in the page with the first paint instead of after data loads.'],
          stake: { metric: 'CLS', score: shift.value },
          evidence: [{ view: 'shifts', label: `Shift at ${ms(shift.start)}`, entry: shift }],
          ...(shift.sources[0]?.target && { target: shift.sources[0].target.selector }),
          caveat: 'Hot reload and error overlays also move a page in development.',
        });
        if (found.length >= 2) break;
      }
      return found;
    },
  },
  {
    rule: 'shift-unsized-media',
    group: 'CLS',
    dev: 'report',
    find({ shifts }) {
      const found: Draft[] = [];
      const seen = new Set<string>();
      for (const shift of [...shifts].filter((entry) => !entry.hadRecentInput && entry.value >= 0.05).sort((a, b) => b.value - a.value)) {
        for (const cause of shift.causes ?? []) {
          if (cause.kind !== 'image' && cause.kind !== 'iframe' && cause.kind !== 'video') continue;
          const key = cause.target?.selector ?? (cause.url ? fileOf(cause.url) : cause.kind);
          if (seen.has(key)) continue;
          seen.add(key);
          const name = cause.url ? fileOf(cause.url) : elementName(cause.target);
          const moved = shift.sources.map((source) => elementName(source.target))[0] ?? 'what is below it';
          found.push({
            id: `shift-unsized-media:${key}`,
            title: `The ${cause.kind} ${name} moves the page when it loads`,
            why: `It has no width and height, so it takes its room only once it has loaded: at ${ms(shift.start)} that pushed ${moved} down (${shift.value.toFixed(2)}).`,
            fix: [
              cause.kind === 'image' ? 'Give the <img> width and height attributes, its file’s size: the browser keeps its room from the start.' : `Give the <${cause.kind}> width and height, or a CSS aspect-ratio.`,
              'Or reserve its room with CSS: aspect-ratio, or a min-height on what holds it.',
            ],
            stake: { metric: 'CLS', score: shift.value },
            evidence: [{ view: 'shifts', label: `Shift at ${ms(shift.start)}`, entry: shift }],
            ...(cause.target && { target: cause.target.selector }),
            ...(cause.target?.source && { source: cause.target.source }),
          });
          if (found.length >= 3) return found;
        }
      }
      return found;
    },
  },
  {
    rule: 'shift-font',
    group: 'CLS',
    dev: 'report',
    find({ shifts }) {
      const moved = shifts.filter((entry) => !entry.hadRecentInput && entry.value >= 0.05 && entry.causes?.some((cause) => cause.kind === 'font'));
      const first = moved[0];
      const font = first?.causes?.find((cause) => cause.kind === 'font');
      if (!first || !font) return [];
      const name = font.family ?? (font.url ? fileOf(font.url) : 'a web font');
      const score = sum(moved.map((entry) => entry.value));
      return [
        {
          id: `shift-font:${font.family ?? (font.url ? fileOf(font.url) : 'font')}`,
          title: `The web font ${name} moves the page when it arrives`,
          why: `Text is drawn first in a fallback font, and takes another size when ${name} comes in: at ${ms(first.start)} ${elementName(first.sources[0]?.target)} moved (${score.toFixed(2)} in all).`,
          fix: [
            'Give the fallback font the web font’s size: size-adjust and ascent-override in an @font-face for it (next/font does this for you).',
            'Or use font-display: optional, which keeps the fallback when the font comes late.',
            'Preload the font file so it comes before the first paint: <link rel="preload" as="font" type="font/woff2" crossorigin href="…">.',
          ],
          stake: { metric: 'CLS', score },
          evidence: moved.slice(0, 5).map((entry) => ({ view: 'shifts' as const, label: `Shift at ${ms(entry.start)}`, entry })),
        },
      ];
    },
  },
  {
    rule: 'shift-animation',
    group: 'CLS',
    dev: 'report',
    find({ shifts }) {
      // Each frame of an animation moves the page a little, and the page looks for causes a few times a second: the
      // shifts a frame or a few apart from one it found the animation in are the same run, and add up.
      const sorted = shifts.filter((entry) => !entry.hadRecentInput).sort((a, b) => a.start - b.start);
      const runs = new Map<string, { target?: PerfTarget; property: string; shifts: Set<PerfShiftEntry> }>();
      sorted.forEach((shift, index) => {
        for (const cause of shift.causes ?? []) {
          if (cause.kind !== 'animation' || !cause.property) continue;
          const key = `${cause.target?.selector ?? ''} ${cause.property}`;
          const run = runs.get(key) ?? runs.set(key, { ...(cause.target && { target: cause.target }), property: cause.property, shifts: new Set() }).get(key)!;
          let first = index;
          while (first > 0 && sorted[first]!.start - sorted[first - 1]!.start <= 100) first--;
          let last = index;
          while (last < sorted.length - 1 && sorted[last + 1]!.start - sorted[last]!.start <= 100) last++;
          for (let at = first; at <= last; at++) run.shifts.add(sorted[at]!);
        }
      });
      return [...runs.values()]
        .map((run) => ({ ...run, shifts: [...run.shifts], score: sum([...run.shifts].map((entry) => entry.value)) }))
        .filter((run) => run.score >= 0.05)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .map((run) => ({
          id: `shift-animation:${run.target?.selector ?? run.property}`,
          title: `Animating ${run.property} on ${elementName(run.target)} moves the page`,
          why: `Each frame of the animation lays the page out again and moves what is below it: ${plural(run.shifts.length, 'small shift')}, ${run.score.toFixed(2)} in all.`,
          fix: ['Animate transform instead (translate, scale): it moves pixels, not the layout.', 'Or give the element the room it ends with from the start, and animate inside it.'],
          stake: { metric: 'CLS' as const, score: run.score },
          evidence: run.shifts.slice(0, 5).map((entry) => ({ view: 'shifts' as const, label: `Shift at ${ms(entry.start)}`, entry })),
          ...(run.target && { target: run.target.selector }),
          ...(run.target?.source && { source: run.target.source }),
        }));
    },
  },
];

const PAGE_RULES: Rule[] = [
  {
    rule: 'image-oversized',
    group: 'load',
    dev: 'note',
    find({ page, resources, lcp, server }) {
      if (!page?.images) return [];
      const lcpUrl = lcp?.attribution?.url;
      const ratio = screenOf(page);
      const rows = page.images.flatMap((image) => {
        // The LCP image has its own rule.
        if (image.url === lcpUrl || image.natural[0] * image.natural[1] < image.shown[0] * image.shown[1] * ratio * ratio * 2) return [];
        const resource = resourceOf(resources, image.url);
        const bytes = bytesOf(resource);
        const waste = bytes ? bytes * wasted(image.natural, image.shown, ratio) : 0;
        return resource && waste >= (image.responsive ? 12_288 : 4_096) ? [{ image, resource, waste }] : [];
      });
      const total = sum(rows.map((row) => row.waste));
      if (total < 102_400) return [];
      rows.sort((a, b) => b.waste - a.waste);
      const fix = ['Serve each at the size it is shown (twice that for 2x screens), with srcset and sizes for other screens.', 'As WebP or AVIF they are smaller still.'];
      if (server === 'next') fix.unshift('With next/image, give each the sizes it is shown at, and it serves files that fit.');
      return [
        {
          id: 'image-oversized',
          title: `${plural(rows.length, 'image')} ${rows.length === 1 ? 'is' : 'are'} much larger than shown`,
          why: `${rows
            .slice(0, 3)
            .map(({ image }) => `${fileOf(image.url)} is ${pixels(image.natural)}, shown at ${pixels(image.shown)}`)
            .join('; ')}${rows.length > 3 ? `; and ${rows.length - 3} more` : ''}: about ${kb(total)} more pixels than ${screenText(page)} shows.`,
          fix,
          stake: { bytes: total },
          evidence: rows.map(({ resource }) => ({ view: 'resources' as const, label: fileOf(resource.url), entry: resource })),
          ...(rows[0]!.image.target && { target: rows[0]!.image.target.selector }),
          ...(rows[0]!.image.target?.source && { source: rows[0]!.image.target.source }),
          caveat: 'Images on a development server are often not optimized yet.',
        },
      ];
    },
  },
  {
    rule: 'offscreen-eager',
    group: 'LCP',
    dev: 'report',
    find({ page, resources, lcp, start }) {
      if (!page?.images) return [];
      const painted = lcp ? start + lcp.value : Number.POSITIVE_INFINITY;
      const rows = page.images.flatMap((image) => {
        if (!image.offscreen || image.lazy) return [];
        const resource = resourceOf(resources, image.url);
        // Loading with the first screen, before the LCP was painted.
        const bytes = resource && resource.start < painted ? bytesOf(resource) : undefined;
        return resource && bytes ? [{ image, resource, bytes }] : [];
      });
      const total = sum(rows.map((row) => row.bytes));
      if (total < 102_400) return [];
      return [
        {
          id: 'offscreen-eager',
          title: `${plural(rows.length, 'image')} far down the page ${rows.length === 1 ? 'loads' : 'load'} with the first screen`,
          why: `${rows
            .slice(0, 3)
            .map(({ image }) => fileOf(image.url))
            .join(', ')}${rows.length > 3 ? ` and ${rows.length - 3} more` : ''} (${kb(total)}) load before ${lcp ? 'the LCP was painted' : 'they are needed'}, though they are far below the first screen.`,
          fix: ['Give them loading="lazy": the browser then asks for each as it comes near the screen.'],
          stake: { metric: 'LCP', bytes: total },
          evidence: rows.map(({ resource }) => ({ view: 'resources' as const, label: fileOf(resource.url), entry: resource })),
          ...(rows[0]!.image.target && { target: rows[0]!.image.target.selector }),
          ...(rows[0]!.image.target?.source && { source: rows[0]!.image.target.source }),
        },
      ];
    },
  },
  {
    rule: 'font-display',
    group: 'LCP',
    dev: 'report',
    find({ page, resources, fcp, start }) {
      const hidden = (page?.fonts ?? []).filter((font) => /^(?:auto|block|fallback)$/.test(font.display) && font.status === 'loaded');
      if (hidden.length === 0 || !fcp) return [];
      const painted = start + fcp.value;
      const files = resources.filter((entry) => resourceGroup(entry) === 'font' && entry.start + entry.duration > painted);
      if (files.length === 0) return [];
      // `fallback` hides text for 100 ms at most, `auto` and `block` for up to 3 s.
      const most = hidden.some((font) => font.display !== 'fallback') ? 3_000 : 100;
      const late = Math.min(most, Math.max(...files.map((entry) => entry.start + entry.duration)) - painted);
      if (late < 100) return [];
      const families = [...new Set(hidden.map((font) => font.family))];
      return [
        {
          id: 'font-display',
          title: 'Text stays invisible while web fonts load',
          why: `${families.slice(0, 3).join(', ')}${families.length > 3 ? ` and ${families.length - 3} more` : ''} ${families.length === 1 ? 'uses' : 'use'} font-display: ${hidden[0]!.display}, so the browser hides the text in ${families.length === 1 ? 'it' : 'them'} until the font is in: up to ${ms(late)} after the first paint here.`,
          fix: ['Use font-display: swap (or optional) in their @font-face: text shows at once in a fallback font.', 'For Google Fonts, add &display=swap to the stylesheet’s address.'],
          stake: { metric: 'LCP', ms: late },
          evidence: files.map((entry) => ({ view: 'resources' as const, label: fileOf(entry.url), entry })),
        },
      ];
    },
  },
  {
    rule: 'viewport',
    group: 'INP',
    dev: 'report',
    find({ page }) {
      if (!page?.touch) return [];
      const content = page.viewport;
      if (content !== null && /(?:^|[\s,])(?:width|initial-scale)\s*=/.test(content)) return [];
      return [
        {
          id: 'viewport',
          title: 'The page has no viewport tag for phones',
          why:
            content === null
              ? 'Without <meta name="viewport">, a phone lays the page out 980 px wide and zooms it out: text is tiny, and the page has to be zoomed to be used.'
              : `Its viewport tag (${content}) gives neither width nor initial-scale, so a phone lays it out as for a desktop.`,
          fix: ['Put <meta name="viewport" content="width=device-width, initial-scale=1"> in the page’s head.'],
          stake: { metric: 'INP' },
          evidence: [],
        },
      ];
    },
  },
  {
    rule: 'dom-size',
    group: 'INP',
    dev: 'report',
    find({ page, frames }) {
      if (!page || page.elements <= 1_400) return [];
      const rendering = (frame: PerfFrameEntry) => (frame.type === 'loaf' && frame.styleStart !== undefined ? frame.start + frame.duration - frame.styleStart : 0);
      // Measured on the computer the page is developed on, which lays a page out several times faster than a phone.
      const heavy = frames.filter((frame) => rendering(frame) >= 25);
      const worst = longest(heavy, rendering);
      if (!worst) return [];
      return [
        {
          id: 'dom-size',
          title: `The page has ${plural(page.elements, 'element')}`,
          why: `Style and layout take longer the more elements there are: a frame at ${ms(worst.start)} spent ${ms(rendering(worst))} on them here${heavy.length > 1 ? `, ${plural(heavy.length - 1, 'other frame')} 25 ms or more` : ''}, and a slower phone takes several times as long.`,
          fix: ['Render long lists in windows (TanStack Virtual, react-window), so only the rows in view are elements.', 'Or let the browser skip what is off screen: content-visibility: auto on sections below the first screen.'],
          stake: { metric: 'INP', ms: rendering(worst) },
          evidence: heavy.slice(0, 5).map((frame) => ({ view: 'frames' as const, label: `Long frame at ${ms(frame.start)}`, entry: frame })),
        },
      ];
    },
  },
  {
    rule: 'bfcache-blocked',
    group: 'load',
    dev: 'report',
    find({ navigation, navigations, production }) {
      const back = [navigation, ...[...navigations].reverse()].find((known) => known?.type === 'back-forward' && known.notRestored?.length);
      if (!back) return [];
      // A dev server's hot reload keeps a WebSocket open: on a development build that says nothing about the app.
      const reasons = back.notRestored!.filter((reason) => production || !/websocket/i.test(reason));
      // The browser hides some reasons from the page (another site's frame, its own): nothing to act on.
      const named = reasons.filter((reason) => reason !== 'masked');
      if (named.length === 0) return [];
      const fix = [...new Set(named.map((reason) => BFCACHE_FIX[reason] ?? 'Each reason names what kept the page out: close or remove it when the page is hidden (pagehide).'))];
      if (named.includes('websocket-used-with-ccns')) {
        fix.push('Capybara’s own connection is a WebSocket too: on a page sent with no-store it counts. Check going back without Capybara before changing the page for it.');
      }
      return [
        {
          id: 'bfcache-blocked',
          title: 'Going back reloads the page instead of restoring it',
          why: `The browser did not keep the page in its back/forward cache, so going back to it loads it all again: ${named.slice(0, 5).join(', ')}${named.length < reasons.length ? ', and reasons it keeps hidden' : ''}.`,
          fix,
          stake: { metric: 'LCP', ...(back.metrics.LCP && { ms: back.metrics.LCP.value }) },
          evidence: [],
        },
      ];
    },
  },
];

/** What to do about each reason a browser gives for not restoring a page from the back/forward cache. */
const BFCACHE_FIX: Record<string, string> = {
  'unload-listener': 'Remove unload handlers, the page’s and its scripts’: use pagehide or visibilitychange instead.',
  // With no-store, a page that used a WebSocket is not kept even when the socket is closed before it is hidden.
  'response-cache-control-no-store': 'Send the page without Cache-Control: no-store, unless it must never be kept.',
  'websocket-used-with-ccns': 'Send the page without Cache-Control: no-store, unless it must never be kept.',
  websocket: 'Close WebSockets on pagehide and open them again on pageshow.',
  'broadcastchannel-message': 'Close BroadcastChannels on pagehide.',
};

const STATIC = /^(?:script|css|link|img|image)$/;
const TEXT = /\.(?:m?js|css|json|html?|svg|txt|xml)(?:[?#]|$)/i;

const NETWORK_RULES: Rule[] = [
  {
    rule: 'preconnect',
    group: 'load',
    dev: 'report',
    find({ resources, lcp, start, pageOrigin }) {
      if (lcp?.rating === 'good') return [];
      const painted = lcp ? start + lcp.value : Number.POSITIVE_INFINITY;
      const origins = new Map<string, number>();
      for (const entry of resources) {
        const origin = originOf(entry.url);
        if (!origin || origin === pageOrigin || entry.start >= painted) continue;
        const connecting = (entry.dns ?? 0) + (entry.connect ?? 0);
        if (connecting >= 50) origins.set(origin, Math.max(origins.get(origin) ?? 0, connecting));
      }
      const slow = [...origins].sort((a, b) => b[1] - a[1]).slice(0, 4);
      if (slow.length === 0) return [];
      return [
        {
          id: 'preconnect',
          title: slow.length === 1 ? `Connect to ${hostOf(slow[0]![0])} earlier` : `Connect to ${slow.length} servers earlier`,
          why: `${slow.map(([origin, time]) => `${hostOf(origin)} spends ${ms(time)}`).join(', ')} on DNS and connecting before the first request to it is sent.`,
          fix: slow.map(([origin]) => `Add <link rel="preconnect" href="${origin}"> to the page’s head.`),
          stake: { metric: 'LCP', ms: slow[0]![1] },
          evidence: [],
        },
      ];
    },
  },
  {
    rule: 'http1',
    group: 'load',
    dev: 'report',
    find({ resources, pageOrigin, production }) {
      const counts = new Map<string, number>();
      for (const entry of resources) {
        const origin = originOf(entry.url);
        const host = hostOf(entry.url);
        if (!origin || !host || LOCAL.test(host) || (!production && origin === pageOrigin)) continue;
        if (entry.dev || !STATIC.test(entry.type) || !entry.protocol?.startsWith('http/1')) continue;
        counts.set(origin, (counts.get(origin) ?? 0) + 1);
      }
      return [...counts]
        .filter(([, n]) => n >= 6)
        .slice(0, 2)
        .map(([origin, n]) => ({
          id: `http1:${origin}`,
          title: `${hostOf(origin)} serves ${n} files over HTTP/1.1`,
          why: 'Over HTTP/1.1 a browser fetches only a few files at a time from one server; HTTP/2 and HTTP/3 send them together.',
          fix: ['Turn on HTTP/2 or HTTP/3 on that server or its CDN.'],
          stake: {},
          evidence: [],
        }));
    },
  },
  {
    rule: 'uncompressed',
    group: 'load',
    dev: 'report',
    find({ resources, pageOrigin, production }) {
      const list = resources.filter((entry) => {
        if (entry.dev || !entry.size) return false;
        // The browser says how a file came where it can; elsewhere a transfer as large as the file tells.
        const plain = entry.encoding !== undefined ? entry.encoding === '' || entry.encoding === 'identity' : Boolean(entry.transfer && entry.transfer >= entry.size);
        if (!plain) return false;
        const host = hostOf(entry.url);
        if (!host || LOCAL.test(host) || (!production && originOf(entry.url) === pageOrigin)) return false;
        // By the file, not by what loaded it: CSS loads fonts and images too, which come compressed already.
        const group = resourceGroup(entry);
        if (group === 'font' || group === 'image') return false;
        return TEXT.test(entry.url) || group === 'script' || group === 'style';
      });
      // How much smaller gzip makes each kind of text, as Lighthouse estimates it.
      const saving = (entry: PerfResourceEntry) => entry.size! * (/\.css(?:[?#]|$)/i.test(entry.url) || entry.type === 'css' ? 0.8 : /\.m?js(?:[?#]|$)/i.test(entry.url) || entry.type === 'script' ? 0.67 : 0.5);
      const worth = list.filter((entry) => saving(entry) >= 1_400 && (saving(entry) >= 20_480 || saving(entry) / entry.size! >= 0.1));
      if (worth.length === 0) return [];
      const total = sum(worth.map(saving));
      return [
        {
          id: 'uncompressed',
          title: `${plural(worth.length, 'text file')} ${worth.length === 1 ? 'comes' : 'come'} uncompressed`,
          why: `${worth.slice(0, 3).map((entry) => `${fileOf(entry.url)} (${kb(entry.size!)})`).join(', ')}${worth.length > 3 ? ` and ${worth.length - 3} more` : ''} arrive as they are; compressed they would be about ${kb(total)} smaller.`,
          fix: ['Turn on gzip or Brotli on the server or CDN that sends them.'],
          stake: { bytes: total },
          evidence: worth.map((entry) => ({ view: 'resources' as const, label: fileOf(entry.url), entry })),
        },
      ];
    },
  },
  {
    rule: 'duplicate-requests',
    group: 'load',
    dev: 'skip',
    find({ resources }) {
      const byUrl = new Map<string, PerfResourceEntry[]>();
      for (const entry of resources) {
        if (entry.dev || !entry.transfer || entry.url.startsWith('data:')) continue;
        byUrl.set(entry.url, [...(byUrl.get(entry.url) ?? []), entry]);
      }
      const twice = [...byUrl].filter(([, list]) => list.length >= 2).sort((a, b) => b[1].length - a[1].length);
      if (twice.length === 0) return [];
      return [
        {
          id: 'duplicate-requests',
          title: `${plural(twice.length, 'request')} ${twice.length === 1 ? 'is' : 'are'} made more than once`,
          why: `${twice.slice(0, 3).map(([url, list]) => `${fileOf(url)} ${list.length} times`).join(', ')}, each time over the network.`,
          fix: ['Share one request between the components that need it (a cache such as TanStack Query or SWR), or let the browser cache it.'],
          stake: { ms: sum(twice.flatMap(([, list]) => list.slice(1).map((entry) => entry.duration))) },
          evidence: twice.flatMap(([, list]) => list.map((entry) => ({ view: 'resources' as const, label: fileOf(entry.url), entry }))),
        },
      ];
    },
  },
  {
    rule: 'unused-code',
    group: 'load',
    // Before a build minifies it and drops what nothing imports, most of a page's code is unused.
    dev: 'skip',
    find({ coverage }) {
      const { js, files } = coverage?.coverage ?? {};
      if (!coverage || !js || !files) return [];
      const unused = js.total - js.used;
      if (unused < 150 * 1_024 || unused < js.total * 0.3) return [];
      const most = files.filter((file) => file.kind === 'js').slice(0, 4);
      const own = most.some((file) => !file.package);
      const packages = [...new Set(most.flatMap((file) => file.package ?? []))].slice(0, 3);
      return [
        {
          id: 'unused-code',
          title: `${kb(unused)} of JavaScript loaded and not used`,
          why: `While it was recorded the page ran ${kb(js.used)} of its ${kb(js.total)} of code. The most unused: ${most.map((file) => `${file.file.split('/').pop()} ${kb(file.total - file.used)}`).join(', ')}.`,
          fix: [
            ...(own ? ['Load what the first screen does not need with a dynamic import(): a route, a dialog, an editor, as it is opened.'] : []),
            ...(packages.length > 0 ? [`Import only the parts used of ${packages.join(', ')}, or something smaller that does the same.`] : []),
          ],
          stake: { bytes: unused },
          evidence: [{ view: 'recordings', label: 'coverage', entry: coverage }],
          caveat: 'Sizes are before compression. Code a later click needs counts as unused, unless that was done while it recorded.',
        },
      ];
    },
  },
  {
    rule: 'page-weight',
    group: 'load',
    dev: 'skip',
    find({ resources, navigation }) {
      const loaded = resources.filter((entry) => !entry.dev);
      const total = sum(loaded.map((entry) => entry.transfer ?? 0)) + (navigation?.timing?.transferSize ?? 0);
      if (total < 2_731_000) return [];
      const heaviest = [...loaded].sort((a, b) => (b.transfer ?? 0) - (a.transfer ?? 0)).slice(0, 5);
      return [
        {
          id: 'page-weight',
          title: `The page loads ${kb(total)}`,
          why: `The heaviest: ${heaviest.map((entry) => `${fileOf(entry.url)} ${kb(entry.transfer ?? 0)}`).join(', ')}.`,
          fix: ['Load what the first screen does not need later, and serve images at the size they are shown.'],
          stake: { bytes: total },
          evidence: heaviest.map((entry) => ({ view: 'resources' as const, label: fileOf(entry.url), entry })),
        },
      ];
    },
  },
];

const SKIA_COSTS = 'Blurs, large shadows, clips with soft edges and opacity over big areas cost the raster thread most: shrink them, or draw them once and keep the picture (RepaintBoundary, a pre-blurred image).';

const PRESS_RULES: Rule[] = [
  {
    rule: 'press-input-delay',
    group: 'press',
    dev: 'report',
    find({ interactions, frames }) {
      const entry = longest(interactions, (one) => one.inputDelay);
      if (!entry || entry.inputDelay < 100) return [];
      const busy = frames.filter((frame) => frame.start <= entry.start + entry.inputDelay && frame.start + frame.duration > entry.start - 1);
      // An app that did nothing for a while takes a moment to wake, which is not the app's code.
      if (busy.length === 0) return [];
      return [
        {
          id: `press-input-delay:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} waits ${ms(entry.inputDelay)} before its handler runs`,
          why: `The JavaScript thread was busy when it was pressed: a task of ${ms(busy[0]!.duration)} was running.`,
          fix: ['Split long work so that touches get their turn between the parts, e.g. await new Promise((done) => setTimeout(done)).', 'Move work that needs no answer now out of the way: InteractionManager.runAfterInteractions, or a worklet or native module for heavy computing.'],
          stake: { ms: entry.inputDelay },
          evidence: [interactionEvidence(entry), ...busy.map((frame) => ({ view: 'frames' as const, label: `Long task at ${ms(frame.start)}`, entry: frame }))],
        },
      ];
    },
  },
  {
    rule: 'press-processing',
    group: 'press',
    dev: 'report',
    find({ interactions }) {
      const entry = longest(interactions, (one) => one.processing);
      // What it shows after can take longer still, and has a rule of its own.
      if (!entry || entry.processing < 100 || entry.duration < 200) return [];
      const handler = entry.target?.handler;
      return [
        {
          id: `press-processing:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} spends ${ms(entry.processing)} in its handler`,
          why: `${handler ? `${handler}${entry.target?.component ? ` in ${entry.target.component}` : ''}` : 'Its handler'} keeps the JavaScript thread for ${ms(entry.processing)}: nothing else the app does in JavaScript, another touch included, runs meanwhile.`,
          fix: ['Do only what the next screen needs in the handler, and the rest after it, e.g. with setTimeout.', 'Show the answer to the press first (a pressed state, a spinner), then compute.'],
          stake: { ms: entry.processing },
          evidence: [interactionEvidence(entry)],
          ...(entry.target?.source && { source: entry.target.source }),
        },
      ];
    },
  },
  {
    rule: 'press-mount',
    group: 'press',
    dev: 'report',
    find(facts) {
      const entry = longest(facts.interactions, (one) => one.presentation);
      if (!entry || entry.presentation < 100) return [];
      const from = entry.start + entry.inputDelay + entry.processing;
      const commits = facts.commits.filter((commit) => commit.start < entry.start + entry.duration && commit.start + commit.duration > entry.start);
      const rendered = sum(commits.map((commit) => commit.duration));
      const top = topComponents(commits, 1)[0];
      const mounts = sum(commits.flatMap((commit) => commit.components.map((component) => component.mounts ?? 0)));
      return [
        {
          id: `press-mount:${entry.target?.selector ?? entry.type}`,
          title: `What ${interactionName(entry).replace(/^P/, 'p')} shows takes ${ms(entry.presentation)} after the handler`,
          why: `From ${ms(from)}, React renders and the native views are laid out and mounted${rendered > 0 ? `: ${ms(rendered)} of it is rendering${top ? `, most in ${top.name} (${ms(top.self)})` : ''}${mounts > 0 ? `, and ${plural(mounts, 'component')} mounted` : ''}` : ''}.`,
          fix: [NATIVE_LIST, 'Show the first part at once and the rest after, and memo components whose props stay the same.'],
          stake: { ms: entry.presentation },
          evidence: [interactionEvidence(entry), ...commits.map((commit) => ({ view: 'renders' as const, label: `React commit at ${ms(commit.start)}`, entry: commit }))],
          ...(rendered > 0 && !facts.production && { caveat: 'React’s development build renders several times slower than production.' }),
        },
      ];
    },
  },
  {
    rule: 'startup',
    group: 'start',
    dev: 'skip',
    find({ navigation }) {
      const startup = navigation?.startup;
      const script = startup?.ran !== undefined ? startup.ran - startup.bundle : 0;
      if (script < 500) return [];
      return [
        {
          id: 'startup',
          title: `The app’s JavaScript takes ${ms(script)} to start`,
          why: `Its modules run one after another before the first screen${startup?.render !== undefined ? `, which React commits at ${ms(startup.render)}` : ''}.`,
          fix: ['Load what the first screen does not need later: inline requires, React.lazy, or a require() where it is used.', 'Look for modules that do work as they load, such as large tables or SDKs that start themselves.'],
          stake: { ms: script },
          evidence: [],
        },
      ];
    },
  },
];

const FIRST_FRAMES_MS = 1_500;

const JANK_RULES: Rule[] = (['build', 'raster'] as const).map((part) => ({
  rule: `jank-${part}` as const,
  group: 'frames',
  dev: 'note',
  find({ frames }) {
    // The first frames of any app are slow: fonts and shaders are loaded for them.
    const late = frames.flatMap((frame) => (frame.type === 'flutter' && frame.start >= FIRST_FRAMES_MS && frame[part] > frame.budget && frame[part] >= (part === 'build' ? frame.raster : frame.build) ? [frame] : []));
    const worst = longest(late, (frame) => frame[part]);
    // One slow frame is a stutter nobody finds again; an animation drops several.
    if (!worst || (late.length < 3 && worst[part] < worst.budget * 4)) return [];
    const over = `${plural(late.length, 'frame')} took longer than the ${Number(worst.budget.toFixed(1))} ms the display gives one`;
    return [
      {
        id: `jank-${part}`,
        title: part === 'build' ? `Building widgets makes frames late, up to ${ms(worst.build)}` : `Drawing makes frames late, up to ${ms(worst.raster)}`,
        why:
          part === 'build'
            ? `${over}, most of it in Dart on the UI thread: building and laying out widgets, or other work done there.`
            : `${over}, most of it on the raster thread, which draws what the widgets painted.`,
        fix:
          part === 'build'
            ? ['Keep setState low in the tree, mark widgets const, and build long lists with ListView.builder.', 'Move heavy computing out of build, to an isolate (compute, Isolate.run) or to before it is needed.']
            : [SKIA_COSTS],
        stake: { ms: sum(late.map(frameBlocking)) },
        evidence: late.slice(0, 5).map((frame) => ({ view: 'frames' as const, label: `Frame at ${ms(frame.start)}`, entry: frame })),
        caveat: 'A debug build of Flutter is much slower than what people get: check with flutter run --profile.',
      },
    ];
  },
}));

const NATIVE_RULES: Record<'react-native' | 'flutter', readonly Rule[]> = {
  'react-native': [...PRESS_RULES, ...INP_RULES.filter((rule) => rule.rule === 'rerender')],
  flutter: JANK_RULES,
};

const RULES: readonly Rule[] = [...LCP_RULES, ...INP_RULES, ...FRAME_RULES, ...SHIFT_RULES, ...PAGE_RULES, ...NETWORK_RULES];

const DEV_CAVEAT = 'Measured on a development build, which runs slower than production.';

/** How bad the metric a stake is about is: poor first, then needs improvement. */
function urgency(insight: PerfInsight, navigation: PerfNavigationView | undefined): number {
  const metric = insight.stake.metric;
  const rating = metric ? navigation?.metrics[metric]?.rating : undefined;
  return rating === 'poor' ? 3 : rating === 'needs-improvement' ? 2 : rating === 'good' ? 0 : 1;
}

/** What a stake weighs against the metric's own threshold: 300 ms is a lot of INP and little of LCP. */
function weight(insight: PerfInsight): number {
  const { metric, ms: time, score, bytes } = insight.stake;
  if (score !== undefined) return score / METRIC_THRESHOLDS.CLS[0];
  if (time !== undefined) return time / (metric ? METRIC_THRESHOLDS[metric][0] : 1_000);
  if (bytes !== undefined) return bytes / 1_048_576;
  return 0;
}

/**
 * What to fix in what a page measured, the most at stake first: rules about a Web Vital that is poor, then one that
 * needs improvement, then the rest, each by what it costs against that metric's threshold. On a development build
 * rules whose numbers would only describe the dev server are left out, and the rest say what to keep in mind.
 */
export function perfInsights(input: PerfInsightsInput): PerfInsights {
  const { slice, navigation, production } = input;
  const own = navigation && slice.navigations.includes(navigation) ? navigation : undefined;
  const of = <T extends { start: number }>(list: T[]) => (own ? inNavigation(slice, list, own) : list);
  const pageOrigin = input.pageUrl ? originOf(input.pageUrl) : undefined;
  const pageHost = input.pageUrl ? hostOf(input.pageUrl) : undefined;
  const metrics = navigation?.metrics ?? {};
  const server = devServerOf(slice.resources);
  const coverage = slice.recordings.filter((one) => one.coverage && one.reload).at(-1);
  const facts: Facts = {
    navigation,
    navigations: slice.navigations,
    ...(navigation?.page && { page: navigation.page }),
    start: navigation?.start ?? 0,
    resources: of(slice.resources),
    frames: of(slice.frames),
    shifts: of(slice.shifts),
    interactions: of(slice.interactions),
    commits: of(slice.commits),
    ...(coverage && { coverage }),
    production,
    ...(pageOrigin && { pageOrigin }),
    ...(pageHost && { pageDomain: siteOf(pageHost) }),
    ...(server && { server }),
    ...(metrics.LCP && { lcp: metrics.LCP }),
    ...(metrics.INP && { inp: metrics.INP }),
    ...(metrics.FCP && { fcp: metrics.FCP }),
    ...(metrics.TTFB && { ttfb: metrics.TTFB }),
  };
  const insights: PerfInsight[] = [];
  const skipped: PerfInsightRule[] = [];
  for (const rule of input.app ? NATIVE_RULES[input.app] : RULES) {
    if (!production && rule.dev === 'skip') {
      // Nothing was left out where nobody recorded it.
      if (rule.rule !== 'unused-code' || coverage) skipped.push(rule.rule);
      continue;
    }
    for (const draft of rule.find(facts)) {
      const insight: PerfInsight = { ...(input.app ? native(draft) : draft), rule: rule.rule, group: rule.group };
      if (input.app && insight.group === 'INP') insight.group = 'press';
      // What a caveat warns of is the development build.
      if (production) delete insight.caveat;
      else if (rule.dev === 'note') insight.caveat ??= DEV_CAVEAT;
      insights.push(insight);
    }
  }
  insights.sort((a, b) => urgency(b, navigation) - urgency(a, navigation) || weight(b) - weight(a));
  return { insights, skipped };
}

/** The Web Vital a rule is about, which has to be measured again before an insight gone since a baseline counts as fixed. */
export const PERF_INSIGHT_METRIC: Record<PerfInsightRule, PerfMetricName | undefined> = {
  // An app has no Web Vitals: what was pressed has to be pressed again (`pressedAgain`).
  'press-input-delay': undefined,
  'press-processing': undefined,
  'press-mount': undefined,
  startup: undefined,
  'jank-build': undefined,
  'jank-raster': undefined,
  'lcp-server': 'LCP',
  'lcp-load-delay': 'LCP',
  'lcp-load-duration': 'LCP',
  'lcp-render-delay': 'LCP',
  'lcp-lazy': 'LCP',
  'lcp-priority': 'LCP',
  'lcp-background': 'LCP',
  'lcp-oversized': 'LCP',
  'render-blocking': 'FCP',
  'inp-input-delay': 'INP',
  'inp-processing': 'INP',
  'inp-presentation': 'INP',
  'forced-layout': 'LCP',
  'blocking-pause': 'LCP',
  'long-tasks-load': 'LCP',
  'third-party': 'LCP',
  rerender: 'INP',
  'shift-after': 'CLS',
  'shift-unsized-media': 'CLS',
  'shift-font': 'CLS',
  'shift-animation': 'CLS',
  'image-oversized': 'LCP',
  'offscreen-eager': 'LCP',
  'font-display': 'LCP',
  viewport: 'INP',
  'dom-size': 'INP',
  'bfcache-blocked': 'LCP',
  preconnect: 'LCP',
  http1: 'LCP',
  uncompressed: 'LCP',
  'duplicate-requests': 'LCP',
  'unused-code': 'LCP',
  'page-weight': 'LCP',
};

/** What each rule looks for, as a list of rules left out names them. */
export const PERF_INSIGHT_NAMES: Record<PerfInsightRule, string> = {
  'lcp-server': 'a slow server',
  'lcp-load-delay': 'an LCP image found late',
  'lcp-load-duration': 'an LCP image slow to download',
  'lcp-render-delay': 'an LCP element painted late',
  'lcp-lazy': 'a lazy-loaded LCP image',
  'lcp-priority': 'an LCP image not asked for first',
  'lcp-background': 'an LCP image in CSS',
  'lcp-oversized': 'an LCP image larger than shown',
  'render-blocking': 'files that block the first paint',
  'inp-input-delay': 'a page busy when pressed',
  'inp-processing': 'slow handlers',
  'inp-presentation': 'a slow paint after handlers',
  'forced-layout': 'layout forced mid-script',
  'blocking-pause': 'synchronous pauses',
  'long-tasks-load': 'long tasks before the LCP',
  'third-party': 'heavy code from other sites',
  rerender: 'needless renders',
  'shift-after': 'what moved the page',
  'shift-unsized-media': 'images with no size',
  'shift-font': 'web fonts that move text',
  'shift-animation': 'animations that move the page',
  'image-oversized': 'images larger than shown',
  'offscreen-eager': 'images loaded before they are needed',
  'font-display': 'text hidden while fonts load',
  viewport: 'a missing viewport tag',
  'dom-size': 'a large page',
  'bfcache-blocked': 'a page the back/forward cache cannot keep',
  preconnect: 'late connections',
  http1: 'HTTP/1.1',
  uncompressed: 'text sent uncompressed',
  'duplicate-requests': 'requests made twice',
  'unused-code': 'code loaded and not used',
  'page-weight': 'page weight',
  'press-input-delay': 'an app busy when pressed',
  'press-processing': 'slow handlers',
  'press-mount': 'slow screens after a press',
  startup: 'a slow start',
  'jank-build': 'widgets slow to build',
  'jank-raster': 'frames slow to draw',
};

/** The rule an insight's id names. */
export function insightRule(id: string): PerfInsightRule | undefined {
  const rule = id.split(':')[0] as PerfInsightRule;
  return rule in PERF_INSIGHT_METRIC ? rule : undefined;
}

/** Whether what an app's insight was about was pressed again since, which makes its being gone say something. */
export function pressedAgain(slice: Pick<PerfSlice, 'presses' | 'interactions'>, id: string): boolean {
  const selector = id.slice(id.indexOf(':') + 1);
  return [...slice.presses, ...slice.interactions].some((entry) => entry.target?.selector === selector);
}

/** Insights of a baseline that are gone now, by id. */
export function resolvedInsights(before: readonly string[] | undefined, now: readonly PerfInsight[]): string[] {
  if (!before) return [];
  const present = new Set(now.map((insight) => insight.id));
  return before.filter((id) => !present.has(id));
}
