import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  clearPerfRecords,
  emptySessionModel,
  inNavigation,
  navigationAt,
  overlapping,
  rateMetric,
  topComponents,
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

  it('rates values on Google thresholds, the boundary still in the better band', () => {
    expect(rateMetric('LCP', 2500)).toBe('good');
    expect(rateMetric('INP', 201)).toBe('needs-improvement');
    expect(rateMetric('CLS', 0.25)).toBe('needs-improvement');
    expect(rateMetric('TTFB', 1801)).toBe('poor');
  });
});
