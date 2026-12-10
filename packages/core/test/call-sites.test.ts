import { CALL_SITE_FRAMES } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hermesKeyer } from '../src/call-sites-hermes.js';
import { callSites, type CallSites } from '../src/call-sites.js';
import { consolePlugin, createClient, getActiveClient, networkPlugin, serialize, type PluginContext } from '../src/index.js';
import type { SocketLike } from '../src/transport.js';

type Defined = { id: number; stack: string };
type Recorded = { kind: string; payload: any };

/** The patch an app calls: one frame of the SDK's above the app's, as console and fetch are. */
function patchOf(sites: CallSites, kind: 'console' | 'request' = 'console') {
  return function patched() {
    return sites.take(kind, 1);
  };
}

function deep(level: number, fn: () => unknown): unknown {
  if (level === 0) return fn();
  const result = deep(level - 1, fn);
  return result;
}

describe('callSites', () => {
  it('defines a site once, before its first use, with a stack that starts at the app\'s call', () => {
    const defined: Defined[] = [];
    const sites = callSites((site) => defined.push(site));
    const patched = patchOf(sites);
    const first = (function appLogsHere() {
      return patched();
    })();
    const again = (function appLogsHere() {
      return patched();
    })();
    expect(first.site).toBe(1);
    // Another function, another line: another site.
    expect(again.site).toBe(2);
    expect(defined.map((site) => site.id)).toEqual([1, 2]);
    expect(defined[0]!.stack.split('\n')[0]).toMatch(/at appLogsHere .*call-sites\.test\.ts/);
    expect(defined[0]!.stack).not.toContain('patched');
    expect(defined[0]!.stack).not.toContain('call-sites.ts');
    const loop = () => patched();
    const ids: Array<number | undefined> = [];
    // From one place: frames carry columns too, so calls from elsewhere on a line are other sites.
    for (let i = 0; i < 3; i++) ids.push(loop().site);
    expect(new Set(ids).size).toBe(1);
    expect(defined).toHaveLength(3);
  });

  it('drops the site used longest ago past its maximum, and never gives an id twice', () => {
    const defined: Defined[] = [];
    const sites = callSites((site) => defined.push(site), { max: 2 });
    const patched = patchOf(sites);
    const calls: Record<string, () => { site?: number }> = { a: () => patched(), b: () => patched(), c: () => patched() };
    const ids: Array<number | undefined> = [];
    // a is used again before c comes, so b is the stalest then.
    for (const name of ['a', 'b', 'a', 'c', 'a', 'b']) ids.push(calls[name]!().site);
    expect(ids).toEqual([1, 2, 1, 3, 1, 4]);
    expect(defined.map((site) => site.id)).toEqual([1, 2, 3, 4]);
  });

  it('takes at most perSecond console sites each second and marks the rest; requests have no cap', () => {
    let now = 0;
    const sites = callSites(() => {}, { perSecond: 2, now: () => now });
    const log = patchOf(sites);
    const request = patchOf(sites, 'request');
    const results = [log(), log(), log(), request()];
    expect(results.map((ref) => ref.site !== undefined)).toEqual([true, true, false, true]);
    expect(results[2]).toEqual({ siteSkipped: true });
    now = 1_000;
    expect(log().site).toBeDefined();
  });

  it('on V8, takes only its own frames and the kind\'s, whatever limit the page set, and puts the limit back', () => {
    const E = Error as { stackTraceLimit?: number };
    const pageLimit = E.stackTraceLimit;
    E.stackTraceLimit = 50;
    try {
      const defined: Defined[] = [];
      const sites = callSites((site) => defined.push(site), { engine: 'v8' });
      const patched = patchOf(sites);
      deep(30, () => patched());
      expect(defined[0]!.stack.split('\n')).toHaveLength(CALL_SITE_FRAMES.console);
      expect(E.stackTraceLimit).toBe(50);
      const request = patchOf(sites, 'request');
      deep(30, () => request());
      expect(defined[1]!.stack.split('\n')).toHaveLength(CALL_SITE_FRAMES.request);
    } finally {
      E.stackTraceLimit = pageLimit;
    }
  });

  it('leaves Error.stackTraceLimit alone on engines whose limit is not to be touched', () => {
    const own = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
    // A write would throw: V8 itself reads the limit only as a plain value, so it cannot be watched with a setter.
    Object.defineProperty(Error, 'stackTraceLimit', { configurable: true, writable: false, value: 10 });
    try {
      const defined: Defined[] = [];
      const sites = callSites((site) => defined.push(site), { engine: 'other' });
      const site = (function appCall() {
        return patchOf(sites)();
      })();
      expect(site.site).toBe(1);
      expect(defined[0]!.stack.split('\n')[0]).toContain('appCall');
    } finally {
      if (own) Object.defineProperty(Error, 'stackTraceLimit', own);
    }
  });

  it('on Hermes, keys a log by its first frames through prepareStackTrace and puts the app\'s back', () => {
    const E = Error as { prepareStackTrace?: unknown; stackTraceLimit?: number };
    const theirs = (_error: unknown, frames: unknown[]) => `theirs: ${frames.length}`;
    E.prepareStackTrace = theirs;
    // Hermes has no limit; V8, which stands in for it here, needs one high enough.
    const pageLimit = E.stackTraceLimit;
    E.stackTraceLimit = 100;
    try {
      const defined: Defined[] = [];
      const sites = callSites((site) => defined.push(site), { engine: 'hermes', keyer: hermesKeyer });
      const patched = patchOf(sites);
      const twice = () => deep(30, () => patched()) as { site?: number };
      const first = twice();
      expect(twice().site).toBe(first.site);
      expect(defined).toHaveLength(1);
      const lines = defined[0]!.stack.split('\n');
      expect(lines).toHaveLength(CALL_SITE_FRAMES.console);
      // Written as Hermes writes a stack, for the server to read like any other.
      expect(lines[0]).toMatch(/^ {4}at \S+ \(.*call-sites\.test\.ts:\d+:\d+\)$/);
      expect(E.prepareStackTrace).toBe(theirs);
      expect(new Error('x').stack).toMatch(/^theirs: /);
    } finally {
      delete E.prepareStackTrace;
      E.stackTraceLimit = pageLimit;
    }
  });

  it('on Hermes, reads a request\'s whole stack, as a library can call from deep down', () => {
    const defined: Defined[] = [];
    const sites = callSites((site) => defined.push(site), { engine: 'hermes', keyer: hermesKeyer });
    const request = patchOf(sites, 'request');
    const E = Error as { stackTraceLimit?: number };
    const pageLimit = E.stackTraceLimit;
    E.stackTraceLimit = 100;
    try {
      deep(30, () => request());
    } finally {
      E.stackTraceLimit = pageLimit;
    }
    expect(defined[0]!.stack.split('\n').length).toBeGreaterThan(CALL_SITE_FRAMES.request);
  });

  it('on Hermes without a keyer, reads the whole stack of a log too', () => {
    const defined: Defined[] = [];
    const sites = callSites((site) => defined.push(site), { engine: 'hermes' });
    const site = (function appLogs() {
      return patchOf(sites)();
    })();
    expect(site.site).toBe(1);
    expect(defined[0]!.stack.split('\n')[0]).toMatch(/at appLogs /);
  });

  it('defines every site again, with new ids, once it has forgotten them', () => {
    const defined: Defined[] = [];
    const sites = callSites((site) => defined.push(site));
    const patched = patchOf(sites);
    const call = () => patched();
    expect(call().site).toBe(1);
    sites.forget();
    expect(call().site).toBe(2);
    expect(defined.map((site) => site.id)).toEqual([1, 2]);
  });

  it('gives no site rather than failing when the engine will not let it take one', () => {
    const own = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
    Object.defineProperty(Error, 'stackTraceLimit', { configurable: true, writable: false, value: 10 });
    try {
      const sites = callSites(() => {}, { engine: 'v8' });
      expect(patchOf(sites)()).toEqual({});
    } finally {
      if (own) Object.defineProperty(Error, 'stackTraceLimit', own);
    }
  });
});

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: any[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  events() {
    return this.sent.filter((m) => m.t === 'events').flatMap((m) => m.events);
  }
}

