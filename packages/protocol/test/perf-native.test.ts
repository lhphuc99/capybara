import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  emptySessionModel,
  frameBlocking,
  nativeApp,
  perfEnv,
  perfInsights,
  pressedAgain,
  timelineOf,
  wholePage,
  withRequests,
  type CapybaraEvent,
  type EventPayloads,
  type SessionInfo,
} from '../src/index.js';

let seq = 0;
/** An event `page` ms after an app that started at 1,000,000. */
const event = <K extends keyof EventPayloads>(kind: K, page: number, payload: EventPayloads[K]) => ({ seq: ++seq, ts: 1_000_000 + page, ...(kind.startsWith('perf.') && { mono: page }), kind, payload }) as CapybaraEvent;
const info = (platform: string, sdk: string) => ({ platform, sdk: { name: sdk, version: '1' } }) as SessionInfo;

const TARGET = { selector: 'Checkout > Pressable:nth-of-type(2)', text: 'Save', component: 'Checkout', handler: 'onSave', source: { url: 'http://localhost:8081/index.bundle?x', line: 5, column: 1 } };
const app = () =>
  applySessionEvents(emptySessionModel(), [
    event('perf.env', 400, { source: 'sdk', build: 'development', timeOrigin: 1_000_000, entryTypes: ['event', 'longtask'] }),
    event('perf.navigation', 410, { id: 1, type: 'startup', url: '', start: 0, startup: { bundle: 45, ran: 245, render: 400 } }),
    event('network.request', 380, { id: 'r1', initiator: 'fetch', method: 'GET', url: 'https://api.example.test/users', headers: {}, startedAt: 1_000_380 } as never),
    event('network.response', 500, { id: 'r1', status: 200, headers: {}, body: { kind: 'text', text: '{}', size: 2 }, duration: 120 } as never),
    event('perf.interaction', 9_000, { id: 3, type: 'press', target: TARGET, start: 8_000, duration: 408, inputDelay: 10, processing: 250, presentation: 148 }),
    event('perf.frame', 9_000, { type: 'longtask', start: 8_010, duration: 387 }),
    event('perf.render', 9_000, {
      commits: [{ start: 8_270, duration: 69, components: [{ name: 'ProductRow', self: 32, total: 60, count: 300, mounts: 300 }, { name: 'Text', self: 28, total: 28, count: 300, mounts: 300 }] }],
    }),
  ]);

