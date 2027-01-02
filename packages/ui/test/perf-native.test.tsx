// @vitest-environment happy-dom
import type { CapybaraEvent, EventPayloads, SessionInfo } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { perfSession } from './perf-fixture';

const { perfCommand, locate } = vi.hoisted(() => ({
  perfCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ until: 0 })),
  locate: vi.fn(async (..._args: unknown[]): Promise<unknown> => [{ file: 'src/Checkout.tsx', line: 12, column: 5 }]),
}));
vi.mock('../src/connection', () => ({ send: vi.fn(() => true), perfCommand, perfAction: vi.fn(async () => ({})), locate, editSource: vi.fn(), takeBaseline: vi.fn(), appCommand: vi.fn(), stateCommand: vi.fn(), storageCommand: vi.fn(), diagnose: vi.fn(), attachFlutter: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let seq = 0;
const ORIGIN = 1_700_000_000_000;
const event = <K extends keyof EventPayloads>(kind: K, page: number, payload: EventPayloads[K]) => ({ seq: ++seq, ts: ORIGIN + page, ...(kind.startsWith('perf.') && { mono: page }), kind, payload }) as CapybaraEvent;
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const texts = (selector: string) => all(selector).map((element) => (element.textContent ?? '').replace(/\s+/g, ' ').trim());
const view = (label: string) => act(async () => all('.pf-subbar .tab').find((tab) => tab.textContent?.startsWith(label))!.click());
const render = (events: CapybaraEvent[], info: Partial<SessionInfo>) => act(async () => root.render(<PerformancePanel session={perfSession(events, { url: undefined, ...info })} />));

beforeEach(() => {
  localStorage.clear();
  perfCommand.mockClear();
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pf-body') ? 400 : 28;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const REACT_NATIVE: Partial<SessionInfo> = { platform: 'ios', appName: 'Shop', sdk: { name: '@capybara-devtools/react-native', version: '0.12.0' } };
const TARGET = { selector: 'Checkout > Pressable:nth-of-type(2)', text: 'Save', component: 'Checkout', handler: 'onSave', source: { url: 'http://localhost:8081/index.bundle?x', line: 5, column: 1 } };
const reactNative = (): CapybaraEvent[] => [
  event('perf.env', 400, { source: 'sdk', build: 'development', timeOrigin: ORIGIN, entryTypes: ['event', 'longtask'], react: { version: '19.2.3', profiling: true } }),
  event('perf.navigation', 410, { id: 1, type: 'startup', url: '', start: 0, startup: { bundle: 45, ran: 245, render: 401 } }),
  event('network.request', 380, { id: 'r1', initiator: 'fetch', method: 'GET', url: 'https://api.example.test/users', headers: {} } as never),
  event('network.response', 500, { id: 'r1', status: 200, headers: {}, body: { kind: 'text', text: '{}', size: 2 }, duration: 120 } as never),
  event('perf.frame', 1_000, { type: 'longtask', start: 0, duration: 245 }),
  event('perf.interaction', 9_000, { id: 3, type: 'press', target: TARGET, start: 8_000, duration: 408, inputDelay: 10, processing: 300, presentation: 98 }),
  event('perf.frame', 9_000, { type: 'longtask', start: 8_010, duration: 387 }),
  event('perf.render', 9_000, { commits: [{ start: 8_310, duration: 69, components: [{ name: 'ProductRow', self: 32, total: 60, count: 300, mounts: 300 }] }] }),
  event('perf.samples', 9_500, { source: 'hermes', samples: [{ t: ORIGIN + 9_500, values: { jsHeap: 10_485_760, fps: 60 } }] }),
];

describe('the Performance tab of a React Native app', () => {
  it('has the views an app has, by what they are to one', async () => {
    await render(reactNative(), REACT_NATIVE);
    expect(texts('.pf-subbar .tab')).toEqual(['Overview', 'Timeline', 'Presses1', 'Long tasks2', 'Requests1', 'Timings', 'Renders1', 'Recordings']);
  });

  it('starts with how the app started and what was slow, in place of Web Vitals', async () => {
    await render(reactNative(), REACT_NATIVE);
    expect(texts('.pf-card')).toEqual([
      'First render401mssince the app started',
      'JavaScript200msto run the bundle once',
      'Slowest pressneeds improvement408ms“Save”',
      'Long tasks2the longest 387 ms',
      'Slowest render69msmost in ProductRow',
    ]);
    expect(texts('.pf-fix-row').join(' ')).toContain('Pressing “Save” spends 300 ms in its handler');
    expect(texts('.pf-mon-tile')).toEqual(['JavaScript heap10.0 MBone sample so far', 'JavaScript frame rate60 fpsone sample so far']);
    expect(container.textContent).not.toMatch(/Web Vitals|INP|Layout shifts|this browser/i);
  });

  it('asks the app for memory while the overview shows', async () => {
    await render(reactNative(), REACT_NATIVE);
    expect(perfCommand).toHaveBeenCalledWith('web1', 'monitor', { ttl: 15_000 });
  });

  it('tells a press apart into waiting, its handler, and rendering and mounting, and where its handler is', async () => {
    await render(reactNative(), REACT_NATIVE);
    await view('Presses');
    await act(async () => all('.pf-body [role=option]')[0]!.click());
    const detail = texts('.detail-body')[0]!;
    expect(detail).toContain('408 ms from press to views mounted');
    expect(detail).toContain('onSave in Checkout · src/Checkout.tsx:12:5');
    expect(detail).toContain('Rendering and mounting');
    expect(detail).toContain('8.00 s after the app’s start');
    expect(container.textContent).not.toContain('Highlight in page');
  });

  it('says what of the app’s start a long task was', async () => {
    await render(reactNative(), REACT_NATIVE);
    await view('Long tasks');
    expect(texts('.pf-body [role=option]')).toEqual(['8.01 spress on “Save”337 ms387 ms', '0.00 sstarting its JavaScript195 ms245 ms']);
  });

  it('draws only the lanes an app can have', async () => {
    await render(reactNative(), REACT_NATIVE);
    await view('Timeline');
    const text = texts('.pf-tl')[0]!;
    expect(text).toContain('First render');
    expect(text).toContain('Long tasks');
    expect(text).toContain('Presses');
    expect(text).not.toMatch(/Layout shifts|Interactions|Long frames/);
  });

  it('says what takes the SDK when the app is read through Metro', async () => {
    const env = event('perf.env', 400, { source: 'metro', build: 'development', timeOrigin: ORIGIN, entryTypes: ['event', 'longtask'], notes: ['Read through Metro, without the SDK: render times, and the app’s start, take @capybara-devtools/react-native in the app.'] });
    await render([env, ...reactNative().filter((one) => one.kind === 'perf.frame')], { platform: 'ios', sdk: { name: 'metro', version: '0.12.0' }, plugins: undefined });
    expect(texts('.pf-card')[0]).toBe('First render—takes the SDK in the app');
    expect(texts('.pf-notes')[0]).toContain('without the SDK');
  });
});

describe('the Performance tab of a Flutter app', () => {
  const FLUTTER: Partial<SessionInfo> = { platform: 'macos', appName: 'Shop', sdk: { name: 'dart-vm-service', version: '0.12.0' }, plugins: undefined };
  const flutter = (): CapybaraEvent[] => [
    event('perf.env', 10, { source: 'flutter', build: 'development', timeOrigin: ORIGIN, refreshRate: 60 }),
    event('perf.samples', 1_000, { source: 'flutter', samples: [{ t: ORIGIN + 1_000, values: { fps: 48, frames: 48, jank: 12, build: 30.2, raster: 6.1 } }] }),
    event('perf.frame', 1_000, { type: 'flutter', start: 500, duration: 52, build: 44, raster: 7, budget: 16.7, number: 31 }),
  ];

  it('can be watched and recorded with nothing late, and after everything was cleared', async () => {
    await render([event('perf.env', 500, { source: 'flutter', build: 'development', timeOrigin: ORIGIN, refreshRate: 60, controls: ['monitor', 'profile'] })], FLUTTER);
    expect(texts('.pf-card')[0]).toBe('Frame rate—once the app draws');
    await view('Recordings');
    expect(texts('.pf-rec-new button')).toContain('Record');
  });

  it('is about frames', async () => {
    await render(flutter(), FLUTTER);
    expect(texts('.pf-subbar .tab')).toEqual(['Overview', 'Timeline', 'Late frames1', 'Requests', 'Recordings']);
    expect(texts('.pf-card')).toEqual([
      'Frame rate48fpsthe display does 60',
      'Late frames1225%of 48 drawn',
      'Build30ms9 of 10 frames, UI thread',
      'Raster6ms9 of 10 frames, raster thread',
      'Worst frame52msbuild 44 ms, raster 7 ms',
    ]);
    expect(container.textContent).toContain('or measure in profile mode');
  });

  it('says what made a frame late', async () => {
    await render(flutter(), FLUTTER);
    await view('Late frames');
    await act(async () => all('.pf-body [role=option]')[0]!.click());
    const detail = texts('.detail-body')[0]!;
    expect(detail).toContain('52 ms frame, late by 27 ms');
    expect(detail).toContain('Building it in Dart took 44 ms, where the display gives 17 ms');
    expect(detail).toContain('at 60 Hz');
  });
});
