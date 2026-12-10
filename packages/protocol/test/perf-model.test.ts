import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  baselineInteraction,
  baselineMetric,
  baselineOf,
  clearPerfRecords,
  conditionsAt,
  conditionsLabel,
  describeScript,
  emptySessionModel,
  inNavigation,
  interactionUnderOther,
  looksMinified,
  measuredUnder,
  metricConditions,
  navigationAt,
  overlapping,
  perfAppKey,
  rateMetric,
  topComponents,
  wholePage,
  type CapybaraEvent,
  type EventPayloads,
} from '../src/index.js';

let seq = 0;
const event = <K extends keyof EventPayloads>(kind: K, payload: EventPayloads[K]) =>
  ({ seq: ++seq, ts: 1_000 + seq, kind, payload }) as CapybaraEvent;
const apply = (events: CapybaraEvent[], limits = {}) => applySessionEvents(emptySessionModel(), events, limits);

// Shapes from a real run of examples/web on Chrome 157 (plans/261109-performance/reports/02-fixtures).
const pageLoad = () => event('perf.navigation', { id: 578, type: 'navigate', url: 'http://localhost:5173/', start: 0, timing: { responseStart: 16.9 } });
const routeOne = () => event('perf.navigation', { id: 585, type: 'soft-navigation', url: 'http://localhost:5173/?page=1', start: 3300 });
const lcp = () => event('perf.metric', {
  name: 'LCP',
  value: 280,
  rating: 'good',
  id: 'v5-1',
  navigation: 578,
  attribution: { target: 'main.page > header > p', ttfb: 9.4, loadDelay: 0, loadDuration: 0, renderDelay: 270 },
});
const interaction = (id: number, start: number, duration: number, skipped?: number) =>
  event('perf.interaction', {
    id,
    type: 'click',
    target: { selector: 'button#save', text: 'Save', component: 'PerfLab', handler: 'onSave' },
    start,
    duration,
    inputDelay: 2,
    processing: duration - 30,
    presentation: 28,
    ...(skipped && { skipped }),
  });