describe('call sites of console calls', () => {
  const realLog = console.log;
  const realTime = console.time;
  let sockets: FakeSocket[];
  beforeEach(() => {
    vi.useFakeTimers();
    console.log = () => {};
    console.time = () => {};
    sockets = [];
  });
  afterEach(() => {
    getActiveClient()?.stop();
    console.log = realLog;
    console.time = realTime;
    vi.useRealTimers();
  });
  const start = (maxBufferEvents?: number) =>
    createClient({
      url: 'ws://test/client',
      session: { appName: 'Test', platform: 'web', sdk: { name: 'test', version: '0' } },
      plugins: [consolePlugin()],
      flushInterval: 0,
      ...(maxBufferEvents && { maxBufferEvents }),
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    });

  it('sends a site before the first line that names it, and names it from each line after', () => {
    start();
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    const tick = () => console.log('tick');
    // From one line: a site is the whole stack, so the same log called from elsewhere is another site.
    for (let i = 0; i < 2; i++) tick();
    console.time('not a line');
    vi.runOnlyPendingTimers();
    const events = sockets[0]!.events();
    expect(events.map((event: Recorded) => event.kind)).toEqual(['code.site', 'log', 'log']);
    const [site, ...logs] = events;
    expect(logs.map((log: Recorded) => log.payload.site)).toEqual([site.payload.id, site.payload.id]);
    expect(site.payload.stack.split('\n')[0]).toMatch(/at tick .*call-sites\.test\.ts/);
  });

  it('defines its sites again after a reconnect to a server that missed events the buffer no longer has', () => {
    start(3);
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    const known = () => console.log('known');
    const other = () => console.log('other');
    const steps = ['known', 'sent', 'other', 'other', 'other', 'reconnect', 'known'];
    let firstId: number | undefined;
    for (const step of steps) {
      if (step === 'known') known();
      else if (step === 'other') other();
      else if (step === 'sent') {
        vi.runOnlyPendingTimers();
        firstId = sockets[0]!.events()[0].payload.id;
        sockets[0]!.drop();
      } else {
        vi.advanceTimersByTime(60_000);
        sockets.at(-1)!.open();
        // A server that restarted knows nothing of this session, and the buffer of 3 lost the first site.
        sockets.at(-1)!.receive({ t: 'welcome', lastSeq: 0 });
      }
    }
    vi.runOnlyPendingTimers();
    const defined = sockets.at(-1)!.events().filter((event: Recorded) => event.kind === 'code.site');
    expect(defined.at(-1).payload.id).not.toBe(firstId);
    expect(defined.at(-1).payload.stack.split('\n')[0]).toMatch(/at known /);
  });
});

