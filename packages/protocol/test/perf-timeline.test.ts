import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  emptySessionModel,
  resourceGroup,
  timelineOf,
  timelineSteps,
  timelineWindow,
  type CapybaraEvent,
  type EventPayloads,
  type PerfResource,
  type TimelineLane,
} from '../src/index.js';

let seq = 0;
const event = <K extends keyof EventPayloads>(kind: K, payload: EventPayloads[K]) =>
  ({ seq: ++seq, ts: 1_000 + seq, kind, payload }) as CapybaraEvent;
const sliceOf = (events: CapybaraEvent[]) => applySessionEvents(emptySessionModel(), events, {}).perf;

const site = 'http://localhost:5173';
const modules = (count: number): PerfResource[] =>
  Array.from({ length: count }, (_, i) => ({ url: `${site}/src/module-${i}.tsx`, type: 'script', start: 40 + i * 6, duration: 8 + (i % 7) * 3, dev: true }));

// The website's demo app: a page load that paints its hero image at 2.9 s, then a route change at 6 s.
const pageLoad = () => [
  event('perf.navigation', { id: 1, type: 'navigate', url: `${site}/`, start: 0, timing: { requestStart: 4, responseStart: 300, responseEnd: 306, domContentLoaded: 1_020, load: 3_060 } }),
  event('perf.metric', { name: 'TTFB', value: 300, rating: 'good', id: 't', navigation: 1 }),
  event('perf.metric', { name: 'FCP', value: 1_200, rating: 'good', id: 'f', navigation: 1 }),
  event('perf.metric', {
    name: 'LCP',
    value: 2_900,
    rating: 'needs-improvement',
    id: 'l',
    navigation: 1,
    attribution: { target: 'img.hero', url: `${site}/images/hero.jpg`, ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 280 },
  }),
  event('perf.resources', {
    entries: [
      ...modules(118),
      { url: `${site}/fonts/inter-var.woff2`, type: 'css', start: 360, duration: 128 },
      { url: `${site}/images/hero.jpg`, type: 'img', start: 720, duration: 1_900 },
      { url: `${site}/images/bg.png`, type: 'css', start: 800, duration: 60 },
      { url: `${site}/api/me`, type: 'fetch', start: 1_300, duration: 31 },
      { url: 'https://api.example.dev/v1/products', type: 'fetch', start: 1_320, duration: 648 },
    ],
  }),
  event('perf.frame', { type: 'loaf', start: 212, duration: 260, blocking: 210, scripts: [] }),
  event('perf.frame', { type: 'loaf', start: 1_960, duration: 132, blocking: 82, scripts: [] }),
  event('perf.shift', { start: 2_951, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner' } }] }),
  event('perf.shift', { start: 3_402, value: 0.03, hadRecentInput: true, sources: [] }),
  event('perf.interaction', { id: 9, type: 'click', target: { selector: 'button.menu' }, start: 2_104, duration: 56, inputDelay: 6, processing: 34, presentation: 16 }),
  event('perf.render', { commits: [{ start: 640, duration: 48, components: [{ name: 'App', self: 6, total: 48, count: 1 }] }] }),
  event('perf.timing', { kind: 'mark', name: 'app:boot', start: 412 }),
  event('perf.timing', { kind: 'measure', name: 'products:load', start: 1_320, duration: 640 }),
];
const route = () => [
  event('perf.navigation', { id: 2, type: 'soft-navigation', url: `${site}/cart`, start: 6_000 }),
  event('perf.metric', { name: 'LCP', value: 400, rating: 'good', id: 'l2', navigation: 2 }),
  event('perf.interaction', { id: 30, type: 'click', target: { selector: 'a.cart' }, start: 6_010, duration: 168, inputDelay: 5, processing: 121, presentation: 42 }),
];

const lane = (lanes: TimelineLane[], kind: TimelineLane['kind'], group?: string) => lanes.find((one) => one.kind === kind && one.group === group);

describe('perf timeline', () => {
  it('marks when the load reached each step and opens on the load, with a tenth more after it', () => {
    const slice = sliceOf(pageLoad());
    const timeline = timelineOf(slice, slice.navigations[0]!);
    expect(timeline.marks.map((mark) => [mark.name, mark.at])).toEqual([
      ['TTFB', 300],
      ['DOMContentLoaded', 1_020],
      ['FCP', 1_200],
      ['LCP', 2_900],
      ['Load', 3_060],
    ]);
    expect([timeline.start, timeline.end]).toEqual([0, 3_402]);
    expect(timeline.loaded).toBeCloseTo(3_366);
    expect([timeline.from, timeline.to]).toEqual([0, timeline.loaded]);
  });

  it('puts resources in lanes by what they are, fonts and images that CSS loaded included', () => {
    expect(resourceGroup({ type: 'css', url: `${site}/fonts/a.woff2?v=3` })).toBe('font');
    expect(resourceGroup({ type: 'css', url: `${site}/img/bg.png` })).toBe('image');
    expect(resourceGroup({ type: 'link', url: `${site}/main.css` })).toBe('style');
    expect(resourceGroup({ type: 'xmlhttprequest', url: `${site}/api` })).toBe('fetch');
    expect(resourceGroup({ type: 'other', url: `${site}/favicon.ico` })).toBe('image');

    const slice = sliceOf(pageLoad());
    const { lanes } = timelineOf(slice, slice.navigations[0]!);
    expect(lanes.map((one) => one.group ?? one.kind)).toEqual(['document', 'script', 'font', 'image', 'fetch', 'frames', 'shifts', 'interactions', 'commits', 'timings']);
    expect(lane(lanes, 'document')!.items[0]).toMatchObject({ from: 4, to: 306 });
    expect(lane(lanes, 'resources', 'image')!.total).toBe(2);
    expect(timelineOf(slice, slice.navigations[0]!, { resourceGroups: false }).lanes.filter((one) => one.kind === 'resources')).toHaveLength(1);
    expect(lane(timelineOf(slice, slice.navigations[0]!, { hideDev: true }).lanes, 'resources', 'script')).toBeUndefined();
  });

  it('draws boxes closer than a column apart as one, and parts them again when zoomed in', () => {
    const slice = sliceOf(pageLoad());
    const navigation = slice.navigations[0]!;
    // 118 modules, three or four loading at once: four rows, most of them in a few long boxes.
    const scripts = lane(timelineOf(slice, navigation, { from: 0, to: 4_000 }).lanes, 'resources', 'script')!;
    expect(scripts.total).toBe(118);
    expect(scripts.rows).toBe(4);
    expect(scripts.items.length).toBeLessThan(30);
    expect(scripts.items.reduce((sum, item) => sum + item.count, 0)).toBe(118);
    expect(Math.max(...scripts.items.map((item) => item.count))).toBeGreaterThan(20);

    const zoomed = lane(timelineOf(slice, navigation, { from: 40, to: 100 }).lanes, 'resources', 'script')!;
    expect(zoomed.items.length).toBeGreaterThan(5);
    expect(zoomed.items.every((item) => item.count === 1 && item.entry !== undefined)).toBe(true);
    expect(zoomed.total).toBe(zoomed.items.length);
    // An entry never sits over another of its row.
    for (const row of [0, 1, 2, 3]) {
      const inRow = zoomed.items.filter((item) => item.row === row);
      for (let i = 1; i < inRow.length; i++) expect(inRow[i]!.from).toBeGreaterThanOrEqual(inRow[i - 1]!.to);
    }
  });

  it('never merges a long box with a short one beside it, nor a mark with a measure that starts with it', () => {
    const slice = sliceOf([
      event('perf.navigation', { id: 1, type: 'navigate', url: `${site}/`, start: 0 }),
      event('perf.resources', { entries: [{ url: `${site}/big.js`, type: 'script', start: 0, duration: 1_000 }, { url: `${site}/tiny.js`, type: 'script', start: 1_001, duration: 1 }] }),
      event('perf.timing', { kind: 'mark', name: 'checkout-start', start: 900 }),
      event('perf.timing', { kind: 'measure', name: 'checkout', start: 900, duration: 30 }),
    ]);
    const timeline = timelineOf(slice, slice.navigations[0]!, { from: 0, to: 2_000, columns: 10 });
    expect(lane(timeline.lanes, 'resources', 'script')!.items.map((item) => item.count)).toEqual([1, 1]);
    const marks = lane(timeline.lanes, 'timings')!;
    expect(marks.rows).toBe(2);
    expect(marks.items.map((item) => [item.row, item.count])).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it('merges into the row that frees up first once a lane has four rows', () => {
    const together: PerfResource[] = Array.from({ length: 6 }, (_, i) => ({ url: `${site}/img/${i}.png`, type: 'img', start: 100 + i, duration: 500 - i * 10 }));
    const slice = sliceOf([event('perf.navigation', { id: 1, type: 'navigate', url: `${site}/`, start: 0 }), event('perf.resources', { entries: together })]);
    const images = lane(timelineOf(slice, slice.navigations[0]!, { from: 0, to: 700 }).lanes, 'resources', 'image')!;
    expect(images.rows).toBe(4);
    expect(images.items.reduce((sum, item) => sum + item.count, 0)).toBe(6);
    expect(images.items.filter((item) => item.count > 1)).toHaveLength(1);
  });

  it('keeps a lane of thousands of resources to the number of columns', () => {
    const many: PerfResource[] = Array.from({ length: 5_000 }, (_, i) => ({ url: `${site}/api/item/${i}`, type: 'fetch', start: i * 7, duration: 3 }));
    const slice = sliceOf([event('perf.navigation', { id: 1, type: 'navigate', url: `${site}/`, start: 0 }), event('perf.resources', { entries: many.slice(0, 100) }), ...Array.from({ length: 49 }, (_, i) => event('perf.resources', { entries: many.slice((i + 1) * 100, (i + 2) * 100) }))]);
    const fetches = lane(timelineOf(slice, slice.navigations[0]!, { columns: 240, from: 0, to: 35_000 }).lanes, 'resources', 'fetch')!;
    expect(fetches.total).toBe(5_000);
    expect(fetches.items.length).toBeLessThanOrEqual(240);
    expect(fetches.items.reduce((sum, item) => sum + item.count, 0)).toBe(5_000);
  });

  it('mutes shifts right after input, and dims what the search does not match', () => {
    const slice = sliceOf(pageLoad());
    const navigation = slice.navigations[0]!;
    const shifts = lane(timelineOf(slice, navigation, { from: 0, to: 3_402 }).lanes, 'shifts')!;
    expect(shifts.items.map((item) => [item.from, item.muted === true])).toEqual([
      [2_951, false],
      [3_402, true],
    ]);
    // One column of the whole load holds both: the box is not muted, as one of them counts toward CLS.
    expect(lane(timelineOf(slice, navigation, { from: 0, to: 3_402, columns: 2 }).lanes, 'shifts')!.items).toEqual([expect.objectContaining({ count: 2, weight: 0.12 })]);
    expect(lane(timelineOf(slice, navigation, { from: 0, to: 3_402, columns: 2 }).lanes, 'shifts')!.items[0]!.muted).toBeUndefined();

    const searched = timelineOf(slice, navigation, { matches: (kind, entry) => kind === 'resources' && 'url' in entry && entry.url.includes('hero') });
    const images = lane(searched.lanes, 'resources', 'image')!;
    expect(images.items.find((item) => item.entry && 'url' in item.entry && item.entry.url.endsWith('hero.jpg'))!.dim).toBeUndefined();
    expect(lane(searched.lanes, 'frames')!.items.every((item) => item.dim)).toBe(true);
  });

  it('keeps a route to its own entries and time', () => {
    const slice = sliceOf([...pageLoad(), ...route()]);
    const timeline = timelineOf(slice, slice.navigations[1]!);
    expect(timeline.marks).toEqual([{ name: 'LCP', at: 6_400 }]);
    expect([timeline.start, timeline.from]).toEqual([6_000, 6_000]);
    expect(lane(timeline.lanes, 'interactions')!.items.map((item) => item.entry && 'id' in item.entry && item.entry.id)).toEqual([30]);
    expect(lane(timeline.lanes, 'resources', 'script')).toBeUndefined();
    // The page load ends where the route starts.
    expect(lane(timelineOf(slice, slice.navigations[0]!, { from: 0, to: 9_000 }).lanes, 'interactions')!.total).toBe(1);
  });

  it('shows the whole session when no navigation is picked, with a mark where each route began', () => {
    const slice = sliceOf([...pageLoad(), ...route()]);
    const timeline = timelineOf(slice, undefined, { from: 0, to: 7_000 });
    expect(timeline.marks.filter((mark) => mark.name === 'Route')).toEqual([{ name: 'Route', at: 6_000, label: '/cart' }]);
    expect(timeline.marks.find((mark) => mark.name === 'LCP')!.at).toBe(2_900);
    expect([timeline.start, timeline.end]).toEqual([0, 6_178]);
    expect(timeline.loaded).toBeCloseTo(3_366);
    expect(lane(timeline.lanes, 'interactions')!.total).toBe(2);
  });

  it('zooms around a point, pans and selects within the navigation, never narrower than 50 ms', () => {
    const view = { from: 0, to: 4_000, start: 0, end: 8_000, loaded: 3_300 };
    expect(timelineWindow(view, { zoom: 2 })).toEqual({ from: 1_000, to: 3_000 });
    expect(timelineWindow(view, { zoom: 2, at: 1_000 })).toEqual({ from: 500, to: 2_500 });
    expect(timelineWindow(view, { zoom: 0.25 })).toEqual({ from: 0, to: 8_000 });
    expect(timelineWindow(view, { pan: 0.5 })).toEqual({ from: 2_000, to: 6_000 });
    expect(timelineWindow(view, { pan: -1 })).toEqual({ from: 0, to: 4_000 });
    expect(timelineWindow({ ...view, from: 6_000, to: 8_000 }, { pan: 1 })).toEqual({ from: 6_000, to: 8_000 });
    expect(timelineWindow(view, { select: [0.75, 0.25] })).toEqual({ from: 1_000, to: 3_000 });
    expect(timelineWindow(view, { select: [0.5, 0.5] })).toEqual({ from: 1_975, to: 2_025 });
    expect(timelineWindow({ ...view, from: 1_000, to: 1_060 }, { zoom: 10 })).toEqual({ from: 1_005, to: 1_055 });
    expect(timelineWindow(view, 'loaded')).toEqual({ from: 0, to: 3_300 });
    expect(timelineWindow(view, 'all')).toEqual({ from: 0, to: 8_000 });
  });

  it('tells the load as steps in order: resources loaded together as one, the LCP image named', () => {
    const slice = sliceOf(pageLoad());
    const { steps, omitted } = timelineSteps(slice, slice.navigations[0]!);
    expect(omitted).toBe(0);
    expect(steps.map((step) => [step.kind, step.at])).toEqual([
      ['resources', 40],
      ['frame', 212],
      ['mark', 300],
      ['resources', 360],
      ['timing', 412],
      ['commit', 640],
      ['resources', 720],
      ['mark', 1_020],
      ['mark', 1_200],
      ['resources', 1_300],
      ['timing', 1_320],
      ['frame', 1_960],
      ['interaction', 2_104],
      ['mark', 2_900],
      ['shift', 2_951],
      ['mark', 3_060],
    ]);
    expect(steps[0]).toMatchObject({ group: 'script', count: 118, dev: true });
    expect(steps.find((step) => step.kind === 'resources' && step.group === 'image')).toMatchObject({ count: 2, lcp: true, slowest: { url: `${site}/images/hero.jpg` } });
    expect(steps.find((step) => step.kind === 'resources' && step.group === 'fetch')).toMatchObject({ count: 2, slowest: { url: 'https://api.example.dev/v1/products' } });
  });

  it('keeps the marks and the longest steps within the limit, and counts the rest', () => {
    const slice = sliceOf(pageLoad());
    const { steps, omitted } = timelineSteps(slice, slice.navigations[0]!, { limit: 8 });
    expect(steps).toHaveLength(8);
    expect(omitted).toBe(8);
    expect(steps.filter((step) => step.kind === 'mark')).toHaveLength(5);
    expect(steps.map((step) => step.kind)).toContain('resources');
    expect(steps.some((step) => step.kind === 'resources' && step.lcp)).toBe(true);
    expect(steps.map((step) => step.at)).toEqual([...steps.map((step) => step.at)].sort((a, b) => a - b));
  });
});
