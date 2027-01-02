import {
  baselineInteraction,
  baselineMetric,
  conditionsLabel,
  describeScript,
  interactionUnderOther,
  measuredUnder,
  metricConditions,
  PERF_CACHE_NOTE,
  lcpElementFacts,
  looksMinified,
  overlapping,
  PERF_MAX_LOCATE,
  topFunctions,
  frameworkName,
  missingRenders,
  METRO_SDK,
  nativeApp,
  perfEnv,
  perfInsights,
  rendererName,
  placeText as writtenPlace,
  placeToLocate,
  profileFor,
  propChangeText,
  resolvedInsights,
  shiftCauseText,
  timelineSteps,
  topComponents,
  wholePage,
  type CodePlace,
  type PageEvents,
  type PerfBaseline,
  type PerfFrameEntry,
  type PerfInsight,
  type PerfInteractionEntry,
  type PerfMetricEntry,
  type PerfMetricName,
  type PerfNavigationView,
  type PerfRenderWhy,
  type PerfResourceEntry,
  type PerfScript,
  type PerfSlice,
  type PerfTaskEntry,
  type SessionModel,
  type PerfTarget,
  type ScriptPosition,
  type SessionMeta,
  type SourcePosition,
  type TimelineResourceGroup,
  type TimelineStep,
  type PerfStartup,
} from '@capybara-devtools/protocol';
import type { Redactor } from './mcp-redact.js';
import { clock, count, duration, newest, searchMatcher, sessionHeader } from './mcp-text.js';

export const PERF_SECTIONS = ['summary', 'insights', 'vitals', 'timeline', 'interactions', 'frames', 'shifts', 'resources', 'timings', 'renders', 'samples', 'recordings'] as const;
export type PerfSection = (typeof PERF_SECTIONS)[number];

export interface PerfTextOptions {
  section: PerfSection;
  limit?: number;
  after?: number;
  before?: number;
  search?: string;
  redact: Redactor;
  /** Maps script positions to source files; what it cannot map stays a URL. */
  locate?: (positions: ScriptPosition[]) => Promise<Array<SourcePosition | null>>;
  /** What the app measured before a change, to say how each measurement changed since. */
  baseline?: PerfBaseline;
  /** What the other tabs recorded meanwhile, for the timeline. */
  events?: PageEvents;
  /** The page's workers, by the id its tasks name. */
  threads?: SessionModel['threads'];
  /** The lines of section `recordings`. */
  recordings?: () => Promise<string[]>;
  /** What its server says of a page load, where Capybara reads it too. */
  onServer?: (navigation: PerfNavigationView) => string | undefined;
}

const METRICS: PerfMetricName[] = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'];
/** Scripts located per answer: each may cost the server a fetch of the script and its map. */
const MAX_LOCATED = 20;
const RATING: Record<string, string> = { good: 'good', 'needs-improvement': 'needs improvement', poor: 'poor' };

type Located = Map<string, SourcePosition>;
type ScriptPlace = Extract<CodePlace, { url: string }>;

