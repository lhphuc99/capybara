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
