import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  emptySessionModel,
  perfInsights,
  resolvedInsights,
  siteOf,
  wholePage,
  type CapybaraEvent,
  type EventPayloads,
  type PerfResource,
  type PerfScript,
} from '../src/index.js';

let seq = 0;
const event = <K extends keyof EventPayloads>(kind: K, payload: EventPayloads[K]) =>
  ({ seq: ++seq, ts: 1_000 + seq, kind, payload }) as CapybaraEvent;

const SITE = 'https://shop.example.com';
// Made last but applied first: the model takes a lower seq after a higher one for a replay, and drops it.
const load = (url = `${SITE}/`) =>
  ({ seq: 0, ts: 1_000, kind: 'perf.navigation', payload: { id: 1, type: 'navigate', url, start: 0, timing: { responseStart: 120, responseEnd: 130, transferSize: 4_000 } } }) as CapybaraEvent;
const metric = (name: 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB', value: number, rating: 'good' | 'needs-improvement' | 'poor', attribution?: unknown) =>
  event('perf.metric', { name, value, rating, id: name, navigation: 1, ...(attribution !== undefined && { attribution }) } as EventPayloads['perf.metric']);
const resources = (...entries: PerfResource[]) => event('perf.resources', { entries });
const script = (fields: Partial<PerfScript> & { duration: number; start: number }): PerfScript => ({ invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', ...fields });
const frame = (start: number, duration: number, blocking: number, scripts: PerfScript[] = []) => event('perf.frame', { type: 'loaf', start, duration, blocking, scripts });
const click = (start: number, inputDelay: number, processing: number, presentation: number, target = { selector: 'button#buy', text: 'Buy', component: 'Checkout', handler: 'onBuy' }) =>
  event('perf.interaction', { id: start, type: 'click', target, start, duration: inputDelay + processing + presentation, inputDelay, processing, presentation });

function check(events: CapybaraEvent[], { production = true, pageUrl = `${SITE}/` } = {}) {
  const slice = applySessionEvents(emptySessionModel(), [load(pageUrl.startsWith('http://localhost') ? pageUrl : undefined), ...events], {}).perf;
  return perfInsights({ slice, navigation: wholePage(slice), production, pageUrl });
}
const rulesOf = (result: ReturnType<typeof check>) => result.insights.map((insight) => insight.rule);
const find = (result: ReturnType<typeof check>, rule: string) => result.insights.find((insight) => insight.rule === rule)!;

describe('what to fix', () => {
  it('finds nothing in a fast page', () => {
    const result = check([
      metric('TTFB', 120, 'good', { waiting: 1, cache: 0, dns: 0, connection: 2, request: 117 }),
      metric('FCP', 800, 'good'),
      metric('LCP', 1_200, 'good', { target: 'h1', ttfb: 120, loadDelay: 0, loadDuration: 0, renderDelay: 1_080 }),
      resources({ url: `${SITE}/app.js`, type: 'script', start: 140, duration: 80, transfer: 40_000, size: 120_000, protocol: 'h2' }),
      click(3_000, 4, 40, 20),
    ]);
    expect(result).toEqual({ insights: [], skipped: [] });
  });

  it('says the server is slow when the first byte is most of a slow LCP', () => {
    const result = check([
      metric('TTFB', 2_000, 'poor', { waiting: 2, cache: 0, dns: 30, connection: 40, request: 1_928 }),
      metric('LCP', 4_200, 'poor', { target: 'h1', ttfb: 2_000, loadDelay: 0, loadDuration: 0, renderDelay: 1_400 }),
    ]);
    expect(find(result, 'lcp-server')).toMatchObject({
      title: 'The server is slow to send the page',
      why: 'The first byte of the page came after 2 s, 1.93 s of it the server working on its answer: the largest part of the LCP of 4.2 s.',
      stake: { metric: 'LCP', ms: 2_000 },
    });
  });

  it('says the LCP image starts late, after what the page found it through, and how Next.js fixes it', () => {
    const lcp = metric('LCP', 3_000, 'needs-improvement', { target: 'img.hero', url: `${SITE}/hero.jpg`, ttfb: 200, loadDelay: 1_100, loadDuration: 900, renderDelay: 800, source: { file: 'src/Hero.tsx', line: 12, column: 5 } });
    const result = check([lcp, resources({ url: `${SITE}/_next/static/chunks/main.js`, type: 'script', start: 200, duration: 1_080 }, { url: `${SITE}/hero.jpg`, type: 'img', start: 1_300, duration: 900 })]);
    const insight = find(result, 'lcp-load-delay');
    expect(insight.why).toBe('hero.jpg starts loading 1.1 s after the page’s first byte, right after main.js finished: the page found it only then.');
    expect(insight.fix[0]).toBe('With next/image, give this image priority.');
    expect(insight).toMatchObject({ target: 'img.hero', source: { file: 'src/Hero.tsx', line: 12 }, stake: { metric: 'LCP', ms: 1_100 } });

    const background = check([lcp, resources({ url: `${SITE}/hero.jpg`, type: 'css', start: 1_300, duration: 900 })]);
    expect(find(background, 'lcp-load-delay').why).toContain('it is a CSS background');
  });

  it('says the LCP image takes long to download, and how big it is', () => {
    const result = check([
      metric('LCP', 2_900, 'needs-improvement', { target: 'img.hero', url: `${SITE}/hero.jpg`, ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 280 }),
      resources({ url: `${SITE}/hero.jpg`, type: 'img', start: 720, duration: 1_900, transfer: 1_468_006, size: 1_467_700 }),
    ]);
    expect(rulesOf(result)).toEqual(['lcp-load-duration']);
    expect(find(result, 'lcp-load-duration').why).toBe('hero.jpg takes 1.9 s to download: it is 1.4 MB.');
    expect(find(result, 'lcp-load-duration').caveat).toBeUndefined();
  });

  it('says what keeps a loaded LCP image from being painted', () => {
    const result = check([
      metric('LCP', 3_000, 'needs-improvement', { target: 'img.hero', url: `${SITE}/hero.jpg`, ttfb: 200, loadDelay: 100, loadDuration: 700, renderDelay: 2_000 }),
      frame(1_200, 600, 550, [script({ url: `${SITE}/app.js`, fn: 'renderCatalog', start: 1_201, duration: 580 })]),
    ]);
    expect(find(result, 'lcp-render-delay').why).toBe('It has loaded 2 s before it is painted: 1 long frame keep the page busy then, the longest script renderCatalog (580 ms).');
  });

  it('lists the files that block the first paint, when the first paint is slow', () => {
    const result = check([
      metric('FCP', 2_000, 'needs-improvement'),
      resources(
        { url: `${SITE}/styles.css`, type: 'link', start: 200, duration: 500, renderBlocking: true },
        { url: `${SITE}/vendor.js`, type: 'script', start: 300, duration: 600, renderBlocking: true },
        { url: `${SITE}/tiny.css`, type: 'link', start: 310, duration: 20, renderBlocking: true },
      ),
    ]);
    expect(find(result, 'render-blocking')).toMatchObject({
      title: '2 files block the first paint',
      why: 'The page paints nothing until styles.css, vendor.js have loaded: 700 ms before the first paint.',
      stake: { metric: 'FCP', ms: 700 },
    });
  });

  it('names the largest part of a slow interaction and what ran in it', () => {
    const processing = check([
      metric('INP', 420, 'needs-improvement', { target: 'button#buy', type: 'pointer', time: 8_000, inputDelay: 10, processing: 360, presentation: 50 }),
      click(8_000, 10, 360, 50),
      event('perf.render', { commits: [{ start: 8_100, duration: 236, components: [{ name: 'ProductList', self: 180, total: 228, count: 1 }, { name: 'ProductRow', self: 36, total: 48, count: 1_200 }] }] }),
    ], { production: false });
    const insight = find(processing, 'inp-processing');
    expect(insight.title).toBe('Pressing “Buy” spends 360 ms in JavaScript');
    expect(insight.why).toBe('onBuy in Checkout and what it set off run for 360 ms; React renders for 236 ms, most of it in ProductList (180 ms).');
    expect(insight.caveat).toBe('React’s development build renders several times slower than production.');
    expect(insight.evidence.map((item) => item.view)).toEqual(['interactions', 'renders']);
    expect(rulesOf(processing)).toContain('rerender');
    expect(find(processing, 'rerender').title).toBe('ProductRow renders 1,200 times for one click');

    const waiting = check([click(5_000, 300, 40, 20), frame(4_800, 520, 470, [script({ url: `${SITE}/sync.js`, fn: 'syncCart', start: 4_810, duration: 480 })])]);
    expect(find(waiting, 'inp-input-delay').why).toBe('The page was busy when it was pressed: syncCart was running (480 ms).');

    const painting = check([click(5_000, 5, 40, 260)]);
    expect(find(painting, 'inp-presentation').title).toBe('Pressing “Buy” takes 260 ms to paint after its handlers');
    expect(rulesOf(check([click(5_000, 5, 100, 50)]))).toEqual([]);
  });

  it('speaks of the framework that rendered, and its own way to render less', () => {
    const advice = (framework?: 'vue' | 'angular') => {
      const facts = check([click(8_000, 10, 360, 50), event('perf.render', { commits: [{ ...(framework && { framework }), start: 8_100, duration: 236, components: [{ name: 'ProductRow', self: 120, total: 160, count: 3_000 }] }] })], { production: false });
      return { processing: find(facts, 'inp-processing'), rerender: find(facts, 'rerender') };
    };
    expect(advice().rerender.fix[0]).toContain('Wrap ProductRow in memo');
    const vue = advice('vue');
    expect(vue.processing.why).toContain('Vue renders for 236 ms');
    expect(vue.processing.caveat).toContain('Vue’s development build');
    expect(vue.rerender.fix[0]).toContain('so its props stay the same and Vue skips it');
    const angular = advice('angular');
    expect(angular.rerender.fix[0]).toContain('ChangeDetectionStrategy.OnPush');
    for (const { processing, rerender } of [vue, angular]) expect(JSON.stringify([processing.fix, processing.why, processing.caveat, rerender.fix])).not.toMatch(/React|in memo\b|useCallback/);
  });

  it('says why a component rendered that many times, from the updates the SDK looked at', () => {
    const rerender = (component: Record<string, unknown>) =>
      find(
        check(
          [
            click(8_000, 10, 360, 50),
            event('perf.render', { commits: [{ start: 8_100, duration: 236, components: [{ name: 'ProductRow', self: 120, total: 160, count: 3_000, ...component }] }] }),
          ],
          { production: false },
        ),
        'rerender',
      );
    const why = (fields: Record<string, unknown>) => ({ sampled: 50, parent: 0, props: 0, state: 0, context: 0, ...fields });
    const head = 'Pressing “Buy” renders ProductRow 3,000 times, 120 ms of its own. In 50 of the 50 updates Capybara looked at';

    const parent = rerender({ why: why({ parent: 50, by: 'ProductList' }) });
    expect(parent.title).toBe('ProductRow renders 3,000 times for one click');
    expect(parent.why).toBe(`${head}, its props were the same as before: it rendered only because ProductList did.`);
    expect(parent.fix).toEqual(['Wrap ProductRow in memo, so it skips renders whose props are the same.', 'Keep long lists virtualized, so only the rows in view render.']);

    const unstable = rerender({
      why: why({ props: 50, changed: [{ name: 'onSelect', kind: 'function', count: 50 }, { name: 'style', kind: 'object', count: 50 }, { name: 'children', kind: 'children', count: 20 }] }),
    });
    expect(unstable.why).toBe(`${head}, it got new functions or objects as props: onSelect (a new function), style (a new object), children (new elements).`);
    expect(unstable.fix.slice(0, 2)).toEqual([
      'Make them once where what they hold does not change: useCallback for onSelect; useMemo (or a constant outside the component) for style, children.',
      'Then wrap ProductRow in memo, so it skips renders whose props are the same.',
    ]);

    const values = rerender({ why: why({ props: 50, changed: [{ name: 'selectedId', kind: 'value', count: 50 }, { name: 'onSelect', kind: 'function', count: 50 }] }) });
    expect(values.why).toBe(`${head}, its props changed: selectedId.`);
    expect(values.fix[0]).toContain('pass it just that (as selected={item.id === selectedId} rather than selectedId)');
    const spread = why({ props: 50, changed: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, kind: 'value', count: 10 })) });
    expect(rerender({ why: spread }).why).toBe(`${head}, its props changed: a, b, c, d, e.`);
    expect(rerender({ why: why({ props: 50 }) }).why).toBe(`${head}, its props changed.`);

    expect(rerender({ why: why({ state: 50 }) }).why).toBe(`${head}, it rendered on its own: a state or a store it reads changed.`);
    expect(rerender({ why: why({ state: 50 }) }).fix[0]).toContain('useShallow in Zustand');
    expect(rerender({ why: why({ context: 40, parent: 10 }) }).why).toBe(
      'Pressing “Buy” renders ProductRow 3,000 times, 120 ms of its own. In 40 of the 50 updates Capybara looked at, a context it reads changed.',
    );

    const mounted = rerender({ mounts: 3_000 });
    expect(mounted.title).toBe('ProductRow mounts 3,000 times for one click');
    expect(mounted.fix[0]).toBe('Keep long lists virtualized, so only the rows in view render.');
  });

  it('finds layout forced mid-script and pauses that stop the page', () => {
    const result = check([
      frame(1_000, 200, 150, [script({ url: `${SITE}/list.js`, fn: 'measureRows', start: 1_001, duration: 180, forcedLayout: 45 })]),
      frame(2_000, 300, 250, [script({ url: `${SITE}/legacy.js`, fn: 'saveSync', start: 2_001, duration: 280, pause: 120 })]),
    ]);
    expect(find(result, 'forced-layout').title).toBe('measureRows makes the browser lay out the page mid-script');
    expect(find(result, 'blocking-pause').title).toBe('saveSync stops the page for 120 ms');
  });

  it('adds up long frames before the LCP, and tells the app’s scripts from other sites’', () => {
    const result = check([
      metric('LCP', 2_600, 'needs-improvement', { target: 'h1', ttfb: 100, loadDelay: 0, loadDuration: 0, renderDelay: 2_500 }),
      frame(200, 300, 250, [script({ url: `${SITE}/main.js`, start: 201, duration: 280 })]),
      frame(900, 200, 150, [script({ url: 'https://cdn.tracker.io/t.js', start: 901, duration: 190 })]),
    ]);
    expect(find(result, 'long-tasks-load').why).toBe('Long frames before the largest paint block the page for 400 ms: main.js 280 ms (your code), t.js 190 ms (another site).');
  });

  it('names other sites whose code is heavy', () => {
    const result = check([frame(900, 400, 350, [script({ url: 'https://cdn.tracker.io/t.js', start: 901, duration: 300 })]), resources({ url: 'https://cdn.tracker.io/t.js', type: 'script', start: 500, duration: 200, transfer: 150_000 })]);
    expect(find(result, 'third-party')).toMatchObject({ title: 'Code from tracker.io is heavy', why: 'tracker.io: 300 ms of script, 146 KB before the LCP.' });
    expect(siteOf('img.shop.co.uk')).toBe('shop.co.uk');
    expect(siteOf('cdn.shop.example.com')).toBe('example.com');
  });

  it('says what likely made the page move: a component that just appeared', () => {
    const result = check([
      event('perf.render', { commits: [{ start: 2_880, duration: 40, components: [{ name: 'PromoBanner', self: 12, total: 30, count: 1, mounts: 1 }] }] }),
      // Finished 330 ms before the shift: too long before to be what moved the page.
      resources({ url: `${SITE}/hero.jpg`, type: 'img', start: 700, duration: 1_920 }),
      event('perf.shift', { start: 2_951, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'main > section.list' } }] }),
      event('perf.shift', { start: 6_000, value: 0.2, hadRecentInput: true, sources: [] }),
    ], { production: false });
    expect(find(result, 'shift-after')).toMatchObject({
      title: 'section.list moves when PromoBanner appears',
      stake: { metric: 'CLS', score: 0.12 },
      caveat: 'Hot reload and error overlays also move a page in development.',
    });
  });

  it('finds slow connections, HTTP/1.1, text sent uncompressed, repeated requests and a heavy page', () => {
    const images = Array.from({ length: 6 }, (_, i): PerfResource => ({ url: `https://img.cdn.net/p/${i}.webp`, type: 'img', start: 400 + i, duration: 100, protocol: 'http/1.1', transfer: 500_000, size: 500_000 }));
    const result = check([
      metric('LCP', 2_600, 'needs-improvement', { target: 'h1', ttfb: 100, loadDelay: 0, loadDuration: 0, renderDelay: 500 }),
      resources(
        ...images,
        { url: 'https://api.example.dev/v1/products', type: 'fetch', start: 300, duration: 400, dns: 18, connect: 103, transfer: 3_000 },
        { url: 'https://static.other.com/app.js', type: 'script', start: 200, duration: 300, transfer: 301_000, size: 300_000 },
        // A font CSS loaded: binary, compressed already, whatever loaded it.
        { url: 'https://static.other.com/geist-latin.woff2', type: 'css', start: 210, duration: 100, transfer: 31_000, size: 31_000 },
        { url: `${SITE}/api/me`, type: 'fetch', start: 900, duration: 40, transfer: 500 },
        { url: `${SITE}/api/me`, type: 'fetch', start: 960, duration: 42, transfer: 500 },
      ),
    ]);
    expect(rulesOf(result)).toEqual(expect.arrayContaining(['preconnect', 'http1', 'uncompressed', 'duplicate-requests', 'page-weight']));
    expect(find(result, 'preconnect').fix).toContain('Add <link rel="preconnect" href="https://api.example.dev"> to the page’s head.');
    expect(find(result, 'http1').title).toBe('img.cdn.net serves 6 files over HTTP/1.1');
    expect(find(result, 'uncompressed').why).toBe('app.js (293 KB) arrive as they are; compressed they would be about 196 KB smaller.');
    expect(find(result, 'duplicate-requests').why).toBe('me 2 times, each time over the network.');
    expect(find(result, 'page-weight').title).toBe('The page loads 3.2 MB');
  });

  it('leaves out on a development build what only describes the dev server', () => {
    const dev = 'http://localhost:5173/';
    const result = check(
      [
        resources(
          ...Array.from({ length: 8 }, (_, i): PerfResource => ({ url: `http://localhost:5173/src/m${i}.tsx`, type: 'script', start: 40 + i, duration: 20, protocol: 'http/1.1', transfer: 4_000_000, size: 4_000_000 })),
          { url: 'http://localhost:5173/api/me', type: 'fetch', start: 900, duration: 40, transfer: 500 },
          { url: 'http://localhost:5173/api/me', type: 'fetch', start: 960, duration: 42, transfer: 500 },
        ),
      ],
      { production: false, pageUrl: dev },
    );
    expect(result.insights).toEqual([]);
    expect(result.skipped).toEqual(['duplicate-requests', 'page-weight']);
  });

  it('puts a poor Web Vital’s fixes first, then weighs each against its metric’s threshold', () => {
    const result = check([
      metric('INP', 600, 'poor', { target: 'button#buy', type: 'pointer', time: 5_000, inputDelay: 5, processing: 500, presentation: 95 }),
      click(5_000, 5, 500, 95),
      metric('LCP', 2_900, 'needs-improvement', { target: 'img.hero', url: `${SITE}/hero.jpg`, ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 280 }),
      metric('FCP', 1_500, 'good'),
      resources({ url: `${SITE}/hero.jpg`, type: 'img', start: 720, duration: 1_900, size: 1_400_000 }, { url: `${SITE}/a.css`, type: 'link', start: 200, duration: 600, renderBlocking: true }),
    ]);
    expect(rulesOf(result)).toEqual(['inp-processing', 'lcp-load-duration', 'render-blocking']);
  });

  it('knows which insights of a baseline are gone', () => {
    const now = check([click(5_000, 5, 40, 260)]).insights;
    expect(resolvedInsights(['inp-presentation:button#buy', 'lcp-load-delay:img.hero'], now)).toEqual(['lcp-load-delay:img.hero']);
    expect(resolvedInsights(undefined, now)).toEqual([]);
  });
});