/** What a session measured about its performance, for an AI assistant. */
export async function performanceText(meta: SessionMeta, slice: PerfSlice, options: PerfTextOptions): Promise<string> {
  const lines = [...introLines(meta, slice)];
  if (isEmpty(slice) && !(options.section === 'recordings' && options.recordings)) {
    lines.push(emptyText(meta));
    return lines.join('\n');
  }
  const { section, redact } = options;
  const production = envOf(slice)?.build === 'production';
  const app = nativeApp(meta.info);
  const matcher = searchMatcher(options.search);
  const serverLine = (navigation: PerfNavigationView) => {
    const text = options.onServer?.(navigation);
    return text ? [`  ${text}`] : [];
  };
  const page = <T extends { seq: number }>(items: T[], fallback: number) => {
    const ranged = items.filter((item) => (options.after === undefined || item.seq > options.after) && (options.before === undefined || item.seq < options.before));
    return newest(ranged, options.limit ?? fallback);
  };

  switch (section) {
    case 'summary': {
      const navigations = slice.navigations.slice(-5);
      const slowest = [...slice.interactions].sort((a, b) => b.duration - a.duration).slice(0, options.limit ?? 3);
      const located = await locateAll(
        slowest.flatMap((entry) => overlapping(slice, entry.start, entry.start + entry.duration).frames),
        [
          ...slowest.map((entry) => entry.target),
          ...navigations.map((navigation) => navigation.metrics.LCP?.attribution),
        ],
        options,
        slowest.flatMap((entry) => functionPlaces(slice, entry.start, entry.start + entry.duration)),
      );
      for (const navigation of navigations) lines.push('', ...navigationLines(navigation, redact, located, production, slice), ...serverLine(navigation));
      const { insights } = perfInsights({ slice, navigation: wholePage(slice), production, pageUrl: meta.info.url, ...(app && { app }) });
      if (insights.length > 0) {
        lines.push('', 'What to fix first (section insights says why, how, and where in the code):', ...insights.slice(0, 3).map((insight, index) => `${index + 1}. ${insightHead(insight)}`));
      }
      if (options.baseline) lines.push('', ...baselineLines(meta, slice, options.baseline, redact, production));
      if (app === 'flutter') lines.push('', ...flutterLines(slice));
      if (slowest.length > 0) {
        lines.push('', `Slowest interactions (${count(slice.interactions.length, 'interaction')}, ${slice.interactions.filter((entry) => entry.duration >= 200).length} at 200 ms or more):`);
        for (const interaction of slowest) lines.push(...interactionLines(slice, interaction, located, redact, production, options.baseline, meta.info.id, options.threads));
      }
      lines.push(...overviewLines(slice, redact, production, options.threads));
      lines.push('', `Pass section (insights, ${app ? '' : 'vitals, '}timeline, ${app === 'flutter' ? '' : 'interactions, '}frames, ${app ? '' : 'shifts, '}resources, ${app === 'flutter' ? '' : 'timings, renders, '}samples) for the full lists.`);
      break;
    }
    case 'insights': {
      const { insights, skipped } = perfInsights({ slice, navigation: wholePage(slice), production, pageUrl: meta.info.url, ...(app && { app }) });
      const shown = insights.filter((insight) => !matcher || matcher.test(`${insight.title} ${insight.why} ${insight.target ?? ''}`)).slice(0, options.limit ?? 20);
      const located = await locateAll(
        [],
        shown.map((insight) => ({ source: insight.source })),
        options,
      );
      lines.push(
        shown.length === 0
          ? 'Nothing to fix in what was measured so far.'
          : `${count(insights.length, 'thing')} to fix, the most at stake first. Each is worked out from what this ${app ? 'app' : 'page'} measured: the time it costs now is the most a fix can win.`,
      );
      for (const [index, insight] of shown.entries()) lines.push('', ...insightLines(insight, index, located));
      if (skipped.length > 0) lines.push('', `Left out on a development build, where they would only describe ${app ? 'that build' : 'the dev server'}: ${skipped.join(', ')}.`);
      const fixed = resolvedInsights(options.baseline?.insights, insights);
      if (fixed.length > 0) lines.push('', `Gone since the baseline (fixed once ${app ? 'the same was pressed' : 'the page was measured'} again): ${fixed.join(', ')}.`);
      break;
    }
    case 'timeline': {
      const navigation = slice.navigations.at(-1);
      if (!navigation) {
        lines.push(app ? 'The app’s start was not measured, which the timeline begins with: that takes the SDK in the app.' : 'No page load measured yet: the timeline starts with one.');
        break;
      }
      const { steps, omitted } = timelineSteps(slice, navigation, { limit: options.limit ?? 40, events: options.events });
      const located = await locateAll(
        steps.flatMap((step) => (step.kind === 'frame' ? [step.entry] : [])),
        [],
        options,
      );
      const what = app ? 'the app’s start and since' : `${navigation.type === 'soft-navigation' ? 'the route change to' : 'the load of'} ${redact.url(navigation.url)}`;
      const shown = steps.map((step) => timelineLine(step, located, redact, production, options.threads)).filter((line, index) => !matcher || steps[index]!.kind === 'mark' || matcher.test(line));
      lines.push(
        `What happened during ${what}, in order. Times are ${app ? 'the app’s: 0 is when it started' : 'page time: 0 is when the page began loading'}.${omitted > 0 ? ` The ${steps.length} steps that took longest; ${omitted} more left out, pass limit for more.` : ''}`,
        ...shown,
      );
      break;
    }
    case 'vitals': {
      if (app) lines.push('An app has no Web Vitals. Section summary says how it started and what was slow.');
      else if (slice.navigations.length === 0) lines.push('No Web Vitals yet: they come as the page loads and is used.');
      const located = await locateAll(
        [],
        slice.navigations.map((navigation) => navigation.metrics.LCP?.attribution),
        options,
      );
      for (const navigation of slice.navigations) lines.push('', ...navigationLines(navigation, redact, located, production, slice), ...serverLine(navigation));
      break;
    }
    case 'recordings':
      lines.push(...((await options.recordings?.()) ?? []));
      break;
    case 'interactions': {
      const matched = slice.interactions.filter((entry) => !matcher || matcher.test(`${entry.type} ${targetText(entry.target, production)}`));
      const { shown, omitted } = page(matched, 20);
      const frames = shown.flatMap((entry) => overlapping(slice, entry.start, entry.start + entry.duration).frames);
      const located = await locateAll(
        frames,
        shown.map((entry) => entry.target),
        options,
        [...shown].sort((a, b) => b.duration - a.duration).flatMap((entry) => functionPlaces(slice, entry.start, entry.start + entry.duration)),
      );
      lines.push(`${count(matched.length, 'interaction')} at 16 ms or more${omitted > 0 ? `; showing the newest ${shown.length}, pass before: ${shown[0]!.seq} for older ones` : ''}.`);
      for (const interaction of shown) lines.push(...interactionLines(slice, interaction, located, redact, production, options.baseline, meta.info.id, options.threads));
      break;
    }
    case 'frames': {
      const matched = slice.frames.filter((frame) => !matcher || (frame.type === 'loaf' && frame.scripts.some((script) => matcher.test(`${script.invoker} ${script.url ?? ''} ${script.fn ?? ''}`))));
      const { shown, omitted } = page(matched, 20);
      const located = await locateAll(
        shown,
        [],
        options,
        [...shown].sort((a, b) => b.duration - a.duration).flatMap((frame) => functionPlaces(slice, frame.start, frame.start + frame.duration)),
      );
      lines.push(`${app === 'flutter' ? `${count(matched.length, 'late frame')} (build or raster longer than the display gives one)` : `${count(matched.length, app ? 'long task' : 'long frame')} (50 ms or more)`}${omitted > 0 ? `; showing the newest ${shown.length}, pass before: ${shown[0]!.seq} for older ones` : ''}.`);
      for (const frame of shown) {
        lines.push(...frameLines(frame, located, redact, '', production));
        const functions = functionsLine(slice, frame.start, frame.start + frame.duration, located, production);
        if (functions) lines.push(`  ${functions}`);
      }
      if (slice.tasks.length > 0) lines.push('', `${count(slice.tasks.length, 'long task')} in workers, which the page does not wait for:`, ...slice.tasks.slice(-(options.limit ?? 20)).map((task) => `- seq ${task.seq}  ${taskText(task, options.threads)}`));
      break;
    }
    case 'shifts': {
      const { shown, omitted } = page(slice.shifts, 50);
      lines.push(`${count(slice.shifts.length, 'layout shift')}${omitted > 0 ? `; showing the newest ${shown.length}` : ''}. Shifts within 500 ms of input do not count toward CLS.`);
      const located = await locateAll(
        [],
        shown.flatMap((shift) => shift.sources.map((source) => source.target)),
        options,
      );
      for (const shift of shown) {
        const sources = shift.sources.map((source) => targetText(source.target, production, located)).filter(Boolean).join(', ');
        const causes = shift.causes?.length ? `  likely cause: ${shift.causes.map(shiftCauseText).join('; ')}` : '';
        const run = shift.count !== undefined && shift.count > 1 ? ` (${shift.count} frames over ${duration(shift.duration ?? 0)})` : '';
        lines.push(`seq ${shift.seq}  ${at(shift.start)}  ${shift.value.toFixed(3)}${run}${shift.hadRecentInput ? ' (after input, not counted)' : ''}  ${sources || 'unknown element'}${causes}`);
      }
      break;
    }
    case 'resources': {
      const visible = slice.resources.filter((entry) => (matcher ? matcher.test(entry.url) : !entry.dev));
      const hidden = slice.resources.length - visible.length;
      const sorted = [...visible].sort((a, b) => b.duration - a.duration).slice(0, options.limit ?? 30);
      lines.push(
        `${count(visible.length, 'resource')}${!matcher && hidden > 0 ? ` (${hidden} dev-server modules left out; search for them by URL)` : ''}, slowest first:`,
        ...sorted.map((entry) => resourceLine(entry, redact)),
      );
      break;
    }
    case 'timings': {
      const matched = slice.timings.filter((entry) => !matcher || matcher.test(entry.name));
      const { shown, omitted } = page(matched, 50);
      lines.push(`${count(matched.length, 'mark or measure', 'marks and measures')}${omitted > 0 ? `; showing the newest ${shown.length}` : ''}:`);
      for (const timing of shown) {
        const detail = timing.detail === undefined ? '' : `  ${JSON.stringify(redact.value(timing.detail))}`;
        lines.push(`seq ${timing.seq}  ${at(timing.start)}  ${timing.kind}  ${timing.name}${timing.duration === undefined ? '' : `  ${duration(timing.duration)}`}${detail}`);
      }
      break;
    }
    case 'renders': {
      const components = topComponents(slice.commits, options.limit ?? 20).filter((component) => !matcher || matcher.test(component.name));
      const truncated = slice.commits.filter((commit) => commit.truncated).length;
      lines.push(
        `${count(slice.commits.length, `${rendererName(slice.commits)} commit`)}; components by their own render time, child components left out${truncated > 0 ? `; ${count(truncated, 'commit')} had a tree too large to walk whole` : ''}:`,
      );
      for (const component of components) {
        lines.push(`${component.name}  ${duration(component.self)} self  ${duration(component.total)} with children  ${count(component.count, 'render')} in ${count(component.commits, 'commit')}${component.mounts ? `, ${count(component.mounts, 'mount')}` : ''}`);
        if (component.why) lines.push(`  why: ${whyText(component.why)}`);
      }
      if (components.some((component) => component.why)) {
        lines.push('(why: up to 50 updates of a component per commit compared with its render before, mounts left out; props compared by identity.)');
      }
      const slowest = [...slice.commits].sort((a, b) => b.duration - a.duration).slice(0, 5);
      if (slowest.length > 0) lines.push('Slowest commits:', ...slowest.map((commit) => `  ${at(commit.start)}  ${duration(commit.duration)}  ${commit.components.slice(0, 3).map((c) => `${c.name} ${duration(c.self)}`).join(', ')}`));
      break;
    }
    case 'samples': {
      if (slice.samples.length === 0) lines.push('No samples: they are taken only while someone watches the Performance tab.');
      // The page's own and Chrome's readings of the same numbers differ: each source on its own.
      for (const source of new Set(slice.samples.map((sample) => sample.source))) {
        const samples = slice.samples.filter((sample) => sample.source === source);
        if (source === 'chrome') lines.push("Chrome's Performance monitor, once a second:");
        else if (source === 'page') lines.push('The page, once a second:');
        else lines.push(source === 'hermes' ? 'The JavaScript engine, once a second:' : 'Flutter, once a second while it draws or is watched:');
        for (const name of new Set(samples.flatMap((sample) => Object.keys(sample.values)))) {
          const values = samples.map((sample) => sample.values[name]).filter((value): value is number => typeof value === 'number');
          lines.push(`${SAMPLE_NAMES[name] ?? name}: latest ${formatSample(name, values.at(-1)!)}, lowest ${formatSample(name, Math.min(...values))}, highest ${formatSample(name, Math.max(...values))}, ${count(values.length, 'sample')}`);
        }
      }
      break;
    }
  }
  return lines.join('\n');
}