describe('perf model', () => {
  it('keeps the latest value of each metric per navigation, the navigations ordered by start', () => {
    const { perf } = apply([
      lcp(),
      event('perf.metric', { name: 'LCP', value: 310, rating: 'good', id: 'v5-1', navigation: 578 }),
      routeOne(),
      event('perf.metric', { name: 'INP', value: 168, rating: 'good', id: 'v5-9', navigation: 585 }),
      pageLoad(),
    ]);
    expect(perf.navigations.map((nav) => [nav.id, nav.type, nav.start])).toEqual([
      [578, 'navigate', 0],
      [585, 'soft-navigation', 3300],
    ]);
    expect(perf.navigations[0]!.metrics.LCP).toMatchObject({ value: 310 });
    expect(perf.navigations[0]!.timing).toEqual({ responseStart: 16.9 });
    expect(perf.navigations[1]!.metrics.INP).toMatchObject({ value: 168 });
  });

  it('holds a metric that arrives before its navigation, then fills the navigation in', () => {
    const early = apply([lcp()]).perf.navigations;
    expect(early.map((nav) => [nav.id, nav.type, nav.start])).toEqual([[578, 'unknown', undefined]]);
    const { perf } = apply([lcp(), pageLoad()]);
    expect(perf.navigations).toHaveLength(1);
    expect(perf.navigations[0]).toMatchObject({ type: 'navigate', start: 0, metrics: { LCP: { value: 280 } } });
  });

  it('assigns entries to the navigation they happened in', () => {
    const model = apply([pageLoad(), routeOne(), interaction(1, 1200, 176), interaction(2, 4100, 168)]);
    const [load, route] = model.perf.navigations;
    expect(navigationAt(model.perf, 1200)?.id).toBe(578);
    expect(navigationAt(model.perf, 4100)?.id).toBe(585);
    expect(inNavigation(model.perf, model.perf.interactions, load!).map((entry) => entry.id)).toEqual([1]);
    expect(inNavigation(model.perf, model.perf.interactions, route!).map((entry) => entry.id)).toEqual([2]);
  });

  it('replaces an interaction reported again and adds up what the app skipped', () => {
    const { perf } = apply([interaction(7, 100, 104), interaction(8, 900, 48, 3), interaction(7, 100, 176), interaction(9, 1500, 56, 2)]);
    expect(perf.interactions.map((entry) => [entry.id, entry.duration])).toEqual([
      [7, 176],
      [8, 48],
      [9, 56],
    ]);
    expect(perf.skipped.interactions).toBe(5);
  });

  it('finds the frames, commits and shifts that overlap an interaction', () => {
    const model = apply([
      interaction(1, 4292, 176),
      event('perf.frame', { type: 'loaf', start: 4290, duration: 168, blocking: 114, scripts: [] }),
      event('perf.frame', { type: 'loaf', start: 9000, duration: 60, blocking: 10, scripts: [] }),
      event('perf.render', {
        commits: [
          { start: 4300, duration: 18.4, components: [{ name: 'ProductList', self: 7.1, total: 18, count: 1, mounts: 1 }] },
          { start: 9100, duration: 0.3, components: [{ name: 'PerfLab', self: 0.2, total: 0.3, count: 1 }] },
        ],
      }),
      event('perf.shift', { start: 4400, value: 0.1, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner' } }] }),
    ]);
    const found = overlapping(model.perf, 4292, 4292 + 176);
    expect(found.frames.map((frame) => frame.start)).toEqual([4290]);
    expect(found.commits.map((commit) => commit.start)).toEqual([4300]);
    expect(found.shifts).toHaveLength(1);
  });

  it('sums components over commits by self time', () => {
    const commits = [
      { start: 1, duration: 10, components: [{ name: 'ProductList', self: 7, total: 9, count: 1 }, { name: 'Row', self: 2, total: 2, count: 2000, mounts: 2000 }] },
      { start: 2, duration: 8, components: [{ name: 'ProductList', self: 6, total: 8, count: 1 }] },
    ];
    expect(topComponents(commits)).toEqual([
      { name: 'ProductList', self: 13, total: 17, count: 2, mounts: 0, commits: 2 },
      { name: 'Row', self: 2, total: 2, count: 2000, mounts: 2000, commits: 1 },
    ]);
  });

  it('keeps the newest entries within the limits', () => {
    const { perf } = apply(
      [
        event('perf.resources', { entries: Array.from({ length: 8 }, (_, i) => ({ url: `/m${i}.js`, type: 'script', start: i, duration: 1 })) }),
        event('perf.samples', { source: 'page', samples: [1, 2, 3].map((t) => ({ t, values: { domNodes: t } })) }),
      ],
      { resources: 5, samples: 2 },
    );
    expect(perf.resources.map((entry) => entry.url)).toEqual(['/m3.js', '/m4.js', '/m5.js', '/m6.js', '/m7.js']);
    expect(perf.samples.map((sample) => sample.t)).toEqual([2, 3]);
  });

  it('keeps what each source measures and the Web Vitals through a clear', () => {
    const model = apply([
      event('perf.env', { source: 'sdk', build: 'development', entryTypes: ['event', 'long-animation-frame'], react: { profiling: true } }),
      pageLoad(),
      lcp(),
      interaction(1, 1200, 176),
      event('perf.timing', { kind: 'mark', name: 'app:boot', start: 410 }),
    ]);
    const cleared = clearPerfRecords(model.perf);
    expect(cleared.interactions).toEqual([]);
    expect(cleared.timings).toEqual([]);
    expect(cleared.env.sdk?.build).toBe('development');
    expect(cleared.navigations[0]!.metrics.LCP?.value).toBe(280);
  });

  it('skips malformed payloads and attaches request timing to its request', () => {
    const { perf, network } = apply([
      event('perf.metric', { name: 'LCP' } as never),
      event('perf.interaction', { id: 1 } as never),
      event('perf.resources', { entries: 'nope' } as never),
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: '/api/me', headers: {} }),
      event('network.timing', { id: 'r1', dns: 0, connect: 1.2, waiting: 30, download: 2, protocol: 'h2' }),
      event('network.timing', { id: 'gone', waiting: 1, download: 1 }),
    ]);
    expect(perf.navigations).toEqual([]);
    expect(perf.interactions).toEqual([]);
    expect(perf.resources).toEqual([]);
    expect(network[0]!.timing).toEqual({ dns: 0, connect: 1.2, waiting: 30, download: 2, protocol: 'h2' });
  });

  it('tells whose a script is from its URL on a dev server, and from its mapped source in a production bundle', () => {
    // Vite dev: react-dom is a pre-bundled dependency, the app's modules are served as they are.
    expect(describeScript({ url: 'http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=8c1f2a', fn: 'dispatchDiscreteEvent', invokerType: 'event-listener' })).toEqual({
      name: 'dispatchDiscreteEvent',
      kind: 'react-dispatch',
      package: 'react-dom',
    });
    expect(describeScript({ url: 'http://localhost:5173/src/Performance.tsx', fn: 'crunchNumbers', invokerType: 'user-callback' })).toEqual({ name: 'crunchNumbers', kind: 'app' });
    expect(describeScript({ url: 'http://localhost:5173/node_modules/.vite/deps/@tanstack_react-query.js?v=1', fn: 'notify', invokerType: 'user-callback' })).toMatchObject({ kind: 'library', package: '@tanstack/react-query' });
    expect(describeScript({ url: 'http://localhost:5173/node_modules/.vite/deps/chunk-ABC123.js?v=1', fn: 'flush', invokerType: 'user-callback' })).toEqual({ name: 'flush', kind: 'library' });
    // Vite 8 names a shared chunk after a folder and a hash; a package's own name has no hash.
    expect(describeScript({ url: 'http://localhost:5173/node_modules/.vite/deps/dist-DjuS9zF1.js?v=1', fn: 'useId', invokerType: 'user-callback' })).toEqual({ name: 'useId', kind: 'library' });
    expect(describeScript({ url: 'http://localhost:5173/node_modules/.vite/deps/lucide-react.js?v=1', fn: 'Icon', invokerType: 'user-callback' })).toMatchObject({ kind: 'library', package: 'lucide-react' });
    // A production bundle: one file, minified names; the source map tells the package and the name.
    const bundle = { url: 'http://localhost:4173/assets/index-DD0ElSgU.js', fn: 'cp', invokerType: 'event-listener' };
    expect(describeScript(bundle)).toEqual({ name: 'cp', kind: 'app' });
    expect(describeScript(bundle, null)).toEqual({ name: 'cp', kind: 'app' });
    expect(describeScript(bundle, { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 15263, column: 10, name: 'dispatchDiscreteEvent' })).toEqual({
      name: 'dispatchDiscreteEvent',
      kind: 'react-dispatch',
      package: 'react-dom',
    });
    expect(describeScript({ ...bundle, fn: 'E', invokerType: 'event-listener' }, { file: 'node_modules/scheduler/cjs/scheduler.production.js', line: 121, column: 10, name: 'performWorkUntilDeadline' })).toEqual({
      name: 'performWorkUntilDeadline',
      kind: 'library',
      package: 'scheduler',
    });
    expect(describeScript({ ...bundle, fn: undefined, invokerType: 'user-callback' }, { file: 'src/Performance.tsx', line: 92, column: 16 })).toEqual({ name: '', kind: 'app' });
    // Next.js ships its own react-dom; pnpm nests packages.
    expect(describeScript({ url: 'http://localhost:3005/_next/static/chunks/main-app.js', fn: 'dispatchDiscreteEvent', invokerType: 'event-listener' }, { file: 'node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.development.js', line: 1, column: 1 }).kind).toBe('react-dispatch');
    expect(describeScript({ url: 'http://localhost:3005/_next/static/chunks/node_modules_next_dist_compiled_react-dom_1f56dc06._.js', fn: 'dispatchDiscreteEvent', invokerType: 'event-listener' }).kind).toBe('react-dispatch');
    expect(describeScript({ url: 'http://localhost:5173/x.js', fn: 'run', invokerType: 'user-callback' }, { file: 'node_modules/.pnpm/zustand@5.0.0/node_modules/zustand/esm/vanilla.mjs', line: 3, column: 2 }).package).toBe('zustand');
    expect([looksMinified('d'), looksMinified('Ba'), looksMinified('App'), looksMinified('')]).toEqual([true, true, false, false]);
  });

  it('shows a page load and its routes as one page: the load\'s own paint, the worst CLS and INP of any route', () => {
    const { perf } = apply([
      pageLoad(),
      lcp(),
      event('perf.metric', { name: 'INP', value: 720, rating: 'poor', id: 'v5-2', navigation: 578 }),
      event('perf.metric', { name: 'CLS', value: 0.01, rating: 'good', id: 'v5-3', navigation: 578 }),
      routeOne(),
      event('perf.metric', { name: 'LCP', value: 140, rating: 'good', id: 'v5-4', navigation: 585 }),
      event('perf.metric', { name: 'INP', value: 56, rating: 'good', id: 'v5-5', navigation: 585 }),
      event('perf.metric', { name: 'CLS', value: 0.2, rating: 'needs-improvement', id: 'v5-6', navigation: 585 }),
    ]);
    const page = wholePage(perf)!;
    expect([page.id, page.type, page.metrics.LCP?.value, page.metrics.INP?.value, page.metrics.CLS?.value]).toEqual([578, 'navigate', 280, 720, 0.2]);
    // A page that changed no route is its one navigation.
    const single = apply([pageLoad(), lcp()]).perf;
    expect(wholePage(single)).toBe(single.navigations[0]);
    expect(wholePage(emptySessionModel().perf)).toBeUndefined();
  });

  it('keeps what the page is made of with its navigation, the latest for the whole page, and why going back reloaded it', () => {
    const facts = (navigation: number, elements: number) =>
      event('perf.page', { navigation, dpr: 2, viewport: null, elements, images: Array.from({ length: 12 }, (_, i) => ({ url: `http://localhost:5173/${i}.jpg`, natural: [800, 600], shown: [80, 60] })) });
    const { perf } = apply([
      facts(578, 900),
      pageLoad(),
      routeOne(),
      facts(585, 1_600),
      // Sent again with its timing, the navigation keeps what came before.
      event('perf.navigation', { id: 578, type: 'navigate', url: 'http://localhost:5173/', start: 0, notRestored: ['unload-listener', 3 as unknown as string] }),
      event('perf.page', { navigation: 7, elements: 'many' } as never),
    ]);
    const [load, route] = perf.navigations;
    expect([load?.page?.elements, load?.page?.images?.length, load?.notRestored, route?.page?.elements]).toEqual([900, 10, ['unload-listener'], 1_600]);
    expect(wholePage(perf)?.page?.elements).toBe(1_600);
    expect(perf.navigations).toHaveLength(2);
  });

  it('takes a baseline of the Web Vitals and of the slowest interaction with each element, and finds it again', () => {
    const press = (id: number, type: string, duration: number, target: EventPayloads['perf.interaction']['target']) =>
      event('perf.interaction', { id, type, target, start: id * 100, duration, inputDelay: 2, processing: duration - 30, presentation: 28 });
    const save = { selector: 'button#save', text: 'Save', component: 'Cart' };
    const { perf } = apply([
      event('perf.env', { source: 'sdk', build: 'development' }),
      pageLoad(),
      lcp(),
      event('perf.metric', { name: 'INP', value: 968, rating: 'poor', id: 'v5-2', navigation: 578 }),
      press(1, 'click', 640, save),
      press(2, 'pointerdown', 968, save),
      press(3, 'keydown', 232, { selector: 'input#search', text: 'Search' }),
      press(4, 'click', 40, { selector: 'ul > li:nth-of-type(1) > button', text: 'Remove', component: 'Row' }),
      press(5, 'click', 48, { selector: 'ul > li:nth-of-type(2) > button', text: 'Remove', component: 'Row' }),
      press(6, 'click', 24, undefined),
    ]);
    const last = perf.interactions.at(-1)!.seq;
    const baseline = baselineOf(perf, { at: 1_700_000_000_000, session: 'load-1', seq: last, url: 'http://localhost:5173/' });
    expect(baseline).toMatchObject({ at: 1_700_000_000_000, session: 'load-1', seq: last, url: 'http://localhost:5173/', build: 'development', metrics: { LCP: 280, INP: 968 } });
    expect(baseline.interactions.map((entry) => [entry.key, entry.duration])).toEqual([
      ['pointer button#save', 968],
      ['key input#search', 232],
      ['pointer ul > li:nth-of-type(2) > button', 48],
      ['pointer ul > li:nth-of-type(1) > button', 40],
    ]);
    // The same element again, whatever event of the press was the slow one; typing into it is another interaction.
    expect(baselineInteraction(baseline, { type: 'click', target: save })?.duration).toBe(968);
    expect(baselineInteraction(baseline, { type: 'keydown', target: save })).toBeUndefined();
    // A change that moved the button: what it says and its component still tell it.
    expect(baselineInteraction(baseline, { type: 'click', target: { selector: 'footer > button.primary', text: 'Save', component: 'Cart' } })?.duration).toBe(968);
    // Two buttons say "Remove": a third cannot be told to be either.
    expect(baselineInteraction(baseline, { type: 'click', target: { selector: 'ul > li:nth-of-type(3) > button', text: 'Remove', component: 'Row' } })).toBeUndefined();
    expect(baselineInteraction(baseline, { type: 'click' })).toBeUndefined();
    expect(baselineInteraction(undefined, { type: 'click', target: save })).toBeUndefined();
    // What the baseline was taken of is not compared with it: the 640 ms click is not "faster than before".
    expect(baselineInteraction(baseline, { type: 'click', target: save, seq: last - 3 }, 'load-1')).toBeUndefined();
    expect(baselineInteraction(baseline, { type: 'click', target: save, seq: last + 1 }, 'load-1')?.duration).toBe(968);
    expect(baselineInteraction(baseline, { type: 'click', target: save, seq: 1 }, 'load-2')?.duration).toBe(968);
  });

  it('tells under which conditions Capybara had the page run at each moment', () => {
    const env = {
      conditions: { since: 3_000 },
      earlier: [
        { cpu: 4, since: 1_000 },
        { cpu: 4, network: 'slow-4g', cacheDisabled: true, overlays: ['fps' as const], since: 2_000 },
      ],
    };
    expect(conditionsAt(env, 500)).toBeUndefined();
    expect(conditionsLabel(conditionsAt(env, 1_500))).toBe('CPU 4×');
    expect(conditionsLabel(conditionsAt(env, 2_500))).toBe('CPU 4× · Slow 4G · cache disabled');
    // Back at full speed; overlays change no number.
    expect(conditionsLabel(conditionsAt(env, 3_500))).toBe('');
    expect(conditionsLabel({ overlays: ['paint'], since: 1 })).toBe('');
    // A name an older server wrote.
    expect(conditionsLabel({ network: 'Regular 3G', since: 1 })).toBe('Regular 3G');
    const { perf } = apply([event('perf.env', { source: 'chrome', timeOrigin: 0, ...env }), event('perf.env', { source: 'sdk', timeOrigin: 0 })]);
    expect(measuredUnder(perf, 1_200)).toBe('CPU 4×');
    expect(measuredUnder(perf, 9_000)).toBe('');
    // Without the page's clock: the conditions set last.
    expect(measuredUnder(apply([event('perf.env', { source: 'chrome', conditions: { cpu: 6, since: 5 } })]).perf, 0)).toBe('CPU 6×');
    expect(measuredUnder(emptySessionModel().perf, 0)).toBe('');
  });

  it('compares with the baseline only what was measured under the same conditions', () => {
    const slowed = { cpu: 4, network: 'slow-4g', since: 999_000 };
    const page = (conditions?: typeof slowed) => [
      event('perf.env', { source: 'chrome', timeOrigin: 1_000_000, ...(conditions && { conditions }) }),
      pageLoad(),
      event('perf.metric', { name: 'LCP', value: 1_200, rating: 'good', id: 'l', navigation: 578 }),
      interaction(1, 3_000, 300),
    ];
    const then = apply(page()).perf;
    const baseline = baselineOf(then, { at: 1, session: 'load-1', seq: 99, url: 'http://localhost:5173/' });
    expect(baseline.conditions).toBeUndefined();
    expect(baseline.interactions[0]!.conditions).toBeUndefined();
    // Reloaded at CPU 4× and Slow 4G: slower, but not because of the code.
    const now = apply(page(slowed)).perf;
    expect(metricConditions(now, wholePage(now)!.metrics.LCP!)).toBe('CPU 4× · Slow 4G');
    expect(baselineMetric(now, baseline, { id: 'load-2', url: 'http://localhost:5173/' }, 'LCP')).toEqual({
      wait: 'measure it as the baseline was, at full speed (now CPU 4× · Slow 4G)',
      hint: 'measured under different conditions',
    });
    expect(interactionUnderOther(now, baseline.interactions[0]!, now.interactions[0]!)).toEqual({ baseline: '', now: 'CPU 4× · Slow 4G' });
    // A baseline taken under them compares with what is measured under them, and only that.
    const slow = baselineOf(now, { at: 2, session: 'load-2', seq: 99, url: 'http://localhost:5173/' });
    expect(slow.conditions).toEqual({ LCP: 'CPU 4× · Slow 4G' });
    expect(slow.interactions[0]!.conditions).toBe('CPU 4× · Slow 4G');
    expect(baselineMetric(apply(page(slowed)).perf, slow, { id: 'load-3', url: 'http://localhost:5173/' }, 'LCP')).toEqual({ value: 1_200 });
    expect(baselineMetric(then, slow, { id: 'load-4', url: 'http://localhost:5173/' }, 'LCP')).toMatchObject({ hint: 'measured under different conditions' });
    expect(interactionUnderOther(then, slow.interactions[0]!, then.interactions[0]!)).toEqual({ baseline: 'CPU 4× · Slow 4G', now: '' });
  });

  it('compares a Web Vital with the baseline only once the page has done what the baseline had', () => {
    const press = (id: number, start: number, duration: number, selector: string, text?: string) =>
      event('perf.interaction', { id, type: 'click', target: { selector, ...(text && { text }) }, start, duration, inputDelay: 2, processing: duration - 30, presentation: 28 });
    const metric = (name: 'LCP' | 'INP' | 'CLS' | 'FCP', value: number, attribution?: object) => event('perf.metric', { name, value, rating: 'good', id: name, navigation: 578, ...(attribution && { attribution }) } as EventPayloads['perf.metric']);
    // The page then: a slow save at 3 s is its INP. A click at 9 s brought a banner in, and its leaving 4 s later is
    // the largest shift; something else was clicked meanwhile.
    const thenEvents = [
      event('perf.env', { source: 'sdk', build: 'development', timeOrigin: 1_000_000 }),
      pageLoad(),
      metric('LCP', 2_800),
      metric('FCP', 400),
      press(1, 3_000, 968, 'button#save', 'Save'),
      metric('INP', 968, { time: 3_000, inputDelay: 2, processing: 938, presentation: 28 }),
      press(2, 9_000, 40, 'button#banner', 'Show banner'),
      press(3, 11_000, 40, 'nav > button.other'),
      event('perf.shift', { start: 13_600, value: 0.12, hadRecentInput: false, sources: [] }),
      metric('CLS', 0.12, { time: 13_600, value: 0.12 }),
    ];
    const then = apply(thenEvents).perf;
    const baseline = baselineOf(then, { at: 1, session: 'load-1', seq: then.interactions.at(-1)!.seq + 2, url: 'http://localhost:5173/cart?step=2' });
    expect(baseline.inp).toEqual({ key: 'pointer button#save', label: 'pointer button Save ', name: '“Save”' });
    // The save was more than 10 s before the shift; either of the two after it may be its cause.
    expect(baseline.shift).toEqual({
      at: 13_600,
      after: [
        { key: 'pointer button#banner', label: 'pointer button Show banner ', name: '“Show banner”', start: 9_000, duration: 40 },
        { key: 'pointer nav > button.other', name: 'button.other', start: 11_000, duration: 40 },
      ],
    });

    const here = { id: 'load-1', url: 'http://localhost:5173/cart?step=2' };
    const reload = { id: 'load-2', url: 'http://localhost:5173/cart?step=2#top' };
    const of = (slice: typeof then, session: typeof here) => Object.fromEntries((['LCP', 'FCP', 'TTFB', 'INP', 'CLS'] as const).map((name) => [name, baselineMetric(slice, baseline, session, name)]));
    const reloadFirst = { wait: 'reload the page to measure it again', hint: 'reload to compare' };
    const saveFirst = { wait: 'do the interaction that was the slowest again (“Save”)', hint: 'press “Save” again to compare' };
    // Without a reload nothing compares: the load is the baseline's own, and INP and CLS still count what it did, so
    // doing the save again faster would not lower them.
    const faster = apply([...thenEvents, press(4, 20_000, 96, 'button#save', 'Save')]).perf;
    for (const slice of [then, faster]) {
      expect(of(slice, here)).toEqual({
        LCP: reloadFirst,
        FCP: reloadFirst,
        TTFB: undefined,
        INP: { wait: 'reload the page, then do the interaction that was the slowest again (“Save”)', hint: 'reload to compare' },
        CLS: reloadFirst,
      });
    }
    // What got worse since does show at once.
    const worse = apply([
      ...thenEvents,
      press(4, 20_000, 1_400, 'button#save', 'Save'),
      metric('INP', 1_400, { time: 20_000, inputDelay: 2, processing: 1_370, presentation: 28 }),
      metric('CLS', 0.3, { time: 21_000, value: 0.3 }),
    ]).perf;
    expect(of(worse, here)).toMatchObject({ INP: { value: 968 }, CLS: { value: 0.12 } });
    // Just reloaded: the load compares, the rest was not done yet. One of the two clicks is not enough, and the
    // other is named.
    const loaded = apply([event('perf.env', { source: 'sdk', timeOrigin: 2_000_000 }), pageLoad(), metric('LCP', 1_400), press(1, 3_000, 24, 'nav > button.other')]).perf;
    expect(of(loaded, reload)).toEqual({
      LCP: { value: 2_800 },
      FCP: { value: 400 },
      TTFB: undefined,
      INP: saveFirst,
      CLS: { wait: 'do again what was done just before the page shifted (“Show banner”)', hint: 'press “Show banner” again to compare' },
    });
    expect(baselineMetric(apply([pageLoad()]).perf, baseline, reload, 'CLS')).toEqual({
      wait: 'do again what was done just before the page shifted (“Show banner”, button.other)',
      hint: 'press “Show banner” again (+1) to compare',
    });
    // The save and both clicks done again: INP compares at once, CLS once the banner has had its 4.6 s and a second.
    const redone = [event('perf.env', { source: 'sdk', timeOrigin: 2_000_000 }), pageLoad(), press(1, 3_000, 96, 'button#save', 'Save'), press(2, 5_000, 40, 'button#banner', 'Show banner'), press(3, 5_500, 40, 'nav > button.other')];
    const runFirst = { wait: 'let the page run 11 s, as long as it had to shift then', hint: 'compares at 11 s' };
    expect(of(apply(redone).perf, reload)).toMatchObject({ INP: { value: 968 }, CLS: runFirst });
    const sampled = (at: number) => apply([...redone, event('perf.samples', { source: 'page', samples: [{ t: 2_000_000 + at, values: { domNodes: 1 } }] })]).perf;
    expect(of(sampled(10_500), reload)).toMatchObject({ CLS: runFirst });
    const later = sampled(10_700);
    expect(of(later, reload)).toMatchObject({ INP: { value: 968 }, CLS: { value: 0.12 } });
    // Another page of the app: its load and its shifts are its own; the interaction is the same wherever it is done.
    expect(of(later, { id: 'load-2', url: 'http://localhost:5173/orders' })).toEqual({ LCP: undefined, FCP: undefined, TTFB: undefined, INP: { value: 968 }, CLS: undefined });
  });

  it('knows the interaction behind INP from INP itself when the list no longer has it', () => {
    const { perf } = apply([
      pageLoad(),
      event('perf.metric', { name: 'INP', value: 420, rating: 'needs-improvement', id: 'i', navigation: 578, attribution: { target: 'input#search', type: 'keyboard', time: 8_410, inputDelay: 12, processing: 360, presentation: 48 } }),
    ]);
    const baseline = baselineOf(perf, { at: 1, session: 'load-1', seq: 9, url: 'http://localhost:5173/' });
    expect(baseline.inp).toEqual({ key: 'key input#search', name: 'input#search' });
    expect(baselineMetric(apply([pageLoad()]).perf, baseline, { id: 'load-2' }, 'INP')).toEqual({ wait: 'do the interaction that was the slowest again (input#search)', hint: 'type in input#search again to compare' });
    // A baseline that names nothing still says which element.
    expect(baselineMetric(apply([pageLoad()]).perf, { ...baseline, inp: { key: 'pointer main > ul > li:nth-of-type(2) > button.buy' } }, { id: 'load-2' }, 'INP')).toMatchObject({ hint: 'press button.buy again to compare' });
    const typed = apply([pageLoad(), event('perf.interaction', { id: 1, type: 'keydown', target: { selector: 'input#search' }, start: 900, duration: 40, inputDelay: 1, processing: 30, presentation: 9 })]).perf;
    expect(baselineMetric(typed, baseline, { id: 'load-2' }, 'INP')).toEqual({ value: 420 });
  });

  it('compares CLS that no interaction brought once the page has run as long', () => {
    const shifted = (at: number) => [
      event('perf.env', { source: 'sdk', timeOrigin: 1_000_000 }),
      pageLoad(),
      event('perf.shift', { start: at, value: 0.2, hadRecentInput: false, sources: [] }),
      event('perf.metric', { name: 'CLS', value: 0.2, rating: 'needs-improvement', id: 'c', navigation: 578, attribution: { time: at, value: 0.2 } }),
    ];
    const baseline = baselineOf(apply(shifted(1_200)).perf, { at: 1, session: 'load-1', seq: 99, url: 'http://localhost:5173/' });
    expect(baseline.shift).toEqual({ at: 1_200 });
    const reload = { id: 'load-2', url: 'http://localhost:5173/' };
    const early = apply([event('perf.env', { source: 'sdk', timeOrigin: 2_000_000 }), pageLoad(), event('perf.resources', { entries: [{ url: 'http://localhost:5173/a.png', type: 'img', start: 300, duration: 200 }] })]).perf;
    expect(baselineMetric(early, baseline, reload, 'CLS')).toEqual({ wait: 'let the page run 3 s, as long as it had to shift then', hint: 'compares at 3 s' });
    const settled = apply([event('perf.env', { source: 'sdk', timeOrigin: 2_000_000 }), pageLoad(), event('perf.resources', { entries: [{ url: 'http://localhost:5173/a.png', type: 'img', start: 300, duration: 2_000 }] })]).perf;
    expect(baselineMetric(settled, baseline, reload, 'CLS')).toEqual({ value: 0.2 });
    // A baseline with no shift at all: whatever moves now is new, reload or not.
    const still = baselineOf(apply([pageLoad(), event('perf.metric', { name: 'CLS', value: 0, rating: 'good', id: 'c', navigation: 578 })]).perf, { at: 1, session: 'load-1', seq: 9, url: 'http://localhost:5173/' });
    expect(baselineMetric(early, still, reload, 'CLS')).toEqual({ value: 0 });
    expect(baselineMetric(early, still, { id: 'load-1', url: 'http://localhost:5173/' }, 'CLS')).toEqual({ value: 0 });
  });

  it('keeps the last five things pressed before the largest shift, in the order they were last pressed', () => {
    const press = (id: number, start: number, name: string) =>
      event('perf.interaction', { id, type: 'click', target: { selector: `button#${name}` }, start, duration: 24, inputDelay: 1, processing: 16, presentation: 7 });
    const { perf } = apply([
      pageLoad(),
      // Too early to be the cause, then seven within the 10 s before the shift, the first of them pressed again last.
      press(1, 1_000, 'early'),
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name, index) => press(index + 2, 5_000 + index * 500, name)),
      press(9, 9_000, 'a'),
      event('perf.shift', { start: 12_000, value: 0.3, hadRecentInput: false, sources: [] }),
      event('perf.metric', { name: 'CLS', value: 0.3, rating: 'poor', id: 'c', navigation: 578, attribution: { time: 12_000, value: 0.3 } }),
    ]);
    const baseline = baselineOf(perf, { at: 1, session: 'load-1', seq: 99, url: 'http://localhost:5173/' });
    expect(baseline.shift?.after?.map((cause) => [cause.name, cause.start])).toEqual([
      ['button#d', 6_500],
      ['button#e', 7_000],
      ['button#f', 7_500],
      ['button#g', 8_000],
      ['button#a', 9_000],
    ]);
  });

  it('knows an interaction was done again by its press, when the fix made it quicker than the browser times', () => {
    const press = (id: number, start: number, name: string, duration: number) =>
      event('perf.interaction', { id, type: 'click', target: { selector: `button#${name}`, text: name }, start, duration, inputDelay: 1, processing: duration - 8, presentation: 7 });
    const then = apply([pageLoad(), press(1, 2_000, 'Save', 640), event('perf.metric', { name: 'INP', value: 640, rating: 'poor', id: 'i', navigation: 578, attribution: { time: 2_000, inputDelay: 1, processing: 632, presentation: 7 } })]).perf;
    const baseline = baselineOf(then, { at: 1, session: 'load-1', seq: 99, url: 'http://localhost:5173/' });
    const reload = { id: 'load-2', url: 'http://localhost:5173/' };
    expect(baselineMetric(apply([pageLoad()]).perf, baseline, reload, 'INP')).toEqual({ wait: 'do the interaction that was the slowest again (“Save”)', hint: 'press “Save” again to compare' });
    // Now under 16 ms: no interaction, but the press.
    const fixed = apply([pageLoad(), event('perf.presses', { presses: [{ type: 'pointerdown', start: 2_100, target: { selector: 'button#Save', text: 'Save' } }] })]).perf;
    expect(baselineMetric(fixed, baseline, reload, 'INP')).toEqual({ value: 640 });
    expect(fixed.presses).toEqual([{ type: 'pointerdown', start: 2_100, target: { selector: 'button#Save', text: 'Save' }, seq: expect.any(Number) }]);
  });

  it('waits for presses that took long enough to be reported again, not for quick ones the browser may leave out', () => {
    const press = (id: number, start: number, name: string, duration: number) =>
      event('perf.interaction', { id, type: 'click', target: { selector: `button#${name}`, text: name }, start, duration, inputDelay: 1, processing: duration - 8, presentation: 7 });
    const shifted = (at: number) => [
      event('perf.shift', { start: at, value: 0.2, hadRecentInput: false, sources: [] }),
      event('perf.metric', { name: 'CLS', value: 0.2, rating: 'needs-improvement', id: 'c', navigation: 578, attribution: { time: at, value: 0.2 } }),
    ];
    // A filter that renders the list, then a button that only starts a timer: 24 ms then, maybe under 16 ms next time.
    const baseline = baselineOf(apply([pageLoad(), press(1, 2_000, 'Filter', 180), press(2, 3_000, 'Timer', 24), ...shifted(4_000)]).perf, { at: 1, session: 'load-1', seq: 99, url: 'http://localhost:5173/' });
    const reload = { id: 'load-2', url: 'http://localhost:5173/' };
    expect(baselineMetric(apply([pageLoad()]).perf, baseline, reload, 'CLS')).toEqual({
      wait: 'do again what was done just before the page shifted (“Filter”)',
      hint: 'press “Filter” again to compare',
    });
    // The filter done again; the timer's press went unreported. Compared once the page had as long as then.
    const redone = apply([event('perf.env', { source: 'sdk', timeOrigin: 2_000_000 }), pageLoad(), press(3, 2_500, 'Filter', 160), ...shifted(4_400), event('perf.resources', { entries: [{ url: 'http://localhost:5173/a.png', type: 'img', start: 300, duration: 6_000 }] })]).perf;
    expect(baselineMetric(redone, baseline, reload, 'CLS')).toEqual({ value: 0.2 });
  });

  it('keeps one baseline for the sessions of an app at one origin', () => {
    const key = perfAppKey({ appName: 'Shop', platform: 'web', url: 'http://localhost:5173/cart?step=2' });
    expect(key).toBe('Shop http://localhost:5173');
    expect(perfAppKey({ appName: 'Shop', platform: 'web', url: 'http://localhost:5173/' })).toBe(key);
    expect(perfAppKey({ appName: 'Shop', platform: 'web', url: 'http://localhost:4173/' })).not.toBe(key);
    expect(perfAppKey({ appName: 'Shop', platform: 'ios' })).toBe('Shop ios');
  });

  it('rates values on Google thresholds, the boundary still in the better band', () => {
    expect(rateMetric('LCP', 2500)).toBe('good');
    expect(rateMetric('INP', 201)).toBe('needs-improvement');
    expect(rateMetric('CLS', 0.25)).toBe('needs-improvement');
    expect(rateMetric('TTFB', 1801)).toBe('poor');
  });
});