/** What the tests need of a browser's XMLHttpRequest. */
class FakeXHR extends EventTarget {
  readyState = 0;
  status = 0;
  statusText = '';
  responseType: XMLHttpRequestResponseType = '';
  responseText = '';
  response: unknown = null;
  open(_method: string, _url: string) {
    this.readyState = 1;
  }
  setRequestHeader(_name: string, _value: string) {}
  send(_body?: unknown) {}
  getAllResponseHeaders() {
    return '';
  }
}

class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  constructor(public url: string) {}
  addEventListener() {}
  send() {}
  close() {}
}

class FakeEventSource extends EventTarget {
  readyState = 0;
  readonly withCredentials = false;
  constructor(public url: string) {
    super();
  }
  close() {}
}

describe('call sites of requests', () => {
  const scope = globalThis as Record<string, any>;
  const saved = { fetch: scope.fetch, WebSocket: scope.WebSocket, EventSource: scope.EventSource, XMLHttpRequest: scope.XMLHttpRequest };
  const nav = scope.navigator as Record<string, unknown> | undefined;
  let events: Recorded[];
  let teardown: () => void;
  const of = (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload);
  const siteOf = (payload: { site?: number }) => of('code.site').find((site) => site.id === payload.site)?.stack.split('\n')[0];
  const setup = (fetchImpl: unknown = () => new Promise(() => {})) => {
    scope.fetch = fetchImpl;
    scope.XMLHttpRequest = FakeXHR;
    scope.WebSocket = FakeWebSocket;
    scope.EventSource = FakeEventSource;
    if (nav) nav.sendBeacon = () => true;
    events = [];
    const ctx: PluginContext = {
      emit: (kind, payload) => events.push({ kind, payload }),
      serialize: (value) => serialize(value),
      console,
      callSites: callSites((site) => events.push({ kind: 'code.site', payload: site })),
    };
    teardown = networkPlugin({ timing: false, ignoreUrls: ['/ignored'] }).setup!(ctx) as () => void;
  };
  afterEach(() => {
    teardown();
    Object.assign(scope, saved);
    if (nav) delete nav.sendBeacon;
  });

  it('names the app\'s line for fetch, sendBeacon, WebSocket and EventSource', () => {
    setup();
    (function fetchesHere() {
      void fetch('https://api.test/a');
    })();
    (function beaconHere() {
      navigator.sendBeacon('https://api.test/b', 'x');
    })();
    (function socketHere() {
      new WebSocket('wss://api.test/c');
    })();
    (function streamHere() {
      new EventSource('https://api.test/d');
    })();
    const [fetched, beacon] = of('network.request');
    expect(siteOf(fetched)).toMatch(/at fetchesHere /);
    if (nav) expect(siteOf(beacon)).toMatch(/at beaconHere /);
    expect(siteOf(of('ws.connect')[0])).toMatch(/at socketHere /);
    expect(siteOf(of('sse.connect')[0])).toMatch(/at streamHere /);
  });

  it('takes an XHR\'s site where it was opened, as libraries send it later', async () => {
    setup();
    const xhr = new XMLHttpRequest();
    (function opensHere() {
      xhr.open('GET', 'https://api.test/x');
    })();
    await Promise.resolve();
    (function sendsLater() {
      xhr.send();
    })();
    expect(siteOf(of('network.request')[0])).toMatch(/at opensHere /);
  });

  it('takes no site for a request it does not record', () => {
    setup();
    void fetch('https://api.test/ignored');
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://api.test/ignored');
    xhr.send();
    expect(events).toEqual([]);
  });

  it('takes the site of a fetch that runs over XHR in the fetch the app called', () => {
    // React Native's whatwg-fetch opens and sends an XHR inside fetch.
    const polyfill = Object.assign(
      function fetch(url: string) {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url);
        xhr.send();
        return new Promise(() => {});
      },
      { polyfill: true },
    );
    setup(polyfill);
    (function appFetches() {
      void fetch('https://api.test/rn');
    })();
    const [request] = of('network.request');
    expect(request.initiator).toBe('fetch');
    expect(siteOf(request)).toMatch(/at appFetches /);
  });
});