function envOf(slice: PerfSlice) {
  return perfEnv(slice);
}

function introLines(meta: SessionMeta, slice: PerfSlice): string[] {
  const env = envOf(slice);
  const lines = [`${sessionHeader(meta)}: performance.`];
  const app = nativeApp(meta.info);
  if (env?.build === 'development' && app) {
    lines.push(
      app === 'flutter'
        ? 'Measured on a debug build, which draws far slower than what people get: compare before and after a change, or run flutter run --profile for real numbers.'
        : 'Measured on a development build, which runs several times slower than a release build: use the numbers to compare before and after a change.',
    );
  } else if (env?.build === 'development') {
    lines.push(
      'Measured on a development build: load metrics often run several times higher, and interactions somewhat higher, than in a production build. Use them to compare before and after a change, or measure a production build.',
    );
  }
  lines.push(...conditionsLines(slice));
  if (app) {
    for (const note of env?.notes ?? []) if (!note.startsWith('React reports render times')) lines.push(note);
    if (app === 'react-native') lines.push('A press lasts until the native views it changed are mounted. React Native does not tell its JavaScript how the UI thread does, so there is no UI frame rate here.');
  }
  const missing = app ? [] : ['largest-contentful-paint', 'event', 'layout-shift', 'long-animation-frame'].filter((type) => env?.entryTypes && !env.entryTypes.includes(type));
  if (missing.length > 0) lines.push(`This browser does not report ${missing.join(', ')}, so those lists stay empty.`);
  if (env?.background && !wholePage(slice)?.metrics.LCP) {
    lines.push('The page loaded in the background, where browsers time no paint: it has no LCP and no FCP. Have it reloaded in a tab that is in view to measure them.');
  }
  const missingTimes = missingRenders(env);
  if (missingTimes) lines.push(missingTimes);
  const sampling = env?.profiler?.state;
  if (sampling === 'on' || sampling === 'paused') lines.push('Slow interactions and long frames of 100 ms or more list the functions that ran, from the page’s call stacks sampled every 10 ms.');
  if (sampling === 'blocked') {
    lines.push(
      'Which functions ran is not sampled: the page is served without the header Document-Policy: js-profiling. Add it to the dev server (get_setup_guide shows how) and reload, and slow interactions and long frames list their functions.',
    );
  }
  if (sampling === 'unsupported') lines.push('This browser does not sample JavaScript, so there are no function lists (Chrome, Edge and Android WebView do).');
  if (env?.build === 'production' && !app) {
    lines.push(
      'A production build: its numbers are the real ones, but functions carry the names its minifier gave them unless the page serves source maps, and component and handler names that short are left out. The development build names them.',
    );
  }
  const skipped = Object.entries(slice.skipped).filter(([, n]) => n && n > 0);
  if (skipped.length > 0) lines.push(`The app dropped some entries to stay light: ${skipped.map(([kind, n]) => `${n} ${kind}`).join(', ')}.`);
  if (meta.info.attachedLate && !app) lines.push('Capybara started reading this page after it had loaded; reload it to measure the load.');
  return lines;
}

