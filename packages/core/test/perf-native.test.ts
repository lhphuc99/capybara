import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeNative, type NativeObserveOptions } from '../src/index.js';

type Entry = Record<string, any>;

class FakeObserver {
  static supportedEntryTypes = ['mark', 'measure', 'event', 'longtask', 'resource'];
  static instances: FakeObserver[] = [];
  type: string | undefined;
  constructor(private readonly callback: (list: { getEntries(): Entry[] }) => void) {
    FakeObserver.instances.push(this);
  }
  observe(options: { type: string }) {
    this.type = options.type;
  }
  disconnect() {
    this.type = undefined;
  }
  static push(type: string, ...entries: Entry[]) {
    for (const observer of FakeObserver.instances) if (observer.type === type) observer.callback({ getEntries: () => entries });
  }
}

/** React Native's RawEventEmitter. */
class FakeEvents {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  addListener(name: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(name) ?? new Set();
    this.listeners.set(name, set.add(listener));
    return { remove: () => set.delete(listener) };
  }
  emit(name: string, nativeEvent: Entry) {
    for (const listener of this.listeners.get(name) ?? []) listener({ eventName: name, nativeEvent });
  }
  get count() {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }
}

const ZERO = 1_000_000;
let clock = ZERO + 5_000;
let perf: { now(): number; mark?: (...args: any[]) => unknown; measure?: (...args: any[]) => unknown };
const teardowns: Array<() => void> = [];

