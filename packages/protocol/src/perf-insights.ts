import type { CodePlace, PerfMetricName, PerfScript, PerfTarget } from './index.js';
import type {
  PerfCommitEntry,
  PerfFrameEntry,
  PerfInteractionEntry,
  PerfMetricEntry,
  PerfNavigationView,
  PerfResourceEntry,
  PerfShiftEntry,
  PerfSlice,
} from './perf-model.js';
import { describeScript, inNavigation, inpInteraction, METRIC_THRESHOLDS } from './perf-model.js';
import { resourceGroup } from './perf-timeline.js';

// What to fix, worked out from what the page measured: rules that the UI and `capybara mcp` both read. Each names
// the element, file or code it is about and the time it costs now; none estimates a score.

export type PerfInsightRule =
  | 'lcp-server'
  | 'lcp-load-delay'
  | 'lcp-load-duration'
  | 'lcp-render-delay'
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
  | 'preconnect'
  | 'http1'
  | 'uncompressed'
  | 'duplicate-requests'
  | 'page-weight';

export type PerfInsightGroup = 'LCP' | 'INP' | 'CLS' | 'load';

export type PerfInsightEvidence =
  | { view: 'interactions'; label: string; entry: PerfInteractionEntry }
  | { view: 'frames'; label: string; entry: PerfFrameEntry }
  | { view: 'shifts'; label: string; entry: PerfShiftEntry }
  | { view: 'resources'; label: string; entry: PerfResourceEntry }
  | { view: 'renders'; label: string; entry: PerfCommitEntry };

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
}

export interface PerfInsights {
  insights: PerfInsight[];
  /** Rules left out because their numbers mean nothing on a development build. */
  skipped: PerfInsightRule[];
}

type Draft = Omit<PerfInsight, 'rule' | 'group'>;