/** How Capybara slows the page down, and what that means for comparing what it measured. */
function conditionsLines(slice: PerfSlice): string[] {
  const chrome = slice.env.chrome;
  const current = chrome?.conditions;
  if (!current) return [];
  const now = conditionsLabel(current);
  const before = (chrome.earlier ?? []).some((conditions) => conditionsLabel(conditions) !== '');
  const lines: string[] = [];
  if (now) {
    lines.push(
      `Capybara slows the page down: ${now}, since ${clock(current.since)}, through reloads until it is turned off (set_performance_conditions). Numbers measured under it are marked "at ${now}"; compare them only with numbers measured the same way.`,
    );
    if (current.cacheDisabled) lines.push(PERF_CACHE_NOTE);
  } else if (before) {
    lines.push(`Capybara slowed the page down until ${clock(current.since)}; numbers measured then are marked with how.`);
  }
  return lines;
}

function isEmpty(slice: PerfSlice): boolean {
  return (
    slice.navigations.length === 0 &&
    slice.interactions.length === 0 &&
    slice.frames.length === 0 &&
    slice.resources.length === 0 &&
    slice.commits.length === 0 &&
    slice.timings.length === 0 &&
    slice.samples.length === 0 &&
    slice.recordings.length === 0
  );
}

function emptyText(meta: SessionMeta): string {
  const { info } = meta;
  if (info.platform === 'node') return 'No performance data: this is a server. get_network lists what it was asked and how long it took; get_request with one of them, what it did meanwhile.';
  const app = nativeApp(info);
  if (app === 'flutter') return 'No performance data yet: frames come as the app draws them, and an app at rest draws none.';
  if (app) return info.sdk.name === METRO_SDK || info.plugins?.includes('performance') ? 'No performance data yet: it comes as the app is used.' : 'No performance data: update @capybara-devtools/react-native to 0.12 or later.';
  if (info.plugins && !info.plugins.includes('performance')) {
    return 'No performance data: this app runs an SDK without the performance plugin, or turns it off with performance: false. Update @capybara-devtools/web.';
  }
  return 'No performance data yet: it comes as the page loads and is used.';
}

/** How an app started, in the order it happened. */
function startupLine({ bundle, ran, render }: PerfStartup): string {
  const steps = [
    bundle > 0 && `its JavaScript began to run at ${duration(bundle)}`,
    ran !== undefined && `${bundle > 0 ? 'had run' : 'its JavaScript had run'} once at ${duration(ran)} (${duration(Math.max(0, ran - bundle))} of it)`,
    render !== undefined && `React’s first commit came at ${duration(render)}`,
  ].filter(Boolean);
  return `App start: ${steps.join(', ') || 'not measured'}.`;
}

function flutterLines(slice: PerfSlice): string[] {
  const seconds = slice.samples.filter((sample) => typeof sample.values.frames === 'number').map((sample) => sample.values);
  if (seconds.length === 0) return ['No frames yet: an app at rest draws none.'];
  const total = seconds.reduce((sum, values) => sum + values.frames!, 0);
  const late = seconds.reduce((sum, values) => sum + (values.jank ?? 0), 0);
  const last = seconds.filter((values) => values.fps !== undefined).at(-1) ?? seconds.at(-1)!;
  const rate = perfEnv(slice)?.refreshRate;
  return [
    `Frames: ${late} of ${total} late (${Math.round((late / total) * 1_000) / 10}%)${rate ? `, on a display of ${Math.round(rate)} Hz, which gives each ${duration(1_000 / rate)}` : ''}. When the app last moved: ${last.fps === undefined ? 'too few frames to tell a rate' : `${Math.round(last.fps)} fps`}${last.build === undefined ? '' : `, build ${duration(last.build)} and raster ${duration(last.raster ?? 0)} for 9 of 10 frames`}.`,
  ];
}

function navigationLines(navigation: PerfNavigationView, redact: Redactor, located?: Located, production = false, slice?: PerfSlice): string[] {
  if (navigation.startup) return [startupLine(navigation.startup)];
  const kind = navigation.type === 'soft-navigation' ? 'Route change' : navigation.type === 'back-forward-cache' ? 'Restored from the back/forward cache' : 'Page load';
  const head = [kind, navigation.url && redact.url(navigation.url), navigation.start !== undefined && navigation.start > 0 && `at ${at(navigation.start)}`];
  const lines = [`${head.filter(Boolean).join(' ')}:`];
  for (const name of METRICS) {
    const metric = navigation.metrics[name];
    const under = metric && slice ? metricConditions(slice, metric, navigation.start) : '';
    if (metric) lines.push(`  ${metricLine(metric, redact, located, production)}${under ? `  (at ${under})` : ''}`);
  }
  if (lines.length === 1) lines.push('  No Web Vitals yet.');
  const page = navigation.page;
  if (page) {
    const flagged = page.images?.length ? `; ${count(page.images.length, 'image')} worth a look (larger than shown, far down and not lazy, or with no size)` : '';
    lines.push(`  The page: ${count(page.elements, 'element')}, viewport ${page.viewport === null ? 'tag missing' : `"${page.viewport}"`}${page.touch ? ' on a touch screen' : ''}${flagged}${page.partial ? ' (read in part)' : ''}`);
  }
  if (navigation.notRestored?.length) lines.push(`  Going back reloaded it instead of restoring it from the back/forward cache: ${navigation.notRestored.join(', ')}`);
  return lines;
}

