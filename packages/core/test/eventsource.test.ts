import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkPlugin, serialize, type PluginContext } from '../src/index.js';
import { hookEventSource } from '../src/plugins/eventsource.js';

/** What the tests need of a browser's EventSource, events dispatched as the browser does. */
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 0;
  readonly url: string;
  readonly withCredentials: boolean;
  constructor(url: string, init?: { withCredentials?: boolean }) {
    super();
    this.url = new URL(url, 'https://app.test/').href;
    this.withCredentials = init?.withCredentials === true;
  }
  close() {
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  receive(data: string, type = 'message', lastEventId = '') {
    this.dispatchEvent(new MessageEvent(type, { data, lastEventId }));
  }
  fail(readyState: number) {
    this.readyState = readyState;
    this.dispatchEvent(new Event('error'));
  }
}

const scope = globalThis as Record<string, any>;
let events: Array<{ kind: string; payload: any }>;
const of = (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload);
let unhook: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  scope.EventSource = FakeEventSource;
  events = [];
  unhook = hookEventSource((kind, payload) => events.push({ kind, payload }), (url) => url.includes('/ignored'));
});
afterEach(() => {
  unhook();
  delete scope.EventSource;
  vi.useRealTimers();
});

describe('hookEventSource', () => {
  it('records an EventSource from connect to close, with what its listeners get', async () => {
    const EventSourceCtor = scope.EventSource as typeof FakeEventSource;
    const source = new EventSourceCtor('/updates', { withCredentials: true });
    expect(source).toBeInstanceOf(FakeEventSource);
    expect([EventSourceCtor.OPEN, EventSourceCtor.length]).toEqual([1, 1]);
    const appGot: string[] = [];
    source.addEventListener('message', (event) => appGot.push((event as MessageEvent).data));
    source.open();
    source.receive('first');
    // A named event the app does not listen to reaches nobody, so it is not recorded either.
    source.receive('{"p":1}', 'price', '7');
    source.addEventListener('price', (event) => appGot.push((event as MessageEvent).data));
    source.receive('{"p":2}', 'price', '8');
    await vi.advanceTimersByTimeAsync(150);
    source.fail(0);
    source.open();
    source.close();

    expect(appGot).toEqual(['first', '{"p":2}']);
    const id = of('sse.connect')[0].id;
    expect(events.map((event) => event.kind)).toEqual(['sse.connect', 'sse.open', 'sse.events', 'sse.events', 'sse.error', 'sse.open', 'sse.close']);
    expect(of('sse.connect')).toEqual([{ id, url: 'https://app.test/updates', withCredentials: true }]);
    expect(of('sse.events').flatMap((batch) => batch.events.map((event: any) => [event.event, event.data, event.lastEventId]))).toEqual([
      ['message', 'first', ''],
      ['price', '{"p":2}', '8'],
    ]);
    expect(of('sse.error')).toEqual([{ id, readyState: 0 }]);
  });

  it('sends events in batches, at most one every 100 ms, and counts what does not fit', async () => {
    const source = new (scope.EventSource as typeof FakeEventSource)('/busy');
    source.open();
    source.receive('a');
    source.receive('b');
    source.receive('x'.repeat(16 * 1024));
    expect(of('sse.events')).toEqual([{ id: expect.any(String), events: [expect.objectContaining({ data: 'a' })] }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(of('sse.events')[1]).toEqual({ id: expect.any(String), events: [expect.objectContaining({ data: 'b' })], skipped: 1 });
  });

  it('leaves dev servers\' streams, ignored URLs and calls without new alone', () => {
    const EventSourceCtor = scope.EventSource as typeof FakeEventSource;
    new EventSourceCtor('/__webpack_hmr');
    new EventSourceCtor('/ignored/feed');
    expect(events).toEqual([]);
    expect(() => (EventSourceCtor as unknown as (url: string) => unknown)('/feed')).toThrow(TypeError);
    unhook();
    expect(scope.EventSource).toBe(FakeEventSource);
  });
});

describe('sendBeacon', () => {
  it('records what a beacon sends and whether the browser queued it, at once', () => {
    const sendBeacon = vi.fn((_url: string, data?: unknown) => typeof data !== 'string' || data.length < 10);
    vi.stubGlobal('navigator', { sendBeacon });
    const recorded: Array<{ kind: string; payload: any }> = [];
    const flush = vi.fn();
    const ctx: PluginContext = { emit: (kind, payload) => recorded.push({ kind, payload }), serialize, console, flush };
    const teardown = networkPlugin({ timing: false, ignoreUrls: ['/skip'] }).setup!(ctx) as () => void;
    try {
      expect(navigator.sendBeacon('https://api.test/collect', 'bye')).toBe(true);
      expect(navigator.sendBeacon('https://api.test/collect', 'x'.repeat(20))).toBe(false);
      expect(navigator.sendBeacon('https://api.test/skip', 'no')).toBe(true);
      expect(sendBeacon).toHaveBeenCalledTimes(3);
      expect(recorded.map((event) => event.payload)).toMatchObject([
        { initiator: 'beacon', method: 'POST', url: 'https://api.test/collect', oneWay: true, queued: true, body: { kind: 'text', text: 'bye' } },
        { queued: false },
      ]);
      expect(flush).toHaveBeenCalledTimes(2);
    } finally {
      teardown();
      expect(navigator.sendBeacon).toBe(sendBeacon);
      vi.unstubAllGlobals();
    }
  });
});