interface Facts {
  navigation: PerfNavigationView | undefined;
  start: number;
  resources: PerfResourceEntry[];
  frames: PerfFrameEntry[];
  shifts: PerfShiftEntry[];
  interactions: PerfInteractionEntry[];
  commits: PerfCommitEntry[];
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
    find({ lcp, ttfb }) {
      const a = lcp?.attribution;
      if (!lcp || lcp.rating === 'good' || !a || a.ttfb < Math.max(a.loadDelay, a.loadDuration, a.renderDelay)) return [];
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
      const handler = entry.target?.handler;
      const who = handler ? `${handler}${entry.target?.component ? ` in ${entry.target.component}` : ''}` : 'Its handlers';
      return [
        {
          id: `inp-processing:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} spends ${ms(entry.processing)} in JavaScript`,
          why: `${who} and what ${handler ? 'it' : 'they'} set off run for ${ms(entry.processing)}${rendered > 0 ? `; React renders for ${ms(rendered)}${top ? `, most of it in ${top.name} (${ms(top.self)})` : ''}` : ''}.`,
          fix: [
            'Do only what the next frame needs in the handler; move the rest after it, e.g. with setTimeout.',
            ...(rendered > 0 ? ['Render less: memo components that render again with the same props, and keep long lists virtualized.'] : []),
          ],
          stake: { metric: 'INP', ms: entry.processing },
          evidence: [interactionEvidence(entry), ...commits.map((commit) => ({ view: 'renders' as const, label: `React commit at ${ms(commit.start)}`, entry: commit }))],
          ...(entry.target && { target: entry.target.selector }),
          ...(entry.target?.source && { source: entry.target.source }),
          ...(rendered > 0 && !facts.production && { caveat: 'React’s development build renders several times slower than production.' }),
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
      const mounts = sum(
        facts.commits.filter((commit) => commit.start < end && commit.start + commit.duration > entry.start).flatMap((commit) => commit.components.map((component) => component.mounts ?? 0)),
      );
      return [
        {
          id: `inp-presentation:${entry.target?.selector ?? entry.type}`,
          title: `${interactionName(entry)} takes ${ms(entry.presentation)} to paint after its handlers`,
          why: `After the handlers, the browser spends ${ms(entry.presentation)} on style, layout and paint${mounts > 0 ? `; React mounted ${plural(mounts, 'component')}` : ''}.`,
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
      let worst: { entry: PerfInteractionEntry; name: string; count: number; self: number; commits: number } | undefined;
      for (const entry of interactions) {
        const end = entry.start + entry.duration;
        const during = commits.filter((commit) => commit.start < end && commit.start + commit.duration > entry.start);
        const totals = new Map<string, { count: number; self: number }>();
        for (const component of during.flatMap((commit) => commit.components)) {
          const known = totals.get(component.name) ?? { count: 0, self: 0 };
          totals.set(component.name, { count: known.count + component.count, self: known.self + component.self });
        }
        for (const [name, total] of totals) {
          if (total.count >= 50 && total.self >= 20 && (!worst || total.self > worst.self)) worst = { entry, name, ...total, commits: during.length };
        }
      }
      if (!worst) return [];
      return [
        {
          id: `rerender:${worst.name}`,
          title: `${worst.name} renders ${plural(worst.count, 'time')} for one ${worst.entry.type}`,
          why: `${interactionName(worst.entry)} renders ${worst.name} ${plural(worst.count, 'time')}, ${ms(worst.self)} of its own${worst.commits > 1 ? `, over ${plural(worst.commits, 'commit')}` : ''}: most of them likely show nothing new.`,
          fix: [`Wrap ${worst.name} in memo, and keep the props it gets the same between renders (useCallback, useMemo).`, 'Keep long lists virtualized, so only the rows in view render.'],
          stake: { metric: 'INP', ms: worst.self },
          evidence: [interactionEvidence(worst.entry)],
        },
      ];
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
      for (const shift of [...shifts].filter((entry) => !entry.hadRecentInput && entry.value >= 0.05).sort((a, b) => b.value - a.value)) {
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
];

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
        if (entry.dev || !entry.size || !entry.transfer || entry.transfer < entry.size) return false;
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

const RULES: readonly Rule[] = [...LCP_RULES, ...INP_RULES, ...FRAME_RULES, ...SHIFT_RULES, ...NETWORK_RULES];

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
  const facts: Facts = {
    navigation,
    start: navigation?.start ?? 0,
    resources: of(slice.resources),
    frames: of(slice.frames),
    shifts: of(slice.shifts),
    interactions: of(slice.interactions),
    commits: of(slice.commits),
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
  for (const rule of RULES) {
    if (!production && rule.dev === 'skip') {
      skipped.push(rule.rule);
      continue;
    }
    for (const draft of rule.find(facts)) {
      const insight: PerfInsight = { ...draft, rule: rule.rule, group: rule.group };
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
export const PERF_INSIGHT_METRIC: Record<PerfInsightRule, PerfMetricName> = {
  'lcp-server': 'LCP',
  'lcp-load-delay': 'LCP',
  'lcp-load-duration': 'LCP',
  'lcp-render-delay': 'LCP',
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
  preconnect: 'LCP',
  http1: 'LCP',
  uncompressed: 'LCP',
  'duplicate-requests': 'LCP',
  'page-weight': 'LCP',
};

/** What each rule looks for, as a list of rules left out names them. */
export const PERF_INSIGHT_NAMES: Record<PerfInsightRule, string> = {
  'lcp-server': 'a slow server',
  'lcp-load-delay': 'an LCP image found late',
  'lcp-load-duration': 'an LCP image slow to download',
  'lcp-render-delay': 'an LCP element painted late',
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
  preconnect: 'late connections',
  http1: 'HTTP/1.1',
  uncompressed: 'text sent uncompressed',
  'duplicate-requests': 'requests made twice',
  'page-weight': 'page weight',
};

/** The rule an insight's id names. */
export function insightRule(id: string): PerfInsightRule | undefined {
  const rule = id.split(':')[0] as PerfInsightRule;
  return rule in PERF_INSIGHT_METRIC ? rule : undefined;
}

/** Insights of a baseline that are gone now, by id. */
export function resolvedInsights(before: readonly string[] | undefined, now: readonly PerfInsight[]): string[] {
  if (!before) return [];
  const present = new Set(now.map((insight) => insight.id));
  return before.filter((id) => !present.has(id));
}