beforeEach(() => {
  FakeObserver.instances = [];
  clock = ZERO + 5_000;
  perf = {
    now: () => clock,
    mark: (name: string, options?: Entry) => ({ name, startTime: clock, duration: 0, detail: options?.detail ?? null }),
    measure: (name: string, options?: Entry) => ({ name, startTime: options?.start ?? clock, duration: 30.5, detail: options?.detail ?? null }),
  };
  vi.stubGlobal('performance', perf);
  vi.stubGlobal('PerformanceObserver', FakeObserver);
  // Not performance, which is the tests' own.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  for (const teardown of teardowns.splice(0)) teardown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(overrides: Partial<NativeObserveOptions> = {}, observe: typeof observeNative = observeNative) {
  const events: Array<{ kind: string; payload: any }> = [];
  const touches = new FakeEvents();
  let online = true;
  const stop = observe((kind, payload) => events.push({ kind, payload }), () => online, { threshold: 16, zero: ZERO, events: touches, ...overrides });
  teardowns.push(stop);
  return {
    events,
    touches,
    stop,
    offline: (value: boolean) => (online = !value),
    of: (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload),
    flush: () => vi.advanceTimersByTime(1_100),
    /** A finger down and up again, with the entries React Native reports for it. */
    press(tag: number, { at = clock, processing = 300, mounting = 100, moved = 0, cancel = false } = {}) {
      touches.emit('topTouchStart', { timestamp: at, target: tag, identifier: 0, pageX: 10, pageY: 10 });
      vi.advanceTimersByTime(1);
      clock = at + 80;
      touches.emit(cancel ? 'topTouchCancel' : 'topTouchEnd', { timestamp: at + 80, target: tag, identifier: 0, pageX: 10, pageY: 10 + moved });
      FakeObserver.push('event', { name: 'touchend', startTime: at + 80, duration: processing + mounting + 2, processingStart: at + 82, processingEnd: at + 82 + processing, interactionId: 0 });
      clock = at + 80 + processing + mounting + 10;
    },
  };
}

/** A tree of fibers as React Native's development build keeps it: App renders a Pressable, which renders a View. */
function app({ onPress = function onSave() {}, testID, text = 'Save', wrapper = false }: { onPress?: () => void; testID?: string; text?: string; wrapper?: boolean } = {}) {
  const BUNDLE = 'http://127.0.0.1:8081/index.bundle//&platform=ios&dev=true';
  const stack = (line: number) => ({ stack: `Error: react-stack-top-frame\n    at anonymous (${BUNDLE}:15853:77)\n    at Checkout (${BUNDLE}:${line}:30)\n    at react-stack-bottom-frame (${BUNDLE}:9000:1)` });
  const named = (name: string) => Object.assign(() => null, { displayName: name });
  const fiber = (tag: number, type: unknown, props: unknown, parent?: Entry, more: Entry = {}): Entry => {
    const made: Entry = { tag, type, memoizedProps: props, return: parent ?? null, child: null, sibling: null, ...more };
    if (parent) {
      if (!parent.child) parent.child = made;
      else {
        let last = parent.child;
        while (last.sibling) last = last.sibling;
        last.sibling = made;
      }
    }
    return made;
  };
  const root = fiber(3, null, null);
  const screen = fiber(0, named('Checkout'), {}, root);
  const other = { type: named('Pressable') };
  fiber(11, other.type, { onPress: () => {} }, screen, { _debugOwner: screen, _debugStack: stack(50_000) });
  const button = wrapper ? fiber(0, named('SaveButton'), { onPress, label: text }, screen, { _debugOwner: screen, _debugStack: stack(60_000) }) : undefined;
  const pressable = fiber(11, other.type, { onPress, ...(testID && { testID }) }, button ?? screen, { _debugOwner: button ?? screen, _debugStack: stack(70_000) });
  const host = fiber(5, 'RCTView', { onClick: () => {} }, pressable, { stateNode: { canonical: { nativeTag: 42 } } });
  const label = fiber(5, 'RCTText', {}, host, { stateNode: { canonical: { nativeTag: 44 } } });
  fiber(6, null, text, label);
  vi.stubGlobal('__REACT_DEVTOOLS_GLOBAL_HOOK__', { renderers: new Map([[1, {}]]), getFiberRoots: () => new Set([{ current: root }]) });
  return { root, screen, pressable, host };
}

describe('observeNative', () => {
  it('times a press from its touch to its views being mounted, and names what was pressed', () => {
    app();
    const run = start();
    run.press(44, { at: ZERO + 6_000 });
    run.flush();
    expect(run.of('perf.interaction')).toEqual([
      {
        id: 1,
        type: 'press',
        start: 6_080,
        duration: 402,
        inputDelay: 2,
        processing: 300,
        presentation: 100,
        target: {
          selector: 'Checkout > Pressable:nth-of-type(2)',
          text: 'Save',
          component: 'Checkout',
          handler: 'onSave',
          source: { url: 'http://127.0.0.1:8081/index.bundle//&platform=ios&dev=true', line: 70_000, column: 30 },
        },
      },
    ]);
    expect(run.of('perf.presses')).toMatchObject([{ presses: [{ type: 'press', start: 6_000, target: { text: 'Save' } }] }]);
  });

  it('names where the app gave a button of its own the handler, and finds a testID', () => {
    app({ wrapper: true, testID: 'save' });
    const run = start();
    run.press(44);
    run.flush();
    const [{ target }] = run.of('perf.interaction');
    expect(target).toMatchObject({ component: 'Checkout', handler: 'onSave', source: { line: 60_000 } });
    expect(target.selector).toBe('Checkout > SaveButton');
  });

  it('reads what was pressed before the handler takes it off the screen', () => {
    const tree = app();
    const run = start();
    run.touches.emit('topTouchStart', { timestamp: clock, target: 44, identifier: 0, pageX: 0, pageY: 0 });
    vi.advanceTimersByTime(1);
    tree.root.child = null;
    run.touches.emit('topTouchEnd', { timestamp: clock + 50, target: 44, identifier: 0, pageX: 0, pageY: 0 });
    run.flush();
    expect(run.of('perf.presses')[0].presses[0].target.text).toBe('Save');
  });

  it('leaves out scrolls: a touch that is cancelled, or ends away from where it began', () => {
    app();
    const run = start();
    run.press(44, { cancel: true });
    run.press(44, { at: clock + 500, moved: 120 });
    run.flush();
    expect(run.of('perf.interaction')).toEqual([]);
    expect(run.of('perf.presses')).toEqual([]);
  });

  it('leaves out touches of another React Native app in the same process, as Expo Go’s own screens', () => {
    const run = start();
    clock += 1_000;
    FakeObserver.push('event', { name: 'touchend', startTime: clock, duration: 500, processingStart: clock + 1, processingEnd: clock + 400, interactionId: 0 });
    run.flush();
    expect(run.of('perf.interaction')).toEqual([]);
  });

  it('pairs a touch’s start and end by time when nothing tells of touches', () => {
    const run = start({ events: undefined });
    FakeObserver.push(
      'event',
      { name: 'touchstart', startTime: clock, duration: 24, processingStart: clock + 2, processingEnd: clock + 4, interactionId: 0 },
      { name: 'touchend', startTime: clock + 90, duration: 240, processingStart: clock + 92, processingEnd: clock + 300, interactionId: 0 },
    );
    clock += 400;
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([{ type: 'press', duration: 240, start: 5_090 }]);
  });

  it('reports long tasks since the app started, and not those of before', () => {
    const run = start();
    FakeObserver.push('longtask', { startTime: ZERO - 3_000, duration: 2_900 }, { startTime: ZERO - 1, duration: 245 }, { startTime: ZERO + 900, duration: 120.04 });
    run.flush();
    expect(run.of('perf.frame')).toEqual([
      { type: 'longtask', start: -1, duration: 245 },
      { type: 'longtask', start: 900, duration: 120 },
    ]);
  });

  it('keeps the longest tasks of a burst and counts the rest', () => {
    const run = start();
    FakeObserver.push('longtask', ...Array.from({ length: 25 }, (_, i) => ({ startTime: ZERO + 100 * i, duration: 60 + i })));
    run.flush();
    const frames = run.of('perf.frame');
    expect(frames).toHaveLength(10);
    expect(frames[0].skipped).toBe(15);
    expect(Math.min(...frames.map((frame) => frame.duration))).toBe(75);
  });

  it('reports the app’s marks and measures with their detail, without React’s own', () => {
    const run = start();
    perf.mark!('cart:start', { detail: { items: 3 } });
    perf.measure!('cart');
    perf.measure!('\u200bProductRow');
    perf.measure!('Mount', { detail: { devtools: { track: 'Components ⚛' } } });
    run.flush();
    expect(run.of('perf.timing')).toEqual([
      { kind: 'mark', name: 'cart:start', start: 5_000, detail: { items: 3 } },
      { kind: 'measure', name: 'cart', start: 5_000, duration: 30.5 },
    ]);
  });

  it('gives the app’s own functions back when it stops', () => {
    const { mark } = perf;
    const run = start();
    expect(perf.mark).not.toBe(mark);
    expect(run.touches.count).toBe(4);
    run.stop();
    expect(perf.mark).toBe(mark);
    expect(run.touches.count).toBe(0);
    expect(FakeObserver.instances.every((observer) => observer.type === undefined)).toBe(true);
  });

  it('holds what it measured until Capybara is connected', () => {
    const run = start();
    run.offline(true);
    FakeObserver.push('longtask', { startTime: ZERO + 10, duration: 200 });
    run.flush();
    expect(run.events).toEqual([]);
    run.offline(false);
    vi.advanceTimersByTime(10_000);
    expect(run.of('perf.frame')).toHaveLength(1);
  });

  it('looks less and less often for a Capybara that is not there, and at once for one that is', () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const run = start();
    run.offline(true);
    FakeObserver.push('longtask', { startTime: ZERO + 10, duration: 200 });
    vi.advanceTimersByTime(60_000);
    // After 1, 2, 4 and 8 seconds, then every ten.
    expect(timers.mock.calls.length).toBeLessThanOrEqual(10);
    run.offline(false);
    FakeObserver.push('longtask', { startTime: ZERO + 300, duration: 90 });
    vi.advanceTimersByTime(1_000);
    expect(run.of('perf.frame')).toHaveLength(2);
  });

  it('works from its text alone, as the Metro bridge sends it', () => {
    app();
    const injected = new Function(`return (${observeNative.toString()})`)() as typeof observeNative;
    const run = start({}, injected);
    run.press(44);
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([{ target: { text: 'Save', handler: 'onSave' } }]);
  });

  it('measures nothing, and breaks nothing, where the runtime has no performance API', () => {
    vi.stubGlobal('performance', undefined);
    expect(() => observeNative(() => {}, () => true, { threshold: 16, zero: 0 })()).not.toThrow();
  });
});