describe('a native app', () => {
  it('is told by its SDK, or by its platform', () => {
    expect(nativeApp(info('ios', '@capybara-devtools/react-native'))).toBe('react-native');
    expect(nativeApp(info('android', 'metro'))).toBe('react-native');
    expect(nativeApp(info('macos', 'capybara_devtools'))).toBe('flutter');
    expect(nativeApp(info('web', '@capybara-devtools/web'))).toBeUndefined();
    expect(nativeApp(info('node', '@capybara-devtools/node'))).toBeUndefined();
  });

  it('keeps how it started, and reads from the SDK before what reads it from outside', () => {
    const { perf } = app();
    expect(perf.navigations[0]).toMatchObject({ type: 'startup', startup: { bundle: 45, ran: 245, render: 400 } });
    const both = applySessionEvents({ ...emptySessionModel(), perf }, [event('perf.env', 1, { source: 'metro', controls: ['trace'] })]).perf;
    expect(perfEnv(both)?.source).toBe('sdk');
  });

  it('has its requests as its resources, in page time', () => {
    const model = app();
    expect(withRequests(model.perf, model.network).resources).toMatchObject([{ url: 'https://api.example.test/users', type: 'fetch', start: 380, duration: 120, status: 200, size: 2 }]);
  });

  it('marks its start on the timeline', () => {
    const { perf } = app();
    const timeline = timelineOf(perf, undefined);
    expect(timeline.marks).toEqual([
      { name: 'JavaScript', at: 45 },
      { name: 'First render', at: 400 },
    ]);
    expect(timeline.loaded).toBeCloseTo(440);
  });

  it('gets what to fix in its own words: the handler, what it mounted, and no Web Vital', () => {
    const { perf } = app();
    const { insights, skipped } = perfInsights({ slice: perf, navigation: wholePage(perf), production: false, app: 'react-native' });
    expect(insights.map((insight) => insight.id)).toEqual(['press-processing:Checkout > Pressable:nth-of-type(2)', 'press-mount:Checkout > Pressable:nth-of-type(2)', 'rerender:ProductRow']);
    expect(insights[0]).toMatchObject({ group: 'press', stake: { ms: 250 }, source: TARGET.source });
    expect(insights[0]!.why).toContain('onSave in Checkout keeps the JavaScript thread for 250 ms');
    expect(insights[2]!.fix[0]).toContain('FlatList');
    expect(insights.every((insight) => insight.stake.metric === undefined)).toBe(true);
    expect(skipped).toEqual(['startup']);
  });

  it('blames a busy thread for a press that waited, and not an app that was at rest', () => {
    const waited = { id: 3, type: 'press', target: TARGET, start: 8_000, duration: 300, inputDelay: 280, processing: 10, presentation: 10 };
    const insights = (events: CapybaraEvent[]) => {
      const { perf } = applySessionEvents(emptySessionModel(), events);
      return perfInsights({ slice: perf, navigation: undefined, production: false, app: 'react-native' }).insights.map((insight) => insight.rule);
    };
    expect(insights([event('perf.interaction', 9_000, waited)])).toEqual([]);
    expect(insights([event('perf.interaction', 9_000, waited), event('perf.frame', 9_000, { type: 'longtask', start: 7_900, duration: 380 })])).toEqual(['press-input-delay']);
  });

  it('knows a slow press was done again by its target', () => {
    const { perf } = app();
    expect(pressedAgain(perf, 'press-processing:Checkout > Pressable:nth-of-type(2)')).toBe(true);
    expect(pressedAgain(perf, 'press-processing:Cart > Pressable')).toBe(false);
  });

  it('says what a release build of an app spends starting its JavaScript', () => {
    const { perf } = applySessionEvents(emptySessionModel(), [event('perf.navigation', 1_900, { id: 1, type: 'startup', url: '', start: 0, startup: { bundle: 300, ran: 1_500, render: 1_700 } })]);
    const { insights } = perfInsights({ slice: perf, navigation: wholePage(perf), production: true, app: 'react-native' });
    expect(insights).toMatchObject([{ rule: 'startup', title: 'The app’s JavaScript takes 1.2 s to start' }]);
  });
});

describe('a Flutter app', () => {
  const frame = (start: number, build: number, raster: number) => event('perf.frame', start, { type: 'flutter', start, duration: build + raster + 1, build, raster, budget: 16.7 });

  it('is late by what its slower thread took past the display’s budget', () => {
    expect(frameBlocking({ type: 'flutter', start: 0, duration: 50, build: 30, raster: 8, budget: 16.7 })).toBeCloseTo(13.3);
    expect(frameBlocking({ type: 'flutter', start: 0, duration: 20, build: 9, raster: 9, budget: 16.7 })).toBe(0);
    expect(frameBlocking({ type: 'longtask', start: 0, duration: 120 })).toBe(70);
  });

  it('is told whether building or drawing makes its frames late', () => {
    const insights = (events: CapybaraEvent[]) => {
      const { perf } = applySessionEvents(emptySessionModel(), events);
      return perfInsights({ slice: perf, navigation: undefined, production: false, app: 'flutter' }).insights;
    };
    const [build] = insights([frame(2_100, 40, 5), frame(2_200, 42, 5), frame(2_300, 48, 5)]);
    expect(build).toMatchObject({ rule: 'jank-build', group: 'frames', title: 'Building widgets makes frames late, up to 48 ms' });
    expect(build!.stake.ms).toBeCloseTo(40 + 42 + 48 - 3 * 16.7);
    expect(build!.why).toContain('3 frames took longer than the 16.7 ms');
    expect(insights([frame(2_100, 2, 90)])).toMatchObject([{ rule: 'jank-raster' }]);
    // One frame a little late is nothing to chase.
    expect(insights([frame(2_100, 20, 5)])).toEqual([]);
    // Nor the first ones of an app, which load its fonts and shaders.
    expect(insights([frame(100, 2, 90), frame(200, 2, 90), frame(300, 2, 90)])).toEqual([]);
  });
});