function metricLine(metric: PerfMetricEntry, redact: Redactor, located?: Located, production = false): string {
  const value = metric.name === 'CLS' ? metric.value.toFixed(3) : duration(metric.value);
  const head = `${metric.name} ${value}  ${RATING[metric.rating] ?? metric.rating}`;
  switch (metric.name) {
    case 'LCP': {
      const a = metric.attribution;
      // A production build's component names are a minifier's.
      const where = a ? [a.component && !(production && looksMinified(a.component)) && `in ${a.component}`, placeText(a.source, located)].filter(Boolean).join(', ') : '';
      const facts = a?.element ? ` · ${lcpElementFacts(a.element)}` : '';
      return a ? `${head}  ${a.target ?? 'element not known'}${where ? ` (${where})` : ''}${a.url ? ` (${redact.url(a.url)})` : ''}${facts} · first byte ${duration(a.ttfb)}, load delay ${duration(a.loadDelay)}, load ${duration(a.loadDuration)}, render delay ${duration(a.renderDelay)}` : head;
    }
    case 'INP': {
      const a = metric.attribution;
      if (!a) return head;
      const script = a.longestScript ? ` · longest script ${scriptName(a.longestScript)} ${duration(a.longestScript.duration)}${a.longestScript.subpart ? ` during ${a.longestScript.subpart.replace('-', ' ')}` : ''}` : '';
      return `${head}  ${a.type ?? 'interaction'} on ${a.target ?? 'an element no longer on the page'} · input delay ${duration(a.inputDelay)}, processing ${duration(a.processing)}, presentation ${duration(a.presentation)}${script}`;
    }
    case 'CLS': {
      const a = metric.attribution;
      return a?.target ? `${head}  largest shift ${a.value?.toFixed(3) ?? ''} by ${a.target}${a.time !== undefined ? ` at ${at(a.time)}` : ''}` : head;
    }
    case 'FCP':
      return metric.attribution ? `${head}  ${duration(metric.attribution.toFcp)} after the first byte` : head;
    case 'TTFB': {
      const a = metric.attribution;
      return a ? `${head}  waiting ${duration(a.waiting)}, cache ${duration(a.cache)}, DNS ${duration(a.dns)}, connection ${duration(a.connection)}, request ${duration(a.request)}` : head;
    }
  }
}

function interactionLines(
  slice: PerfSlice,
  interaction: PerfInteractionEntry,
  located: Located,
  redact: Redactor,
  production: boolean,
  baseline?: PerfBaseline,
  sessionId?: string,
  threads?: SessionModel['threads'],
): string[] {
  const before = baselineInteraction(baseline, interaction, sessionId);
  const other = before && interactionUnderOther(slice, before, interaction);
  const under = measuredUnder(slice, interaction.start);
  const compared = !before ? '' : other ? `  (baseline ${duration(before.duration)}, ${otherText(other)})` : `  (baseline ${duration(before.duration)}: ${changeText(interaction.duration, before.duration)})`;
  const lines = [
    `- seq ${interaction.seq}  ${at(interaction.start)}  ${interaction.type} on ${targetText(interaction.target, production, located) || 'an element no longer on the page'}  ${duration(interaction.duration)} = input delay ${duration(interaction.inputDelay)} + processing ${duration(interaction.processing)} + ${interaction.type === 'press' || interaction.type === 'key' ? 'rendering and mounting' : 'presentation'} ${duration(interaction.presentation)}${under ? `  at ${under}` : ''}${compared}`,
  ];
  const { frames, commits, tasks } = overlapping(slice, interaction.start, interaction.start + interaction.duration);
  const components = topComponents(commits, 5);
  if (components.length > 0) {
    const cut = commits.some((commit) => commit.truncated) ? ' (a large tree: components it had no time to reach count toward those above)' : '';
    lines.push(`  ${rendererName(commits)} rendered: ${components.map((c) => `${c.name} ${duration(c.self)}${c.count > 1 ? ` (${c.count} renders)` : ''}`).join(', ')}${cut}`);
    // The component rendered most often, which a rerender insight is about.
    const most = components.reduce((best, component) => (component.count > best.count ? component : best));
    if (most.count > 1 && most.why) lines.push(`  Why ${most.name} rendered: ${whyText(most.why)}`);
  }
  const functions = functionsLine(slice, interaction.start, interaction.start + interaction.duration, located, production);
  if (functions) lines.push(`  ${functions}`);
  for (const frame of frames) lines.push(...frameLines(frame, located, redact, '  ', production));
  for (const task of tasks) lines.push(`  Meanwhile, which the page does not wait for: ${taskText(task, threads)}`);
  return lines;
}

/** Where the app's functions of a span are, the ones that took the most time first, for `locate`. */
function functionPlaces(slice: PerfSlice, from: number, to: number): ScriptPlace[] {
  const profile = profileFor(slice.profiles, from, to);
  return (profile ? topFunctions(profile, { from, to, packages: false }) : []).flatMap((row) =>
    row.kind === 'app' && row.url && row.line !== undefined ? [{ url: row.url, line: row.line, column: row.column ?? 1 }] : [],
  );
}

/**
 * The app's functions and packages that took the most time in a span, from the page's sampled call stacks. Where the
 * server mapped them, a production bundle's functions have their original names, and a package's are the package's.
 */
/** Why a component's updates rendered, e.g. `of 50 updates looked at: 48 same props (ProductList rendered), 2 props changed (onSelect: new function)`. */
function whyText(why: PerfRenderWhy): string {
  const parts = [
    why.parent > 0 && `${why.parent} same props (${why.by ?? 'a component above'} rendered)`,
    why.props > 0 && `${why.props} props changed (${(why.changed ?? []).map((prop) => `${propChangeText(prop)} ${prop.count}`).join(', ') || 'which not known'})`,
    why.state > 0 && `${why.state} own state or a store it reads`,
    why.context > 0 && `${why.context} a context it reads`,
  ].filter(Boolean);
  return `of ${count(why.sampled, 'update')} looked at: ${parts.join(', ')}`;
}