describe('what to fix in the clean example apps', () => {
  // Recorded on Chrome 158 by the phase 22 spike: examples/web and examples/nextjs, as a dev server and as a build.
  for (const name of ['vite-dev', 'vite-build', 'next-dev', 'next-build']) {
    it(`finds nothing in ${name}`, () => {
      const fixture = JSON.parse(readFileSync(new URL(`./fixtures/perf/${name}.json`, import.meta.url), 'utf8')) as { url: string; events: CapybaraEvent[] };
      const events = [...fixture.events].sort((a, b) => a.seq - b.seq);
      const slice = applySessionEvents(emptySessionModel(), events, {}).perf;
      const production = slice.env.sdk?.build === 'production';
      expect(perfInsights({ slice, navigation: wholePage(slice), production, pageUrl: fixture.url }).insights).toEqual([]);
    });
  }
});

describe('what to fix, from what the page told about itself', () => {
  const HERO = `${SITE}/hero.jpg`;
  const lcp = (element: Record<string, unknown>, fields: Record<string, unknown> = {}, rating: 'good' | 'needs-improvement' = 'needs-improvement') =>
    metric('LCP', rating === 'good' ? 2_000 : 3_000, rating, { target: 'img.hero', url: HERO, ttfb: 200, loadDelay: 900, loadDuration: 600, renderDelay: 300, element, source: { file: 'src/Hero.tsx', line: 12, column: 5 }, ...fields });
  const page = (fields: Partial<EventPayloads['perf.page']> = {}) => event('perf.page', { navigation: 1, dpr: 1, viewport: 'width=device-width, initial-scale=1', elements: 300, ...fields });
  const shift = (start: number, value: number, causes?: EventPayloads['perf.shift']['causes']) =>
    event('perf.shift', { start, value, hadRecentInput: false, sources: [{ target: { selector: 'main > div.promo' } }], ...(causes && { causes }) });

  it('says the LCP image is lazy-loaded, before saying it starts late', () => {
    const result = check([lcp({ tag: 'img', lazy: true }), resources({ url: HERO, type: 'img', start: 1_100, duration: 600 })]);
    expect(rulesOf(result)).toEqual(['lcp-lazy']);
    expect(find(result, 'lcp-lazy')).toMatchObject({
      title: 'The LCP image is lazy-loaded',
      why: 'hero.jpg has loading="lazy": the browser asks for it only once layout shows it in view, 900 ms after the page’s first byte here. It is the largest thing on the first screen.',
      stake: { metric: 'LCP', ms: 900 },
      target: 'img.hero',
      source: { file: 'src/Hero.tsx', line: 12, column: 5 },
    });
    // A fast LCP where the wait was short costs nothing yet.
    expect(rulesOf(check([lcp({ tag: 'img', lazy: true }, { loadDelay: 60 }, 'good')]))).toEqual([]);
    expect(find(check([lcp({ tag: 'img', lazy: true }), resources({ url: `${SITE}/_next/static/chunks/main.js`, type: 'script', start: 200, duration: 100 })]), 'lcp-lazy').fix[0]).toBe(
      'With next/image, give it priority, which drops the lazy loading.',
    );
  });

  it('says the LCP image is not asked for first, unless it has a high priority or a preload', () => {
    // Made after what goes before them: the model drops an event of a lower seq that comes later.
    const others = () => resources({ url: `${SITE}/a.jpg`, type: 'img', start: 300, duration: 200 }, { url: `${SITE}/b.js`, type: 'script', start: 400, duration: 200 }, { url: HERO, type: 'img', start: 1_100, duration: 600 });
    const result = check([lcp({ tag: 'img', natural: [1200, 800], shown: [600, 400] }), others()]);
    expect(rulesOf(result)).toEqual(['lcp-priority']);
    expect(find(result, 'lcp-priority').why).toBe('hero.jpg starts loading 900 ms after the page’s first byte, after 2 other requests: nothing tells the browser it is the one that matters.');
    expect(rulesOf(check([lcp({ tag: 'img', priority: 'high' }), others()]))).toEqual(['lcp-load-delay']);
    expect(rulesOf(check([lcp({ tag: 'img', preloaded: true }), others()]))).toEqual(['lcp-load-delay']);
    expect(rulesOf(check([lcp({ tag: 'img' }, { loadDelay: 60 }), others()]))).not.toContain('lcp-priority');
  });

  it('says the LCP image is a CSS background, which the browser finds late', () => {
    const result = check([lcp({ tag: 'section', background: true }, { target: 'section.hero' })]);
    expect(rulesOf(result)).toEqual(['lcp-background']);
    expect(find(result, 'lcp-background').why).toBe('hero.jpg is the background of section.hero: the browser finds it only once the styles that set it are in, 900 ms after the page’s first byte.');
    expect(rulesOf(check([lcp({ tag: 'section', background: true }, { loadDelay: 150 })]))).not.toContain('lcp-background');
  });

  it('says the LCP image is much larger than shown, counting the screen’s pixels', () => {
    const image = () => resources({ url: HERO, type: 'img', start: 1_100, duration: 600, transfer: 409_600, size: 409_000 });
    const element = { tag: 'img', priority: 'high', natural: [3000, 2000], shown: [600, 400] };
    const result = check([lcp(element), image(), page({ dpr: 2 })]);
    expect(find(result, 'lcp-oversized')).toMatchObject({
      why: 'hero.jpg is 3000×2000 pixels, shown at 600×400: about 336 KB of its 400 KB are more pixels than a 2x screen shows.',
      stake: { metric: 'LCP', bytes: 344_064 },
    });
    // Without the screen's pixel ratio it cannot tell; at 2x a 1200×800 file is what 600×400 needs.
    expect(rulesOf(check([lcp(element), image()]))).not.toContain('lcp-oversized');
    expect(rulesOf(check([lcp({ ...element, natural: [1200, 800] }), image(), page({ dpr: 2 })]))).not.toContain('lcp-oversized');
    expect(find(check([lcp(element), image(), page({ dpr: 2 })], { production: false }), 'lcp-oversized').caveat).toBe('Images on a development server are often not optimized yet.');
  });

  it('says which image with no size moved the page, and leaves the guess of what loaded nearby out', () => {
    const late = { kind: 'image' as const, target: { selector: 'main > img.banner', source: { file: 'src/Promo.tsx', line: 8, column: 7 } }, url: `${SITE}/banner.jpg` };
    const result = check([shift(2_900, 0.15, [late]), resources({ url: `${SITE}/banner.jpg`, type: 'img', start: 2_500, duration: 380 })]);
    expect(rulesOf(result)).toEqual(['shift-unsized-media']);
    expect(find(result, 'shift-unsized-media')).toMatchObject({
      id: 'shift-unsized-media:main > img.banner',
      title: 'The image banner.jpg moves the page when it loads',
      why: 'It has no width and height, so it takes its room only once it has loaded: at 2.9 s that pushed div.promo down (0.15).',
      target: 'main > img.banner',
      source: { file: 'src/Promo.tsx', line: 8 },
      stake: { metric: 'CLS', score: 0.15 },
    });
    expect(rulesOf(check([shift(2_900, 0.02, [late])]))).toEqual([]);
  });

  it('says a web font moved the text, and an animation of a layout property the page', () => {
    const font = check([shift(1_200, 0.08, [{ kind: 'font', url: `${SITE}/fonts/inter.woff2`, family: 'Inter' }])]);
    expect(find(font, 'shift-font')).toMatchObject({ title: 'The web font Inter moves the page when it arrives', stake: { metric: 'CLS', score: 0.08 } });
    expect(find(font, 'shift-font').fix[0]).toContain('size-adjust');

    const banner = { kind: 'animation' as const, target: { selector: 'div#banner' }, property: 'height' };
    const frames = (count: number) => Array.from({ length: count }, (_, i) => shift(3_000 + i * 16, 0.002, [banner]));
    expect(find(check(frames(30)), 'shift-animation')).toMatchObject({
      title: 'Animating height on div#banner moves the page',
      why: 'Each frame of the animation lays the page out again and moves what is below it: 30 small shifts, 0.06 in all.',
      target: 'div#banner',
    });
    expect(rulesOf(check(frames(10)))).toEqual([]);
    // The page looked for causes in the first few frames only: the rest of the run still counts.
    const run = Array.from({ length: 30 }, (_, i) => shift(5_000 + i * 16, 0.002, i < 5 ? [banner] : undefined));
    expect(find(check(run), 'shift-animation').stake.score).toBeCloseTo(0.06);
  });

  it('adds up the images larger than shown, past the LCP image, and the images far down that load first', () => {
    const images: NonNullable<EventPayloads['perf.page']['images']> = [
      { target: { selector: 'img.a' }, url: `${SITE}/a.jpg`, natural: [2400, 1600], shown: [300, 200] },
      { url: `${SITE}/b.jpg`, natural: [1600, 1200], shown: [400, 300], responsive: true },
      { url: HERO, natural: [4000, 3000], shown: [400, 300] },
      { url: `${SITE}/c.jpg`, natural: [800, 600], shown: [800, 600], offscreen: true },
      { url: `${SITE}/d.jpg`, natural: [800, 600], shown: [800, 600], offscreen: true, lazy: true },
    ];
    const files = () =>
      resources(
      { url: `${SITE}/a.jpg`, type: 'img', start: 300, duration: 400, transfer: 160_000 },
      { url: `${SITE}/b.jpg`, type: 'img', start: 300, duration: 400, transfer: 90_000 },
      { url: HERO, type: 'img', start: 300, duration: 400, transfer: 900_000 },
      { url: `${SITE}/c.jpg`, type: 'img', start: 400, duration: 300, transfer: 120_000 },
      { url: `${SITE}/d.jpg`, type: 'img', start: 5_000, duration: 300, transfer: 120_000 },
    );
    const result = check([lcp({ tag: 'img', priority: 'high' }, { loadDelay: 0, loadDuration: 400 }, 'good'), files(), page({ images })]);
    expect(find(result, 'image-oversized')).toMatchObject({
      title: '2 images are much larger than shown',
      why: 'a.jpg is 2400×1600, shown at 300×200; b.jpg is 1600×1200, shown at 400×300: about 212 KB more pixels than a 2x screen shows.',
      target: 'img.a',
    });
    expect(find(result, 'offscreen-eager')).toMatchObject({ title: '1 image far down the page loads with the first screen', stake: { metric: 'LCP', bytes: 120_000 } });
    // Under 100 KB wasted in all is not worth a change.
    expect(rulesOf(check([files(), page({ images: images.slice(1, 2) })]))).toEqual([]);
    // Made for a 2x screen and measured on a 1x one: the right size, not too large.
    const retina = [{ url: `${SITE}/a.jpg`, natural: [600, 400] as [number, number], shown: [300, 200] as [number, number] }];
    expect(rulesOf(check([files(), page({ dpr: 1, images: retina })]))).toEqual([]);
  });

  it('says text stays invisible while a font with font-display block loads after the first paint', () => {
    const fonts = (display: string) => page({ fonts: [{ family: 'Inter', display, status: 'loaded' }] });
    const file = () => resources({ url: `${SITE}/fonts/inter.woff2`, type: 'css', start: 400, duration: 1_200 });
    const result = check([metric('FCP', 1_000, 'good'), file(), fonts('block')]);
    expect(find(result, 'font-display')).toMatchObject({ why: 'Inter uses font-display: block, so the browser hides the text in it until the font is in: up to 600 ms after the first paint here.', stake: { metric: 'LCP', ms: 600 } });
    expect(rulesOf(check([metric('FCP', 1_000, 'good'), file(), fonts('swap')]))).toEqual([]);
    expect(find(check([metric('FCP', 1_000, 'good'), file(), fonts('fallback')]), 'font-display').stake.ms).toBe(100);
  });

  it('asks for a viewport tag on a touch screen, and for fewer elements where they make frames slow', () => {
    expect(find(check([page({ touch: true, viewport: null })]), 'viewport').title).toBe('The page has no viewport tag for phones');
    expect(rulesOf(check([page({ touch: true, viewport: 'width=device-width' })]))).toEqual([]);
    expect(rulesOf(check([page({ viewport: null })]))).toEqual([]);

    const heavy = () => event('perf.frame', { type: 'loaf', start: 4_000, duration: 120, blocking: 70, styleStart: 4_060, scripts: [] });
    expect(find(check([page({ elements: 3_091 }), heavy()]), 'dom-size')).toMatchObject({
      title: 'The page has 3,091 elements',
      why: 'Style and layout take longer the more elements there are: a frame at 4 s spent 60 ms on them here, and a slower phone takes several times as long.',
      stake: { metric: 'INP', ms: 60 },
    });
    expect(rulesOf(check([page({ elements: 900 }), heavy()]))).not.toContain('dom-size');
    expect(rulesOf(check([page({ elements: 3_091 })]))).toEqual([]);
  });

  it('says why going back reloaded the page, and leaves a dev server’s sockets out of it', () => {
    const back = (...notRestored: string[]) => event('perf.navigation', { id: 1, type: 'back-forward', url: `${SITE}/`, start: 0, notRestored });
    const result = check([back('unload-listener', 'masked')]);
    expect(find(result, 'bfcache-blocked')).toMatchObject({
      title: 'Going back reloads the page instead of restoring it',
      why: 'The browser did not keep the page in its back/forward cache, so going back to it loads it all again: unload-listener, and reasons it keeps hidden.',
      fix: ['Remove unload handlers, the page’s and its scripts’: use pagehide or visibilitychange instead.'],
    });
    expect(rulesOf(check([back('websocket')], { production: false }))).toEqual([]);
    expect(rulesOf(check([back('masked')]))).toEqual([]);
    expect(find(check([back('masked', 'response-cache-control-no-store', 'websocket-used-with-ccns')]), 'bfcache-blocked').fix).toEqual([
      'Send the page without Cache-Control: no-store, unless it must never be kept.',
      'Capybara’s own connection is a WebSocket too: on a page sent with no-store it counts. Check going back without Capybara before changing the page for it.',
    ]);
  });

  it('reads how a file came compressed where the browser says, instead of guessing from its sizes', () => {
    const file = (name: string, fields: Partial<PerfResource>) => ({ url: `https://cdn.example.net/${name}`, type: 'script', start: 100, duration: 50, size: 200_000, ...fields });
    // From the cache: no bytes moved, but it came as it is.
    const result = check([resources(file('plain.js', { transfer: 0, encoding: '' }), file('small.js', { transfer: 200_300, encoding: 'br' }))]);
    expect(find(result, 'uncompressed').why).toBe('plain.js (195 KB) arrive as they are; compressed they would be about 131 KB smaller.');
  });

  it('names redirects when they kept the page’s request from being sent', () => {
    const redirected = event('perf.navigation', { id: 1, type: 'navigate', url: `${SITE}/`, start: 0, timing: { redirect: 420, responseStart: 900 } });
    const result = check([
      redirected,
      metric('TTFB', 900, 'needs-improvement', { waiting: 450, cache: 0, dns: 0, connection: 0, request: 450 }),
      metric('LCP', 3_000, 'needs-improvement', { target: 'h1', ttfb: 900, loadDelay: 0, loadDuration: 0, renderDelay: 400 }),
    ]);
    expect(find(result, 'lcp-server').why).toBe('450 ms passed before the request was sent, 420 ms of it redirects. That is the largest part of the LCP of 3 s.');
  });

  it('says how much code a page load did not use, once that was recorded', () => {
    const recorded = (used: number, more: object = {}) =>
      event('perf.recording', {
        id: 'c1',
        kind: 'coverage',
        state: 'done',
        startedAt: 1,
        reload: true,
        coverage: {
          js: { total: 600 * 1_024, used },
          css: { total: 0, used: 0 },
          files: [
            { file: 'node_modules/moment/moment.js', kind: 'js', package: 'moment', total: 300 * 1_024, used: 30 * 1_024 },
            { file: 'src/Editor.tsx', kind: 'js', total: 90 * 1_024, used: 0 },
          ],
          count: 2,
        },
        ...more,
      });
    const result = check([load(), recorded(200 * 1_024)]);
    const insight = find(result, 'unused-code');
    expect(insight.title).toBe('400 KB of JavaScript loaded and not used');
    expect(insight.why).toContain('moment.js 270 KB, Editor.tsx 90 KB');
    expect(insight.fix).toEqual([expect.stringContaining('dynamic import()'), expect.stringContaining('only the parts used of moment')]);
    expect(insight.evidence).toEqual([expect.objectContaining({ view: 'recordings', entry: expect.objectContaining({ id: 'c1' }) })]);
    // Most of it used, a recording that missed the load, and a development build say nothing of it.
    expect(rulesOf(check([load(), recorded(500 * 1_024)]))).not.toContain('unused-code');
    expect(rulesOf(check([load(), recorded(200 * 1_024, { reload: undefined })]))).not.toContain('unused-code');
    expect(rulesOf(check([load(), recorded(200 * 1_024)], { production: false }))).not.toContain('unused-code');
  });
});
