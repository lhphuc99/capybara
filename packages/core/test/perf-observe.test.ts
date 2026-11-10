// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observePerformance, type ObserveOptions, type WebVitalsLike } from '../src/index.js';

type Entry = Record<string, any>;
type Recorded = { kind: string; payload: any };

/** Stands in for the browser's observer: tests push entries of a type to the observers watching it. */
class FakeObserver {
  static supportedEntryTypes = ['event', 'layout-shift', 'long-animation-frame', 'resource', 'navigation', 'mark', 'measure', 'soft-navigation'];
  static instances: FakeObserver[] = [];
  type: string | undefined;
  options: Record<string, unknown> = {};
  constructor(private readonly callback: (list: { getEntries(): Entry[] }) => void) {
    FakeObserver.instances.push(this);
  }
  observe(options: { type: string }) {
    this.type = options.type;
    this.options = options;
  }
  disconnect() {
    this.type = undefined;
  }
  static push(type: string, ...entries: Entry[]) {
    for (const observer of FakeObserver.instances) if (observer.type === type) observer.callback({ getEntries: () => entries });
  }
}

const teardowns: Array<() => void> = [];
beforeEach(() => {
  FakeObserver.instances = [];
  vi.stubGlobal('PerformanceObserver', FakeObserver);
  vi.useFakeTimers();
  document.body.innerHTML = '';
});
afterEach(() => {
  for (const teardown of teardowns.splice(0)) teardown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(overrides: Partial<ObserveOptions> = {}, observe: typeof observePerformance = observePerformance) {
  const events: Recorded[] = [];
  let online = true;
  const stop = observe((kind, payload) => events.push({ kind, payload }), () => online, {
    threshold: 16,
    ignore: [],
    resources: true,
    devModules: false,
    react: true,
    ...overrides,
  });
  teardowns.push(stop);
  const of = (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload);
  return {
    events,
    of,
    stop,
    offline: () => (online = false),
    online: () => (online = true),
    flush: () => vi.advanceTimersByTime(1_000),
  };
}

const event = (name: string, interactionId: number, startTime: number, duration: number, processingStart: number, processingEnd: number, target: Element | null = null) => ({
  entryType: 'event',
  name,
  interactionId,
  startTime,
  duration,
  processingStart,
  processingEnd,
  target,
});

function button(id: string, text: string) {
  const element = document.createElement('button');
  element.id = id;
  element.textContent = text;
  document.body.append(element);
  return element;
}

describe('observePerformance', () => {
  it('takes the events of one tap together, with the three phases of its slowest part', () => {
    const run = start();
    const save = button('save', 'Save');
    FakeObserver.push('event', event('pointerdown', 7, 1000, 176, 1002.6, 1002.8, save), event('pointerup', 7, 1090, 88, 1092, 1092.2, save));
    FakeObserver.push('event', event('click', 7, 1091, 88, 1092.3, 1150, save));
    run.flush();
    expect(run.of('perf.interaction')).toEqual([
      {
        id: 7,
        type: 'click',
        target: { selector: 'button#save', text: 'Save' },
        start: 1000,
        duration: 176,
        inputDelay: 2.6,
        processing: 147.4,
        presentation: 26,
      },
    ]);
  });

  it('names the React component and handler behind the element, and never reads what is typed', () => {
    const run = start();
    const save = button('save', 'Save');
    const PerfLab = () => null;
    Object.assign(save, {
      __reactFiber$x1: { tag: 5, memoizedProps: { onClick: function onSave() {} }, return: { tag: 0, type: PerfLab, return: null } },
    });
    // The gesture's first event names the target, yet the handler found is the click's.
    const field = document.createElement('input');
    field.value = 'secret text';
    document.body.append(field);
    FakeObserver.push('event', event('pointerdown', 3, 10, 48, 11, 11.5, save), event('click', 3, 11, 48, 12, 40, save), event('keydown', 4, 100, 40, 101, 120, field));
    run.flush();
    const [click, key] = run.of('perf.interaction');
    expect(click.target).toEqual({ selector: 'button#save', text: 'Save', component: 'PerfLab', handler: 'onSave' });
    expect(key.target).toEqual({ selector: 'input' });
  });

  it('leaves the time a key or button was held down out of the interaction', () => {
    const run = start();
    const save = button('save', 'Save');
    // A key held for 300 ms: its release is handled frames later. The key press itself was quick.
    FakeObserver.push('event', event('keydown', 5, 100, 24, 100.5, 110, save));
    FakeObserver.push('event', event('keyup', 5, 400, 16, 400.2, 401, save));
    // A button held for 300 ms, whose click handler is the slow part.
    FakeObserver.push('event', event('pointerdown', 6, 1000, 16, 1001, 1002, save));
    FakeObserver.push('event', event('pointerup', 6, 1300, 320, 1300.5, 1300.6, save), event('click', 6, 1300, 320, 1301, 1600, save));
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([
      { id: 5, type: 'keydown', start: 100, duration: 24, inputDelay: 0.5, processing: 9.5, presentation: 14 },
      { id: 6, type: 'click', start: 1300, duration: 320, inputDelay: 0.5, processing: 299.5, presentation: 20 },
    ]);
  });

  it('keeps the phases within the duration when a release is handled after the paint', () => {
    const run = start();
    const save = button('save', 'Save');
    // The keydown's work took 968 ms; its keyup, sent meanwhile, was handled only after the frame was painted.
    FakeObserver.push('event', event('keydown', 7, 16_465, 968, 16_465.1, 17_400, save), event('keyup', 7, 16_466, 1_104, 17_568, 17_569.3, save));
    run.flush();
    const [interaction] = run.of('perf.interaction');
    expect(interaction).toMatchObject({ id: 7, start: 16_466, duration: 1_104 });
    expect(interaction.inputDelay + interaction.processing + interaction.presentation).toBeCloseTo(interaction.duration, 1);
  });

  it('finds the click handler of a button pressed with the keyboard', () => {
    const run = start();
    const save = button('save', 'Save');
    Object.assign(save, { __reactFiber$x1: { tag: 5, memoizedProps: { onClick: function onSave() {} }, return: null } });
    // Enter on a focused button: the key press comes first, and the click it causes is part of the same interaction.
    FakeObserver.push('event', event('keydown', 9, 10, 48, 11, 40, save), event('click', 9, 12, 40, 13, 39, save), event('keyup', 9, 60, 16, 61, 62, save));
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([{ id: 9, type: 'click', target: { selector: 'button#save', text: 'Save', handler: 'onSave' } }]);
  });

  it('names a field by its label, leaving out what is in the field', () => {
    const run = start();
    document.body.innerHTML = '<label><input type="checkbox" id="fast"> Fast version</label><label>Notes <textarea id="notes">secret text</textarea></label>';
    const box = document.querySelector('#fast')!;
    const notes = document.querySelector('#notes')!;
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, box), event('keydown', 2, 100, 40, 101, 120, notes));
    run.flush();
    const [click, key] = run.of('perf.interaction');
    expect(click.target).toEqual({ selector: 'input#fast', text: 'Fast version' });
    expect(key.target).toEqual({ selector: 'textarea#notes', text: 'Notes' });
  });

  it('describes elements without an id by their place among siblings', () => {
    const run = start();
    document.body.innerHTML = '<section class="lab"><button>One</button><button class="qty-plus">Two</button></section>';
    const second = document.querySelectorAll('button')[1]!;
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, second));
    run.flush();
    expect(run.of('perf.interaction')[0].target.selector).toBe('section.lab > button.qty-plus:nth-of-type(2)');
    expect(document.querySelector(run.of('perf.interaction')[0].target.selector)).toBe(second);
  });

  it('drops quick interactions and events outside one, and limits a batch', () => {
    const run = start({ threshold: 40 });
    // A mouseup of the same click comes without an interaction id, as do hovers: INP leaves them out too.
    FakeObserver.push('event', event('click', 1, 10, 32, 12, 20), event('mouseup', 0, 9, 120, 10, 11), event('mouseover', 0, 60, 160, 61, 90));
    run.flush();
    expect(run.of('perf.interaction')).toEqual([]);

    const burst = Array.from({ length: 25 }, (_, i) => event('keydown', 100 + i, 1_000 + i * 10, 48 + i, 1_001 + i * 10, 1_020 + i * 10));
    FakeObserver.push('event', ...burst);
    run.flush();
    const sent = run.of('perf.interaction');
    expect(sent).toHaveLength(20);
    // The slowest are kept, in time order, and the first carries how many were skipped.
    expect(sent.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, i) => 105 + i));
    expect(sent[0].skipped).toBe(5);
    expect(sent[1].skipped).toBeUndefined();
  });

  it('holds everything until Capybara is connected, then sends it in one batch', () => {
    const run = start();
    run.offline();
    FakeObserver.push('event', event('click', 1, 10, 64, 12, 40));
    FakeObserver.push('mark', { entryType: 'mark', name: 'app:boot', startTime: 410 });
    run.flush();
    run.flush();
    expect(run.events).toEqual([]);
    run.online();
    run.flush();
    expect(run.events.map((event) => event.kind)).toEqual(['perf.interaction', 'perf.timing']);
  });

  it('keeps the longest scripts of a long frame, and the frames during a slow interaction first', () => {
    const run = start();
    const script = (fn: string, duration: number) => ({ invoker: 'DIV#root.onclick', invokerType: 'event-listener', sourceURL: 'http://localhost:5173/src/App.tsx', sourceFunctionName: fn, sourceCharPosition: 120, startTime: 5_000, duration, forcedStyleAndLayoutDuration: 0, pauseDuration: 0 });
    const frames: Entry[] = Array.from({ length: 12 }, (_, i) => ({ entryType: 'long-animation-frame', startTime: i * 100, duration: 60 + i, blockingDuration: 10, renderStart: 0, styleAndLayoutStart: 0, scripts: [] }));
    frames.push({ entryType: 'long-animation-frame', startTime: 5_000, duration: 55, blockingDuration: 5, renderStart: 5_050, styleAndLayoutStart: 5_052, scripts: Array.from({ length: 12 }, (_, i) => script(`f${i}`, 6 + i)) });
    FakeObserver.push('long-animation-frame', ...frames);
    FakeObserver.push('event', event('click', 9, 4_990, 240, 4_995, 5_200));
    run.flush();
    const sent = run.of('perf.frame');
    expect(sent).toHaveLength(10);
    const during = sent.find((frame) => frame.start === 5_000);
    expect(during.scripts).toHaveLength(10);
    expect(during.scripts[0]).toEqual({ invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: 'http://localhost:5173/src/App.tsx', fn: 'f11', char: 120, start: 5_000, duration: 17 });
    expect(sent[0].skipped).toBe(3);
  });

  it('sends resources in batches, marks dev-server modules, leaves out dev tools, and tells hidden timing', () => {
    const run = start({ devModules: true, ignore: [{ source: '/_next/webpack-hmr', flags: '' }] });
    const resource = (name: string, initiatorType: string, extra: Entry = {}) => ({
      entryType: 'resource',
      name,
      initiatorType,
      startTime: 10,
      duration: 30,
      domainLookupStart: 0,
      domainLookupEnd: 0,
      connectStart: 0,
      connectEnd: 0,
      secureConnectionStart: 0,
      requestStart: 12,
      responseStart: 30,
      responseEnd: 40,
      transferSize: 300,
      decodedBodySize: 1_000,
      nextHopProtocol: 'http/1.1',
      ...extra,
    });
    FakeObserver.push(
      'resource',
      resource(`${location.origin}/src/main.tsx`, 'script'),
      resource('https://cdn.example.test/hero.jpg', 'img', { requestStart: 0, responseStart: 0 }),
      resource(`${location.origin}/_next/webpack-hmr?page=/`, 'other'),
      ...Array.from({ length: 120 }, (_, i) => resource(`${location.origin}/api/item/${i}`, 'fetch')),
    );
    run.flush();
    const batches = run.of('perf.resources');
    expect(batches.map((batch) => batch.entries.length)).toEqual([100, 22]);
    const [main, hero] = batches[0].entries;
    expect(main).toMatchObject({ type: 'script', dev: true, waiting: 18, download: 10, dns: 0, transfer: 300, size: 1_000 });
    expect(hero).toEqual({ url: 'https://cdn.example.test/hero.jpg', type: 'img', start: 10, duration: 30, transfer: 300, size: 1_000, protocol: 'http/1.1' });
    expect(batches.flatMap((batch) => batch.entries).some((entry) => entry.url.includes('webpack-hmr'))).toBe(false);
  });

  it('sends the page load once, route changes as they come, and leaves out React\'s own measures', () => {
    const run = start();
    const load = { entryType: 'navigation', name: 'http://localhost:5173/', navigationId: 578, type: 'navigate', activationStart: 0, requestStart: 2, responseStart: 16.9, responseEnd: 20, domInteractive: 200, domContentLoadedEventEnd: 210, loadEventEnd: 300, domainLookupStart: 1, domainLookupEnd: 1, connectStart: 1, connectEnd: 2, transferSize: 900, nextHopProtocol: 'http/1.1' };
    FakeObserver.push('navigation', load);
    FakeObserver.push('navigation', load);
    FakeObserver.push('soft-navigation', { entryType: 'soft-navigation', name: 'http://localhost:5173/?page=1', navigationId: 585, startTime: 3_300 });
    FakeObserver.push(
      'measure',
      { entryType: 'measure', name: 'products:load', startTime: 1_320, duration: 640, detail: { count: 3 } },
      { entryType: 'measure', name: 'Render', startTime: 10, duration: 2, detail: { devtools: { track: 'Scheduler ⚛' } } },
      { entryType: 'measure', name: '​App', startTime: 10, duration: 2, detail: null },
    );
    run.flush();
    expect(run.of('perf.navigation')).toEqual([
      {
        id: 578,
        type: 'navigate',
        url: 'http://localhost:5173/',
        start: 0,
        timing: { requestStart: 2, responseStart: 16.9, responseEnd: 20, domInteractive: 200, domContentLoaded: 210, load: 300, dns: 0, connect: 1, transferSize: 900, protocol: 'http/1.1' },
      },
      { id: 585, type: 'soft-navigation', url: 'http://localhost:5173/?page=1', start: 3_300 },
    ]);
    expect(run.of('perf.timing')).toEqual([{ kind: 'measure', name: 'products:load', start: 1_320, duration: 640, detail: { count: 3 } }]);
  });

  it('turns Web Vitals into compact metrics, and gives a restore from the back/forward cache its own navigation', () => {
    const reports: Record<string, (metric: any) => void> = {};
    const options: Record<string, any> = {};
    const vitals = Object.fromEntries(
      ['onLCP', 'onINP', 'onCLS', 'onFCP', 'onTTFB'].map((name) => [
        name,
        (report: (metric: any) => void, opts: object) => {
          reports[name] = report;
          options[name] = opts;
        },
      ]),
    ) as unknown as WebVitalsLike;
    const run = start({ vitals });
    expect(options.onINP).toMatchObject({ reportAllChanges: true, durationThreshold: 16, reportSoftNavs: true });
    reports.onLCP!({ name: 'LCP', value: 2900.44, rating: 'needs-improvement', id: 'v6-1', navigationId: 578, navigationType: 'navigate', attribution: { target: 'img.hero', url: 'http://localhost:5173/hero.jpg', timeToFirstByte: 300, resourceLoadDelay: 420, resourceLoadDuration: 1_900, elementRenderDelay: 280, lcpEntry: {} } });
    reports.onLCP!({ name: 'LCP', value: 2950, rating: 'needs-improvement', id: 'v6-1', navigationId: 578, navigationType: 'navigate', attribution: { timeToFirstByte: 300, resourceLoadDelay: 420, resourceLoadDuration: 1_900, elementRenderDelay: 330 } });
    reports.onCLS!({ name: 'CLS', value: 0.18234, rating: 'needs-improvement', id: 'v6-2', navigationId: 578, navigationType: 'navigate', attribution: { largestShiftTarget: 'div.promo-banner', largestShiftTime: 2_950, largestShiftValue: 0.12 } });
    run.flush();
    expect(run.of('perf.metric')).toEqual([
      { value: 2950, rating: 'needs-improvement', id: 'v6-1', navigation: 578, name: 'LCP', attribution: { ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 330 } },
      { value: 0.1823, rating: 'needs-improvement', id: 'v6-2', navigation: 578, name: 'CLS', attribution: { target: 'div.promo-banner', time: 2_950, value: 0.12 } },
    ]);

    const restore = new Event('pageshow');
    Object.defineProperty(restore, 'persisted', { value: true });
    window.dispatchEvent(restore);
    reports.onTTFB!({ name: 'TTFB', value: 0, rating: 'good', id: 'v6-3', navigationId: 578, navigationType: 'back-forward-cache', attribution: { waitingDuration: 0, cacheDuration: 0, dnsDuration: 0, connectionDuration: 0, requestDuration: 0 } });
    run.flush();
    expect(run.of('perf.navigation').at(-1)).toMatchObject({ id: -1, type: 'back-forward-cache' });
    expect(run.of('perf.metric').at(-1)).toMatchObject({ name: 'TTFB', navigation: -1 });
  });

  it('records layout shifts with the elements that moved, leaving out tiny ones', () => {
    const run = start();
    const banner = document.createElement('div');
    banner.className = 'promo-banner';
    document.body.append(banner);
    const rect = (y: number) => ({ x: 0, y, width: 800, height: 120 });
    FakeObserver.push(
      'layout-shift',
      { entryType: 'layout-shift', startTime: 2_950, value: 0.12, hadRecentInput: false, sources: [{ node: banner, previousRect: rect(0), currentRect: rect(120) }] },
      { entryType: 'layout-shift', startTime: 3_000, value: 0.0004, hadRecentInput: false, sources: [] },
    );
    run.flush();
    expect(run.of('perf.shift')).toEqual([
      { start: 2_950, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner' }, from: [0, 0, 800, 120], to: [0, 120, 800, 120] }] },
    ]);
  });

  it('stops observing on teardown', () => {
    const run = start();
    run.stop();
    FakeObserver.push('event', event('click', 1, 10, 64, 12, 40));
    run.flush();
    expect(run.events).toEqual([]);
    expect(FakeObserver.instances.every((observer) => observer.type === undefined)).toBe(true);
  });

  it('runs as rebuilt from its own source, as Capybara injects it into pages', () => {
    const rebuilt = new Function(`return (${observePerformance.toString()})`)() as typeof observePerformance;
    const run = start({}, rebuilt);
    FakeObserver.push('event', event('click', 2, 10, 64, 12, 40, button('go', 'Go')));
    run.flush();
    expect(run.of('perf.interaction')[0]).toMatchObject({ id: 2, target: { selector: 'button#go', text: 'Go' } });
  });
});