function functionsLine(slice: PerfSlice, from: number, to: number, located: Located, production: boolean): string | undefined {
  const profile = profileFor(slice.profiles, from, to);
  const rows = profile ? topFunctions(profile, { from, to, limit: 5, production, located: (place) => located.get(placeKey(place)) }) : [];
  if (!profile || rows.length === 0) return undefined;
  const named = rows.map((row) => {
    const place = row.kind === 'app' && row.url && row.line !== undefined ? placeText({ url: row.url, line: row.line, column: row.column ?? 1 }, located) : undefined;
    const where = place ?? (row.kind === 'package' ? `(package ${row.package ?? 'code'})` : row.kind === 'browser' ? '(the browser)' : '');
    const name =
      row.kind === 'app' && production && looksMinified(row.name)
        ? `${row.name} (minified name)`
        : row.inlined
          ? `${row.name} (inlined by the build into its caller, at the call)`
          : row.name;
    return `${name} ${duration(row.self)}${where ? ` ${where}` : ''}`;
  });
  return `Functions by their own time (sampled every ${duration(profile.interval)}; estimates): ${named.join(', ')}`;
}

/** How a time or score compares with the baseline's; changes within the noise of one measurement say so. */
function changeText(now: number, before: number, score = false): string {
  const change = now - before;
  if (Math.abs(change) < (score ? 0.005 : 16) || Math.abs(change) < before * 0.1) return 'about the same';
  const amount = before > (score ? 0.005 : 16) ? `${Math.round(Math.abs(change / before) * 100)}%` : score ? Math.abs(change).toFixed(3) : duration(Math.abs(change));
  return score ? `${amount} ${change < 0 ? 'lower' : 'higher'}` : `${amount} ${change < 0 ? 'faster' : 'slower'}`;
}

/** What changed since the baseline: the page's Web Vitals, and each interaction done again since. */
function baselineLines(meta: SessionMeta, slice: PerfSlice, baseline: PerfBaseline, redact: Redactor, production: boolean): string[] {
  const lines = [`Against the baseline taken at ${clock(baseline.at)} on ${redact.url(baseline.url)}${baseline.build && baseline.build !== envOf(slice)?.build ? ` (a ${baseline.build} build then)` : ''}:`];
  const page = wholePage(slice);
  const waits = new Map<string, string[]>();
  for (const name of METRICS) {
    const now = page?.metrics[name]?.value;
    const then = baselineMetric(slice, baseline, { id: meta.info.id, url: meta.info.url }, name);
    const value = (n: number) => (name === 'CLS' ? n.toFixed(3) : duration(n));
    if (!then) continue;
    if ('wait' in then) waits.set(then.wait, [...(waits.get(then.wait) ?? []), `${name} (${value(baseline.metrics[name]!)} then)`]);
    else if (now !== undefined) lines.push(`  ${name} ${value(then.value)} → ${value(now)} (${changeText(now, then.value, name === 'CLS')})`);
  }
  // What a comparison would not be fair for yet, with what has to happen first.
  for (const [wait, names] of waits) lines.push(`  ${names.join(', ')}: to compare, ${wait}.`);
  // The slowest of each interaction done again since.
  const again = new Map<string, { entry: PerfInteractionEntry; before: number; other?: { baseline: string; now: string } }>();
  for (const entry of slice.interactions) {
    const before = baselineInteraction(baseline, entry, meta.info.id);
    if (!before) continue;
    const known = again.get(before.key);
    if (!known || entry.duration > known.entry.duration) again.set(before.key, { entry, before: before.duration, other: interactionUnderOther(slice, before, entry) });
  }
  const repeated = [...again.values()].sort((a, b) => Math.abs(b.entry.duration - b.before) - Math.abs(a.entry.duration - a.before)).slice(0, 10);
  for (const { entry, before, other } of repeated) {
    lines.push(
      `  ${entry.type} on ${targetText(entry.target, production)}: ${duration(before)} → ${duration(entry.duration)} (${other ? otherText(other) : changeText(entry.duration, before)})`,
    );
  }
  if (repeated.length === 0 && baseline.interactions.length > 0) lines.push('  None of its interactions was done again since: have the same ones done to compare them.');
  return lines;
}

function frameLines(frame: PerfFrameEntry, located: Located, redact: Redactor, indent: string, production: boolean): string[] {
  if (frame.type === 'flutter') return [`${indent}Late frame ${duration(frame.duration)} at ${at(frame.start)}: build ${duration(frame.build)}, raster ${duration(frame.raster)}, of ${duration(frame.budget)} each`];
  if (frame.type !== 'loaf') return [`${indent}Long task ${duration(frame.duration)} at ${at(frame.start)}`];
  const lines = [`${indent}Long frame ${duration(frame.duration)} at ${at(frame.start)}, blocking ${duration(frame.blocking)}${frame.scripts.length ? ':' : ''}`];
  for (const script of frame.scripts) lines.push(`${indent}  ${scriptLine(script, located, redact, production)}`);
  return lines;
}

function scriptLine(script: PerfScript, located: Located, redact: Redactor, production: boolean): string {
  const where = located.get(positionKey(script));
  const view = describeScript(script, where);
  const place = where ? `${where.file}:${where.line}:${where.column}` : script.url ? redact.url(script.url) : 'no source (another origin, or the browser)';
  // A name from the source map is the original; one from a production bundle that short is a minifier's.
  const name = !view.name ? '(anonymous)' : !where?.name && production && looksMinified(view.name) ? `${view.name} (minified name)` : view.name;
  const whose =
    view.kind === 'react-dispatch'
      ? ' (React event dispatch: the handler and the render ran inside it)'
      : view.kind === 'library'
        ? ` (${view.package ? `package ${view.package}` : 'a package'}${view.package === 'scheduler' ? ': React rendering it had queued' : ''})`
        : '';
  return `${name} ${duration(script.duration)}  ${script.invoker} · ${place}${whose}${script.forcedLayout ? ` · forced layout ${duration(script.forcedLayout)}` : ''}`;
}

function scriptName(script: { fn?: string; url?: string }): string {
  return script.fn || script.url?.split('/').pop()?.split('?')[0] || '(anonymous)';
}

const workerName = (task: PerfTaskEntry, threads: SessionModel['threads'] = {}) => threads[task.thread ?? '']?.name ?? task.thread ?? '(unknown)';
const taskText = (task: PerfTaskEntry, threads: SessionModel['threads'] = {}) =>
  `${duration(task.duration)} at ${at(task.start)} in the worker ${workerName(task, threads)}, ${task.handler ? `${task.handler} (a ${task.cause} handler)` : `a ${task.cause} handler`}`;

