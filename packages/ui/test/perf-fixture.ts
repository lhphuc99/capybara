import {
  applySessionEvents,
  emptySessionModel,
  type CapybaraEvent,
  type EventKind,
  type EventPayloads,
  type SessionInfo,
} from '@capybara-devtools/protocol';
import type { SessionState } from '../src/store';

// What the example app's Performance section records in Chrome on a Vite dev server, trimmed to what the tests read.

let seq = 0;
export function event<K extends EventKind>(kind: K, payload: EventPayloads[K]): CapybaraEvent {
  return { seq: ++seq, ts: 1_700_000_000_000 + seq, kind, payload } as CapybaraEvent;
}

export const SAVE = { selector: 'button#slow-save', text: 'Slow click (300 ms)', component: 'Performance', handler: 'onSlowSave' };
const BANNER = { selector: 'main.page > section.perf:nth-of-type(8) > div.grid > button:nth-of-type(3)', text: 'Insert a banner (layout shift)', component: 'Performance' };

export function pageEvents(): CapybaraEvent[] {
  return [
    event('perf.env', { source: 'sdk', build: 'development', timeOrigin: 1_700_000_000_000, entryTypes: ['event', 'layout-shift', 'long-animation-frame', 'resource', 'navigation', 'paint', 'largest-contentful-paint', 'mark', 'measure'], react: { version: '19.2.3', profiling: true } }),
    event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/?perf=lcp', start: 0 }),
    event('perf.metric', { name: 'TTFB', value: 18, rating: 'good', id: 'v1', navigation: 0, attribution: { waiting: 1, cache: 0, dns: 0, connection: 0, request: 17 } }),
    event('perf.metric', { name: 'FCP', value: 252, rating: 'good', id: 'v2', navigation: 0, attribution: { ttfb: 18, toFcp: 234 } }),
    event('perf.metric', {
      name: 'LCP',
      value: 2_880,
      rating: 'needs-improvement',
      id: 'v3',
      navigation: 0,
      attribution: { target: 'div#root > main.page > img.perf-hero', url: 'http://localhost:5173/api/slow-image', ttfb: 18, loadDelay: 214, loadDuration: 2_612, renderDelay: 36 },
    }),
    event('perf.resources', {
      entries: [
        { url: 'http://localhost:5173/@vite/client', type: 'script', start: 20, duration: 12, dev: true },
        { url: 'http://localhost:5173/src/main.tsx', type: 'script', start: 30, duration: 15, dev: true },
        { url: 'http://localhost:5173/api/slow-image', type: 'img', start: 232, duration: 2_612, dns: 0, connect: 0, waiting: 2_600, download: 12, transfer: 177_000, size: 177_000, protocol: 'http/1.1', status: 200 },
        { url: 'http://localhost:5173/api/users', type: 'fetch', start: 240, duration: 4, dns: 0, connect: 0, waiting: 3, download: 1, transfer: 521 },
      ],
    }),
    event('perf.render', {
      commits: [
        {
          start: 4_540,
          duration: 615,
          components: [
            { name: 'ProductRow', self: 603, total: 603, count: 3_000, mounts: 3_000 },
            { name: 'ProductList', self: 11, total: 615, count: 1, mounts: 1 },
            { name: 'Performance', self: 0.4, total: 615, count: 1 },
          ],
        },
      ],
    }),
    event('perf.frame', {
      type: 'loaf',
      start: 4_235,
      duration: 962,
      blocking: 911,
      renderStart: 5_197,
      styleStart: 5_197,
      scripts: [
        { invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: 'http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1', fn: 'dispatchDiscreteEvent', char: 4_100, start: 4_237, duration: 923 },
      ],
    }),
    event('perf.frame', {
      type: 'loaf',
      start: 8_750,
      duration: 120,
      blocking: 70,
      scripts: [{ invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', url: 'http://localhost:5173/src/Performance.tsx', fn: 'crunchNumbers', char: 2_870, start: 8_750, duration: 120 }],
    }),
    event('perf.interaction', { id: 11, type: 'click', target: SAVE, start: 4_235, duration: 968, inputDelay: 0.5, processing: 924, presentation: 43 }),
    event('perf.interaction', { id: 12, type: 'click', target: BANNER, start: 6_720, duration: 16, inputDelay: 0, processing: 1.3, presentation: 14.7 }),
    event('perf.interaction', { id: 13, type: 'keydown', target: { selector: 'input#search', text: 'Search' }, start: 7_100, duration: 232, inputDelay: 6, processing: 178, presentation: 48 }),
    event('perf.metric', {
      name: 'INP',
      value: 968,
      rating: 'poor',
      id: 'v4',
      navigation: 0,
      attribution: { target: 'button#slow-save', type: 'pointer', time: 4_235, inputDelay: 0.5, processing: 924, presentation: 43 },
    }),
    event('perf.shift', { start: 5_200, value: 0.02, hadRecentInput: true, sources: [{ target: { selector: 'div#root > main.page > p.status:nth-of-type(1)' }, from: [0, 800, 600, 40], to: [0, 61, 600, 0] }] }),
    event('perf.shift', {
      start: 7_330,
      value: 0.12,
      hadRecentInput: false,
      sources: [{ target: { selector: 'div#root > main.page > ul.perf-list' }, from: [24, 300, 900, 4_000], to: [24, 420, 900, 4_000] }],
    }),
    event('perf.metric', { name: 'CLS', value: 0.12, rating: 'needs-improvement', id: 'v5', navigation: 0, attribution: { target: 'div#root > main.page > ul.perf-list', time: 7_330, value: 0.12 } }),
    event('perf.timing', { kind: 'mark', name: 'example:checkout-start', start: 9_540 }),
    event('perf.timing', { kind: 'measure', name: 'example:checkout', start: 9_540, duration: 30, detail: { items: 3 } }),
  ];
}

/** The same page as a production build (`vite build`): one bundle with minified names, no React render times. */
export const BUNDLE = 'http://localhost:4173/assets/index-DD0ElSgU.js';
export function productionEvents(): CapybaraEvent[] {
  return [
    event('perf.env', { source: 'sdk', build: 'production', timeOrigin: 1_700_000_000_000, entryTypes: ['event', 'layout-shift', 'long-animation-frame', 'resource', 'navigation', 'paint', 'largest-contentful-paint'], react: { version: '19.2.3', profiling: false } }),
    event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:4173/', start: 0 }),
    event('perf.frame', {
      type: 'loaf',
      start: 4_659,
      duration: 644,
      blocking: 594,
      scripts: [
        { invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: BUNDLE, fn: 'cp', char: 311_206, start: 4_662, duration: 604 },
        { invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', url: BUNDLE, char: 324_016, start: 5_270, duration: 20 },
      ],
    }),
    event('perf.interaction', { id: 21, type: 'click', target: { selector: 'button#slow-save', text: 'Slow click (300 ms)', component: 'Ba', handler: 'd' }, start: 4_660, duration: 640, inputDelay: 2, processing: 607, presentation: 31 }),
  ];
}

/** What Safari 27 sent for the same page: it reports no layout shifts and no long animation frames. */
export function safariEvents(): CapybaraEvent[] {
  return [
    event('perf.env', { source: 'sdk', build: 'development', timeOrigin: 1_700_000_000_000, entryTypes: ['event', 'first-input', 'largest-contentful-paint', 'mark', 'measure', 'navigation', 'paint', 'resource'], react: { profiling: true } }),
    event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/?perf=lcp', start: 0 }),
    event('perf.metric', { name: 'TTFB', value: 6, rating: 'good', id: 'v1', navigation: 0, attribution: { waiting: 1, cache: 0, dns: 0, connection: 0, request: 5 } }),
    event('perf.metric', { name: 'FCP', value: 175, rating: 'good', id: 'v2', navigation: 0, attribution: { ttfb: 6, toFcp: 169 } }),
    event('perf.metric', {
      name: 'LCP',
      value: 2_800,
      rating: 'needs-improvement',
      id: 'v3',
      navigation: 0,
      attribution: { target: 'div#root > main.page > img.perf-hero', url: 'http://localhost:5173/api/slow-image', ttfb: 6, loadDelay: 149, loadDuration: 2_605, renderDelay: 40 },
    }),
    event('perf.render', {
      commits: [
        {
          start: 5_485,
          duration: 6_006,
          components: [
            { name: 'ProductRow', self: 6_000, total: 6_000, count: 3_000, mounts: 3_000 },
            { name: 'ProductList', self: 5, total: 6_005, count: 1, mounts: 1 },
            { name: 'Performance', self: 1, total: 6_006, count: 1 },
          ],
        },
      ],
    }),
    event('perf.interaction', { id: 452, type: 'click', target: SAVE, start: 5_181, duration: 6_368, inputDelay: 0, processing: 6_319, presentation: 49 }),
    event('perf.metric', {
      name: 'INP',
      value: 6_368,
      rating: 'poor',
      id: 'v4',
      navigation: 0,
      attribution: { target: 'button#slow-save', type: 'pointer', time: 5_181, inputDelay: 0, processing: 6_319, presentation: 49 },
    }),
  ];
}

export function perfSession(events: CapybaraEvent[], info: Partial<SessionInfo> = {}, connected = true): SessionState {
  const base: SessionState = {
    meta: {
      info: {
        id: 'web1',
        appName: 'Example web app',
        platform: 'web',
        sdk: { name: '@capybara-devtools/web', version: '0.9.0' },
        startedAt: 1_700_000_000_000,
        url: 'http://localhost:5173/?perf=lcp',
        plugins: ['console', 'network', 'storage', 'state', 'performance'],
        ...info,
      },
      connected,
      lastSeen: 0,
      eventCount: events.length,
    },
    loaded: true,
    ...emptySessionModel(),
  };
  return applySessionEvents(base, events);
}
