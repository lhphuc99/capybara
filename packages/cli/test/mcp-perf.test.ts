import { readFileSync } from 'node:fs';
import type { CapybaraEvent, EventKind, EventPayloads, ScriptPosition, SessionMeta, SourcePosition } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { readPerf } from '../src/mcp-history.js';
import { performanceText } from '../src/mcp-perf.js';
import { redactor } from '../src/mcp-redact.js';

let seq = 0;
const event = <K extends EventKind>(kind: K, payload: EventPayloads[K]) => ({ seq: ++seq, ts: 1_700_000_000_000 + seq, kind, payload }) as CapybaraEvent;

const meta: SessionMeta = {
  info: { id: 'shop', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.9.0' }, startedAt: 0, url: 'http://localhost:4173/', plugins: ['performance'] },
  connected: true,
  lastSeen: 0,
  eventCount: 0,
};

// What examples/web records as a production build (`vite build`): one bundle, minified names.
const BUNDLE = 'http://localhost:4173/assets/index-DD0ElSgU.js';
const production = () =>
  readPerf([
    event('perf.env', { source: 'sdk', build: 'production', entryTypes: ['event', 'largest-contentful-paint', 'layout-shift', 'long-animation-frame'], react: { version: '19.2.3', profiling: false } }),
    event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
    event('perf.interaction', { id: 1, type: 'click', target: { selector: 'button#slow-save', text: 'Slow click (300 ms)', component: 'Ba', handler: 'd' }, start: 4_660, duration: 640, inputDelay: 2, processing: 607, presentation: 31 }),
    event('perf.frame', {
      type: 'loaf',
      start: 4_659,
      duration: 644,
      blocking: 594,
      scripts: [
        { invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: BUNDLE, fn: 'cp', char: 311_206, start: 4_662, duration: 604 },
        { invoker: 'MessagePort.onmessage', invokerType: 'event-listener', url: BUNDLE, fn: 'E', char: 139_076, start: 5_270, duration: 20 },
      ],
    }),
    event('perf.frame', { type: 'loaf', start: 17_974, duration: 120, blocking: 70, scripts: [{ invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', url: BUNDLE, char: 324_016, start: 17_974, duration: 120 }] }),
  ]);

const MAPPED: Record<number, SourcePosition> = {
  311206: { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 15_263, column: 10, name: 'dispatchDiscreteEvent' },
  139076: { file: 'node_modules/scheduler/cjs/scheduler.production.js', line: 121, column: 10, name: 'performWorkUntilDeadline' },
  324016: { file: 'src/Performance.tsx', line: 92, column: 16 },
};
const locate = async (positions: ScriptPosition[]) => positions.map((position) => ('offset' in position ? (MAPPED[position.offset] ?? null) : null));

describe('get_performance on an app with nothing measured', () => {
  it('still tells of its recordings', async () => {
    const app = { ...meta, info: { ...meta.info, platform: 'ios' as const, sdk: { name: 'metro', version: '0' } } };
    const options = { redact: redactor(true), recordings: async () => ['Recordings: one CPU profile'] };
    expect(await performanceText(app, readPerf([]), { ...options, section: 'recordings' })).toContain('one CPU profile');
    expect(await performanceText(app, readPerf([]), { ...options, section: 'summary' })).toContain('No performance data yet');
  });
});

describe('get_performance on a production build', () => {
  it('leaves out names a minifier made, and says the bundle has them', async () => {
    const text = await performanceText(meta, production(), { section: 'summary', redact: redactor(true), locate: async (positions) => positions.map(() => null) });
    expect(text).toContain('A production build: its numbers are the real ones');
    expect(text).toContain('React render times come from development builds of React; this is a production build.');
    expect(text).toContain('click on button#slow-save ("Slow click (300 ms)")  640 ms');
    expect(text).not.toMatch(/in Ba|handler d\b/);
    expect(text).toContain(`cp (minified name) 604 ms  DIV#root.onclick · ${BUNDLE}`);
  });

  it('leaves a minifier\'s name out of what renders the LCP element', async () => {
    const slice = readPerf([
      event('perf.env', { source: 'sdk', build: 'production' }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
      event('perf.metric', { name: 'LCP', value: 448, rating: 'good', id: 'v1', navigation: 0, attribution: { target: 'main > img.hero', component: 'Ua', ttfb: 6, loadDelay: 376, loadDuration: 2, renderDelay: 64 } }),
    ]);
    const text = await performanceText(meta, slice, { section: 'vitals', redact: redactor(true) });
    expect(text).toContain('LCP 448 ms  good  main > img.hero · first byte 6 ms');
  });

  it('names the package and the original function where the build serves source maps', async () => {
    const text = await performanceText(meta, production(), { section: 'frames', redact: redactor(true), locate });
    expect(text).toContain(
      'dispatchDiscreteEvent 604 ms  DIV#root.onclick · node_modules/react-dom/cjs/react-dom-client.production.js:15263:10 (React event dispatch: the handler and the render ran inside it)',
    );
    expect(text).toContain('performWorkUntilDeadline 20 ms  MessagePort.onmessage · node_modules/scheduler/cjs/scheduler.production.js:121:10 (package scheduler: React rendering it had queued)');
    expect(text).toContain('(anonymous) 120 ms  TimerHandler:setTimeout · src/Performance.tsx:92:16');
  });
});

describe('get_performance on a development build of React', () => {
  const PLACE = { url: 'http://localhost:5173/src/components/language-switcher.tsx', line: 92, column: 24 };
  const page: SessionMeta = { ...meta, info: { ...meta.info, id: 'dev', url: 'http://localhost:5173/' } };
  const dev = () =>
    readPerf([
      event('perf.env', { source: 'sdk', build: 'development', react: { profiling: true } }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      event('perf.interaction', { id: 1, type: 'click', target: { selector: 'header > button.group', text: 'Change language', component: 'LanguageSwitcher', source: PLACE }, start: 5_280, duration: 88, inputDelay: 4, processing: 49, presentation: 35 }),
      event('perf.interaction', { id: 2, type: 'click', target: { selector: 'button#save', text: 'Save', component: 'Cart', handler: 'onSave', source: { file: '/Users/me/shop/src/Cart.tsx', line: 12, column: 7 } }, start: 9_000, duration: 48, inputDelay: 1, processing: 30, presentation: 17 }),
      event('perf.shift', { start: 450, value: 0.02, hadRecentInput: false, sources: [{ target: { selector: 'section#hero > div', component: 'Hero', source: { ...PLACE, line: 13, column: 7 } } }] }),
    ]);
  const places = async (positions: ScriptPosition[]) => positions.map((position) => ('line' in position ? { file: 'src/components/language-switcher.tsx', line: position.line - 8, column: 7 } : null));

  it('says where the app\'s code renders an element, mapped to its source file', async () => {
    const text = await performanceText(page, dev(), { section: 'interactions', redact: redactor(true), locate: places });
    expect(text).toContain('click on header > button.group ("Change language", in LanguageSwitcher, at src/components/language-switcher.tsx:84:7)  88 ms');
    // React 18 knows the file itself.
    expect(text).toContain('click on button#save ("Save", in Cart, handler onSave, at /Users/me/shop/src/Cart.tsx:12:7)  48 ms');
    const shifts = await performanceText(page, dev(), { section: 'shifts', redact: redactor(true), locate: places });
    expect(shifts).toContain('section#hero > div (in Hero, at src/components/language-switcher.tsx:5:7)');
    // Without a server to map it, the element is still named.
    expect(await performanceText(page, dev(), { section: 'interactions', redact: redactor(true) })).toContain('click on header > button.group ("Change language", in LanguageSwitcher)  88 ms');
  });

  it('says why a page that loaded in the background has no LCP and no FCP', async () => {
    const loaded = (background: boolean, painted: boolean) =>
      readPerf([
        event('perf.env', { source: 'sdk', build: 'development', ...(background && { background: true as const }) }),
        event('perf.navigation', { id: 0, type: 'reload', url: 'http://localhost:5173/', start: 0 }),
        event('perf.metric', { name: 'TTFB', value: 12, rating: 'good', id: 't', navigation: 0 }),
        ...(painted ? [event('perf.metric', { name: 'LCP', value: 448, rating: 'good', id: 'l', navigation: 0 })] : []),
      ]);
    const said = 'The page loaded in the background, where browsers time no paint: it has no LCP and no FCP. Have it reloaded in a tab that is in view to measure them.';
    expect(await performanceText(page, loaded(true, false), { section: 'summary', redact: redactor(true) })).toContain(said);
    // A page in view that has not painted yet is only waiting; one that did paint needs no excuse.
    expect(await performanceText(page, loaded(false, false), { section: 'summary', redact: redactor(true) })).not.toContain('in the background');
    expect(await performanceText(page, loaded(true, true), { section: 'summary', redact: redactor(true) })).not.toContain('in the background');
  });

  it('says which component renders the element behind LCP, and hides credentials in its URL', async () => {
    const slice = readPerf([
      event('perf.env', { source: 'sdk', build: 'development' }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      event('perf.metric', {
        name: 'LCP',
        value: 448,
        rating: 'good',
        id: 'v1',
        navigation: 0,
        attribution: { target: 'main > img.h-auto.w-full', component: 'HeroSection', source: { ...PLACE, line: 185, column: 25 }, url: 'http://localhost:5173/hero.png?token=abc123secret', ttfb: 6, loadDelay: 376, loadDuration: 2, renderDelay: 64 },
      }),
    ]);
    for (const section of ['summary', 'vitals'] as const) {
      const text = await performanceText(page, slice, { section, redact: redactor(true), locate: places });
      expect(text).toContain('LCP 448 ms  good  main > img.h-auto.w-full (in HeroSection, at src/components/language-switcher.tsx:177:7) (http://localhost:5173/hero.png?token=[hidden])');
      expect(text).not.toContain('abc123secret');
    }
  });
});

describe('get_performance timeline', () => {
  const site = 'http://localhost:5173';
  const load = () =>
    readPerf([
      event('perf.env', { source: 'sdk', build: 'development' }),
      event('perf.navigation', { id: 1, type: 'navigate', url: `${site}/?token=abc123secret`, start: 0, timing: { responseStart: 300, responseEnd: 306, load: 3_060 } }),
      event('perf.metric', { name: 'FCP', value: 1_200, rating: 'good', id: 'f', navigation: 1 }),
      event('perf.metric', { name: 'LCP', value: 2_900, rating: 'needs-improvement', id: 'l', navigation: 1, attribution: { target: 'img.hero', url: `${site}/images/hero.jpg`, ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 280 } }),
      event('perf.resources', {
        entries: [
          { url: `${site}/src/main.tsx`, type: 'script', start: 40, duration: 20, dev: true },
          { url: `${site}/src/App.tsx`, type: 'script', start: 50, duration: 30, dev: true },
          { url: `${site}/images/hero.jpg`, type: 'img', start: 720, duration: 1_900 },
        ],
      }),
      event('perf.frame', { type: 'loaf', start: 212, duration: 260, blocking: 210, scripts: [{ invoker: 'SCRIPT[type=module]', invokerType: 'classic-script', url: `${site}/src/main.tsx`, start: 214, duration: 236 }] }),
      event('perf.shift', { start: 2_951, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner', component: 'PromoBanner' } }] }),
    ]);

  it('puts the errors and state changes of the other tabs among the steps', async () => {
    const event = { seq: 1, ref: { tab: 'logs' as const, key: '9' } };
    const events = { errors: [{ ...event, start: 1_500, title: 'Cart failed' }, { ...event, start: 1_600, title: 'GET /api/cart', note: 'Failed to fetch after 5 ms', ref: { tab: 'network' as const, key: 'r1' } }], changes: [{ ...event, start: 1_400, title: 'cart/load', note: 'shop' }] };
    const text = await performanceText(meta, load(), { section: 'timeline', redact: redactor(true), events });
    expect(text).toContain('1.40 s  state: cart/load · shop\n1.50 s  ✗ error logged: Cart failed\n1.60 s  ✗ GET /api/cart · Failed to fetch after 5 ms\n2.90 s');
  });

  it('tells the newest load in the order things happened, with what held up the LCP', async () => {
    const text = await performanceText(meta, load(), { section: 'timeline', redact: redactor(true) });
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith('What happened during the load of'));
    expect(lines[start]).toContain('http://localhost:5173/?token=[hidden]');
    expect(lines.slice(start + 1)).toEqual([
      '0.04 s–0.08 s  2 scripts (dev-server modules): slowest http://localhost:5173/src/App.tsx 30 ms',
      '0.21 s–0.47 s  long frame 260 ms, blocking 210 ms; longest script: (anonymous) 236 ms  SCRIPT[type=module] · http://localhost:5173/src/main.tsx',
      '0.30 s  first byte of the page (TTFB)',
      '0.72 s–2.62 s  1 image: http://localhost:5173/images/hero.jpg 1.90 s; includes the LCP element',
      '1.20 s  first content painted (FCP)',
      '2.90 s  largest content painted (LCP)',
      '2.95 s  layout shift 0.120: div.promo-banner (in PromoBanner)',
      '3.06 s  load event',
    ]);
  });

  it('keeps the longest steps within the limit, the marks always, and says how many it left out', async () => {
    const text = await performanceText(meta, load(), { section: 'timeline', redact: redactor(true), limit: 5 });
    expect(text).toContain('The 5 steps that took longest; 3 more left out, pass limit for more.');
    expect(text).toContain('first byte of the page (TTFB)');
    expect(text).not.toContain('layout shift');
  });
});

describe('get_performance insights', () => {
  const page = () =>
    readPerf([
      event('perf.env', { source: 'sdk', build: 'development' }),
      event('perf.navigation', { id: 1, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      event('perf.metric', { name: 'LCP', value: 2_900, rating: 'needs-improvement', id: 'l', navigation: 1, attribution: { target: 'img.hero', url: 'http://localhost:5173/hero.jpg?token=abc123secret', ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 280 } }),
      event('perf.resources', { entries: [{ url: 'http://localhost:5173/hero.jpg?token=abc123secret', type: 'img', start: 720, duration: 1_900, size: 1_467_700, transfer: 1_468_006 }] }),
      event('perf.interaction', {
        id: 9,
        type: 'click',
        target: { selector: 'button#buy', text: 'Buy', component: 'Checkout', handler: 'onBuy', source: { file: 'src/Checkout.tsx', line: 40, column: 7 } },
        start: 5_000,
        duration: 420,
        inputDelay: 10,
        processing: 360,
        presentation: 50,
      }),
      event('perf.metric', { name: 'INP', value: 420, rating: 'needs-improvement', id: 'i', navigation: 1, attribution: { target: 'button#buy', type: 'pointer', time: 5_000, inputDelay: 10, processing: 360, presentation: 50 } }),
    ]);

  it('says what to fix, why, how and where in the code, the most at stake first', async () => {
    const text = await performanceText(meta, page(), { section: 'insights', redact: redactor(true) });
    expect(text).toContain('2 things to fix, the most at stake first.');
    expect(text).toContain('1. [INP] Pressing “Buy” spends 360 ms in JavaScript (up to 360 ms of INP)  id inp-processing:button#buy');
    expect(text).toContain('   Why: onBuy in Checkout and what it set off run for 360 ms.');
    expect(text).toContain('   Where: src/Checkout.tsx:40:7');
    expect(text).toContain('2. [LCP] The LCP image takes long to download (up to 1.90 s of LCP)  id lcp-load-duration:img.hero');
    expect(text).toContain('   Note: Images on a development server are often not optimized yet.');
    expect(text).toContain('Left out on a development build, where they would only describe the dev server: duplicate-requests, page-weight.');
    expect(text).not.toContain('abc123secret');
  });

  it('puts the first ones in the summary, and says what is gone since the baseline', async () => {
    const summary = await performanceText(meta, page(), { section: 'summary', redact: redactor(true) });
    expect(summary).toContain('What to fix first (section insights says why, how, and where in the code):\n1. [INP] Pressing “Buy” spends 360 ms in JavaScript (up to 360 ms of INP)');
    const baseline = { at: 0, session: 'shop', seq: 1, url: 'http://localhost:5173/', metrics: {}, interactions: [], insights: ['inp-processing:button#buy', 'shift-after:div.banner'] };
    const text = await performanceText(meta, page(), { section: 'insights', redact: redactor(true), baseline });
    expect(text).toContain('Gone since the baseline (fixed once the page was measured again): shift-after:div.banner.');
  });
});

describe('get_performance with what the page told about itself', () => {
  it('says what the LCP element was, what the page is made of, why going back reloaded it, and what likely moved it', async () => {
    const slice = readPerf([
      event('perf.env', { source: 'sdk', build: 'production' }),
      event('perf.navigation', { id: 3, type: 'back-forward', url: 'http://localhost:4173/', start: 0, notRestored: ['unload-listener'] }),
      event('perf.metric', {
        name: 'LCP',
        value: 3_100,
        rating: 'needs-improvement',
        id: 'l',
        navigation: 3,
        attribution: { target: 'img.hero', url: 'http://localhost:4173/hero.jpg', element: { tag: 'img', lazy: true, natural: [2400, 900], shown: [849, 318] }, ttfb: 20, loadDelay: 1_200, loadDuration: 400, renderDelay: 80 },
      }),
      event('perf.page', { navigation: 3, dpr: 2, viewport: null, touch: true, elements: 3_091, images: [{ url: 'http://localhost:4173/a.jpg', natural: [2400, 1600], shown: [300, 200] }] }),
      event('perf.shift', {
        start: 2_900,
        value: 0.15,
        hadRecentInput: false,
        sources: [{ target: { selector: 'main > div.promo' } }],
        causes: [{ kind: 'image', target: { selector: 'main > img.banner' }, url: 'http://localhost:4173/banner.jpg' }, { kind: 'font', family: 'Inter' }],
      }),
    ]);
    const vitals = await performanceText(meta, slice, { section: 'vitals', redact: redactor(true) });
    expect(vitals).toContain('img.hero (http://localhost:4173/hero.jpg) · img · lazy-loaded · 2400×900 file shown at 849×318 · first byte 20 ms');
    expect(vitals).toContain('  The page: 3091 elements, viewport tag missing on a touch screen; 1 image worth a look (larger than shown, far down and not lazy, or with no size)');
    expect(vitals).toContain('  Going back reloaded it instead of restoring it from the back/forward cache: unload-listener');
    const shifts = await performanceText(meta, slice, { section: 'shifts', redact: redactor(true) });
    expect(shifts).toContain('main > div.promo  likely cause: image banner.jpg with no size; web font Inter');
    const run = readPerf([
      event('perf.navigation', { id: 4, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
      event('perf.shift', { start: 1_200, value: 0.072, hadRecentInput: false, count: 36, duration: 584, sources: [{ target: { selector: 'ul.list' } }], causes: [{ kind: 'animation', target: { selector: 'div.grow' }, property: 'height' }] }),
    ]);
    expect(await performanceText(meta, run, { section: 'shifts', redact: redactor(true) })).toContain('1.20 s  0.072 (36 frames over 584 ms)  ul.list  likely cause: animation of height on div.grow');
    const insights = await performanceText(meta, slice, { section: 'insights', redact: redactor(true) });
    for (const rule of ['lcp-lazy', 'shift-unsized-media', 'viewport', 'bfcache-blocked']) expect(insights).toContain(`id ${rule}`);
  });
});

describe('get_performance with sampled call stacks', () => {
  it('names the functions that took the time in a slow interaction, mapped to the app’s files', async () => {
    const { profiles } = JSON.parse(readFileSync(new URL('../../protocol/test/fixtures/perf/profiles.json', import.meta.url), 'utf8'));
    const profile = profiles[0];
    const slice = readPerf([
      event('perf.env', { source: 'sdk', build: 'development' }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://127.0.0.1:5260/', start: 0 }),
      event('perf.interaction', { id: 1, type: 'click', target: { selector: 'button#slow-save' }, start: profile.start, duration: profile.end - profile.start, inputDelay: 2, processing: profile.end - profile.start - 30, presentation: 28 }),
      event('perf.profile', profile),
    ]);
    const files = async (positions: ScriptPosition[]) =>
      positions.map((position) => ('line' in position && position.url.endsWith('/src/Performance.tsx') ? { file: 'src/Performance.tsx', line: position.line, column: position.column } : null));
    const text = await performanceText(meta, slice, { section: 'interactions', redact: redactor(true), locate: files });
    expect(text).toMatch(/Functions by their own time \(sampled every 10 ms; estimates\): slowFormat 460 ms at src\/Performance\.tsx:16:\d+, busy 307 ms at src\/Performance\.tsx:8:\d+, react 67 ms \(package react\)/);
  });

  it('says whether the page samples its call stacks, and what it takes where it does not', async () => {
    const intro = async (state: 'on' | 'blocked' | 'unsupported') =>
      performanceText(
        meta,
        readPerf([event('perf.env', { source: 'sdk', build: 'development', profiler: { state } }), event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/', start: 0 })]),
        { section: 'summary', redact: redactor(true) },
      );
    expect(await intro('on')).toContain('Slow interactions and long frames of 100 ms or more list the functions that ran');
    expect(await intro('blocked')).toContain('the page is served without the header Document-Policy: js-profiling. Add it to the dev server (get_setup_guide shows how)');
    expect(await intro('unsupported')).toContain('This browser does not sample JavaScript');
  });

  it('names a production bundle’s functions from its source maps, in interactions and long frames', async () => {
    const bundle = 'http://localhost:4173/assets/index-3f9a.js';
    const slice = readPerf([
      event('perf.env', { source: 'sdk', build: 'production' }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
      event('perf.frame', { type: 'loaf', start: 1_000, duration: 110, blocking: 60, scripts: [] }),
      event('perf.interaction', { id: 1, type: 'click', target: { selector: 'button#slow-save' }, start: 1_000, duration: 104, inputDelay: 2, processing: 90, presentation: 12 }),
      event('perf.profile', {
        start: 1_000,
        end: 1_100,
        interval: 10,
        resources: [bundle],
        frames: [
          { name: 'd', resource: 0, line: 1, column: 500 },
          { name: 'Pa', resource: 0, line: 1, column: 900 },
          { name: '', resource: 0, line: 1, column: 950 },
          { name: 'Na', resource: 0, line: 1, column: 990 },
        ],
        stacks: [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 0 }, { frame: 3, parent: 0 }],
        times: [0, 10, 20, 30, 40, 50, 60, 70],
        stackOf: [1, 1, 1, 2, 2, 3, 0, 0],
      }),
    ]);
    const mapped: Record<number, SourcePosition> = {
      500: { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 3719, column: 12, name: 'beginWork' },
      900: { file: 'src/Performance.tsx', line: 18, column: 10, name: 'slowFormat' },
      950: { file: 'src/Performance.tsx', line: 30, column: 25, name: 'slowFormat', inlined: true },
    };
    const asked: ScriptPosition[][] = [];
    const files = async (positions: ScriptPosition[]) => {
      asked.push(positions);
      return positions.map((position) => ('column' in position ? (mapped[position.column] ?? null) : null));
    };
    const line =
      'Functions by their own time (sampled every 10 ms; estimates): slowFormat 30 ms at src/Performance.tsx:18:10, react-dom 20 ms (package react-dom), slowFormat (inlined by the build into its caller, at the call) 20 ms at src/Performance.tsx:30:25, Na (minified name) 10 ms';
    expect(await performanceText(meta, slice, { section: 'interactions', redact: redactor(true), locate: files })).toContain(`  ${line}`);
    // The functions on their own: one ask, every frame of the app's code in the bundle.
    expect(asked.at(-1)).toHaveLength(4);
    expect(await performanceText(meta, slice, { section: 'frames', redact: redactor(true), locate: files })).toContain(`Long frame 110 ms at 1.00 s, blocking 60 ms\n  ${line}`);
  });
});

describe('get_performance of a page with workers', () => {
  const threads = { w1: { id: 'w1', name: 'search', url: 'http://localhost:4173/search.js', started: 0 } };
  const task = (start: number, duration: number) => ({ ...event('perf.task', { start, duration, cause: 'message', handler: 'onRequest' }), thread: 'w1' }) as CapybaraEvent;
  const slice = () =>
    readPerf([
      event('perf.env', { source: 'sdk', build: 'development', entryTypes: ['event', 'long-animation-frame'] }),
      event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0, timing: { requestStart: 1, responseStart: 2, responseEnd: 3, load: 40 } }),
      event('perf.interaction', { id: 1, type: 'click', target: { selector: 'button', text: 'Search' }, start: 4_000, duration: 24, inputDelay: 1, processing: 2, presentation: 21 }),
      task(4_002, 300),
      task(9_000, 60),
    ]);
  const read = (section: 'summary' | 'interactions' | 'frames' | 'timeline') => performanceText(meta, slice(), { section, redact: redactor(true), threads });

  it('says what they did for long, apart from what held up the page', async () => {
    expect(await read('summary')).toMatch(/Workers: 2 tasks of 50 ms or more, which the page does not wait for; the longest 300 ms at 4\.00 s in the worker search, onRequest \(a message handler\)\. Section frames lists them\./);
    const frames = await read('frames');
    expect(frames).toContain('2 long tasks in workers, which the page does not wait for:');
    expect(frames).toMatch(/- seq \d+ {2}60 ms at 9\.00 s in the worker search, onRequest/);
  });

  it('names what ran in one during an interaction, and when in a load', async () => {
    const interactions = await read('interactions');
    expect(interactions.match(/Meanwhile, which the page does not wait for/g)).toHaveLength(1);
    expect(interactions).toContain('300 ms at 4.00 s in the worker search');
    expect(await read('timeline')).toMatch(/in the worker search: 300 ms in onRequest/);
  });

  it('says nothing of workers for a page without', async () => {
    expect(await performanceText(meta, production(), { section: 'summary', redact: redactor(true), locate: async (positions) => positions.map(() => null) })).not.toContain('orker');
  });
});