function overviewLines(slice: PerfSlice, redact: Redactor, production: boolean, threads?: SessionModel['threads']): string[] {
  const lines: string[] = [];
  const frames = slice.frames;
  if (frames.length > 0) {
    const longest = frames.reduce((a, b) => (b.duration > a.duration ? b : a));
    lines.push('', `${longest.type === 'flutter' ? 'Late frames' : longest.type === 'longtask' ? 'Long tasks' : 'Long frames'}: ${frames.length}; the longest ${duration(longest.duration)} at ${at(longest.start)}.`);
  }
  if (slice.tasks.length > 0) {
    const longest = slice.tasks.reduce((a, b) => (b.duration > a.duration ? b : a));
    lines.push(`Workers: ${count(slice.tasks.length, 'task')} of 50 ms or more, which the page does not wait for; the longest ${taskText(longest, threads)}. Section frames lists them.`);
  }
  if (slice.shifts.length > 0) {
    const counted = slice.shifts.filter((shift) => !shift.hadRecentInput);
    const largest = counted.reduce<(typeof counted)[number] | undefined>((a, b) => (!a || b.value > a.value ? b : a), undefined);
    lines.push(`Layout shifts: ${slice.shifts.length}${largest ? `; the largest ${largest.value.toFixed(3)} at ${at(largest.start)} by ${largest.sources.map((s) => targetText(s.target, production)).filter(Boolean).join(', ') || 'an unknown element'}` : ''}.`);
  }
  const resources = slice.resources.filter((entry) => !entry.dev);
  if (resources.length > 0) {
    const dev = slice.resources.length - resources.length;
    const slowest = [...resources].sort((a, b) => b.duration - a.duration).slice(0, 3);
    lines.push(`Slowest resources (${resources.length}${dev > 0 ? `, ${dev} dev-server modules left out` : ''}):`, ...slowest.map((entry) => `  ${resourceLine(entry, redact)}`));
  }
  const components = topComponents(slice.commits, 3);
  if (components.length > 0) lines.push(`Most ${rendererName(slice.commits)} render time: ${components.map((c) => `${c.name} ${duration(c.self)} in ${count(c.commits, 'commit')}`).join(', ')}.`);
  return lines;
}

function stakeText({ metric, ms, score, bytes }: PerfInsight['stake']): string {
  if (score !== undefined) return `${score.toFixed(2)} of ${metric ?? 'CLS'}`;
  if (ms !== undefined) return `up to ${duration(ms)}${metric ? ` of ${metric}` : ''}`;
  if (bytes !== undefined) return formatBytes(bytes);
  return '';
}

function insightHead(insight: PerfInsight): string {
  const stake = stakeText(insight.stake);
  return `[${insight.group}] ${insight.title}${stake ? ` (${stake})` : ''}`;
}

function insightLines(insight: PerfInsight, index: number, located: Located): string[] {
  const where = placeText(insight.source, located);
  return [
    `${index + 1}. ${insightHead(insight)}  id ${insight.id}`,
    `   Why: ${insight.why}`,
    ...insight.fix.map((step) => `   Fix: ${step}`),
    ...(where ? [`   Where: ${where.replace(/^at /, '')}`] : []),
    ...(insight.target ? [`   Element: ${insight.target}`] : []),
    ...(insight.caveat ? [`   Note: ${insight.caveat}`] : []),
  ];
}

const MARK_NAMES: Record<string, string> = {
  TTFB: 'first byte of the page (TTFB)',
  FCP: 'first content painted (FCP)',
  LCP: 'largest content painted (LCP)',
  DOMContentLoaded: 'DOMContentLoaded',
  Load: 'load event',
  JavaScript: 'the app’s JavaScript begins to run',
  'First render': 'React’s first commit',
};
const GROUP_NAMES: Record<TimelineResourceGroup, [string, string]> = {
  script: ['script', 'scripts'],
  style: ['stylesheet', 'stylesheets'],
  font: ['font', 'fonts'],
  image: ['image', 'images'],
  fetch: ['fetch or XHR request', 'fetch and XHR requests'],
  other: ['other resource', 'other resources'],
};

function timelineLine(step: TimelineStep, located: Located, redact: Redactor, production: boolean, threads?: SessionModel['threads']): string {
  const when = 'end' in step && step.end !== undefined && step.end - step.at >= 1 ? `${at(step.at)}–${at(step.end)}` : at(step.at);
  switch (step.kind) {
    case 'mark':
      return `${when}  ${MARK_NAMES[step.name]}`;
    case 'resources': {
      const [one, many] = GROUP_NAMES[step.group];
      const slowest = step.count === 1 ? `${redact.url(step.slowest.url)} ${duration(step.slowest.duration)}` : `slowest ${redact.url(step.slowest.url)} ${duration(step.slowest.duration)}`;
      return `${when}  ${count(step.count, one, many)}${step.dev ? ' (dev-server modules)' : ''}: ${slowest}${step.lcp ? '; includes the LCP element' : ''}`;
    }
    case 'frame': {
      const frame = step.entry;
      if (frame.type === 'flutter') return `${when}  late frame ${duration(frame.duration)}: build ${duration(frame.build)}, raster ${duration(frame.raster)}`;
      if (frame.type !== 'loaf' || frame.scripts.length === 0) return `${when}  long ${frame.type === 'loaf' ? 'frame' : 'task'} ${duration(frame.duration)}`;
      const longest = frame.scripts.reduce((a, b) => (b.duration > a.duration ? b : a));
      return `${when}  long frame ${duration(frame.duration)}, blocking ${duration(frame.blocking)}; longest script: ${scriptLine(longest, located, redact, production)}`;
    }
    case 'shift': {
      const sources = step.entry.sources.map((source) => targetText(source.target, production)).filter(Boolean).join(', ');
      return `${when}  layout shift ${step.entry.value.toFixed(3)}: ${sources || 'an unknown element'}`;
    }
    case 'interaction':
      return `${when}  ${step.entry.type} on ${targetText(step.entry.target, production) || 'an unknown element'}, ${duration(step.entry.duration)} to ${step.entry.type === 'press' || step.entry.type === 'key' ? 'its views being mounted' : 'the next paint'}`;
    case 'commit':
      return `${when}  ${frameworkName(step.entry.framework)} commit ${duration(step.entry.duration)}: ${step.entry.components.slice(0, 3).map((component) => `${component.name} ${duration(component.self)}`).join(', ')}`;
    case 'timing':
      return `${when}  ${step.entry.kind} ${step.entry.name}${step.entry.duration === undefined ? '' : ` ${duration(step.entry.duration)}`}`;
    case 'task':
      return `${when}  in the worker ${workerName(step.entry, threads)}: ${duration(step.entry.duration)} in ${step.entry.handler ?? `a ${step.entry.cause} handler`}`;
    case 'change':
      return `${when}  state: ${step.entry.title}${step.entry.note ? ` · ${step.entry.note}` : ''}`;
    case 'error':
      return `${when}  ✗ ${step.entry.ref.tab === 'logs' ? 'error logged: ' : ''}${step.entry.title}${step.entry.note ? ` · ${step.entry.note}` : ''}`;
  }
}

function resourceLine(entry: PerfResourceEntry, redact: Redactor): string {
  const size = entry.transfer === 0 && entry.size ? 'cached' : entry.size !== undefined ? formatBytes(entry.size) : '';
  const steps = [entry.worker !== undefined && (entry.transfer === 0 ? 'answered by the service worker' : `started the service worker ${duration(entry.worker)}`), entry.waiting !== undefined && `waiting ${duration(entry.waiting)}`, entry.download !== undefined && `download ${duration(entry.download)}`].filter(Boolean).join(', ');
  return `${redact.url(entry.url)}  ${entry.type}  ${duration(entry.duration)}${size ? `  ${size}` : ''}${entry.renderBlocking ? '  render-blocking' : ''}${steps ? `  (${steps})` : ''}`;
}

/** `at src/App.tsx:12:3` for a place in the app's own files, once mapped; nothing for one that is not. */
function placeText(place: CodePlace | undefined, located: Located | undefined): string | undefined {
  const sought = place && placeToLocate(place);
  const mapped = (sought && located?.get(sought.key)) ?? (place && 'file' in place ? place : undefined);
  // A chunk the page took for the app's own can turn out to hold a package.
  return mapped && !/(?:^|[\\/])node_modules[\\/]/.test(mapped.file) ? `at ${writtenPlace(mapped)}` : undefined;
}

function targetText(target: PerfTarget | undefined, production: boolean, located?: Located): string {
  if (!target) return '';
  const named = (name: string | undefined) => (name && !(production && looksMinified(name)) ? name : undefined);
  const extra = [
    target.text && `"${target.text}"`,
    named(target.component) && `in ${target.component}`,
    named(target.handler) && `handler ${target.handler}`,
    placeText(target.source, located),
  ]
    .filter(Boolean)
    .join(', ');
  return `${target.selector}${extra ? ` (${extra})` : ''}`;
}

/** Page time, in seconds since the page began loading. */
function at(start: number): string {
  return `${(start / 1_000).toFixed(2)} s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_024 / 1_024).toFixed(1)} MB`;
}

/** Two measurements taken under different conditions, which do not compare. */
function otherText({ baseline, now }: { baseline: string; now: string }): string {
  return `measured under different conditions: ${baseline ? `at ${baseline}` : 'at full speed'} then, ${now ? `at ${now}` : 'at full speed'} now, so they do not compare`;
}

const SAMPLE_NAMES: Record<string, string> = {
  cpu: 'CPU (main thread busy)',
  jsHeap: 'JS heap',
  domNodes: 'DOM nodes',
  listeners: 'JS event listeners',
  documents: 'Documents',
  frames: 'Frames',
  layouts: 'Layouts',
  styles: 'Style recalculations',
  fps: 'Frame rate',
};

function formatSample(name: string, value: number): string {
  if (/heap|memory|bytes/i.test(name)) return formatBytes(value);
  const rounded = Math.round(value * 10) / 10;
  if (name === 'cpu') return `${rounded}%`;
  if (name === 'layouts' || name === 'styles') return `${rounded}/s`;
  if (name === 'fps') return `${rounded} fps`;
  return String(rounded);
}

function positionKey(script: { url?: string; char?: number }): string {
  return `${script.url} ${script.char}`;
}

function placeKey(place: { url: string; line: number; column: number }): string {
  return `${place.url} ${place.line}:${place.column}`;
}

/**
 * Source files of the scripts in these frames and of the places the page’s framework knows for these elements, through the server's
 * `locate`; none when it fails.
 */
async function locateAll(
  frames: PerfFrameEntry[],
  targets: Array<{ source?: CodePlace } | undefined>,
  options: PerfTextOptions,
  functions: ScriptPlace[] = [],
): Promise<Located> {
  const located: Located = new Map();
  const locate = options.locate;
  if (!locate) return located;
  const wanted = new Map<string, ScriptPosition>();
  for (const frame of frames) {
    if (frame.type !== 'loaf') continue;
    for (const script of frame.scripts) {
      // A dev server's URL already tells a package's script; the rest, a production bundle included, is mapped.
      if (!script.url || script.char === undefined || script.char < 0 || describeScript(script).kind !== 'app') continue;
      if (wanted.size < MAX_LOCATED) wanted.set(positionKey(script), { url: script.url, offset: script.char });
    }
  }
  const scripts = wanted.size;
  for (const target of targets) {
    const place = target?.source;
    const sought = place && placeToLocate(place);
    if (sought && wanted.size - scripts < MAX_LOCATED) wanted.set(sought.key, sought.position);
  }
  // Functions are asked for on their own: a production bundle has many, and each answer names one and tells whose it is.
  const own = new Map<string, ScriptPosition>();
  for (const place of functions) if (own.size < PERF_MAX_LOCATE) own.set(placeKey(place), place);
  await Promise.all(
    [wanted, own].map(async (asked) => {
      if (asked.size === 0) return;
      try {
        const keys = [...asked.keys()];
        const results = await locate([...asked.values()]);
        results.forEach((result, index) => {
          if (result) located.set(keys[index]!, result);
        });
      } catch {
        // Unmapped scripts still show their URL.
      }
    }),
  );
  return located;
}

