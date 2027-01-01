import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consolePlugin, createClient, getActiveClient, type ClientOptions, type Plugin } from '../src/index.js';
import { replayedLog } from '../src/plugins/console.js';
import type { SocketLike } from '../src/transport.js';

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

function setup(plugins: Plugin[] = [], extra: Partial<ClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const client = createClient({
    url: 'ws://test/client',
    session: { appName: 'Test', platform: 'web', sdk: { name: 'test', version: '0' } },
    plugins,
    flushInterval: 0,
    // Call sites have tests of their own (call-sites.test.ts); here they would add an event before each log.
    callSites: false,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    ...extra,
  });
  return { client, sockets };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  getActiveClient()?.stop();
  vi.useRealTimers();
});

describe('a client of a server', () => {
  it('connects when told to, sends what it recorded until then, and goes on after it disconnects', async () => {
    const { client, sockets } = setup([consolePlugin()], { lazy: true });
    console.log('before');
    await settle();
    expect(sockets).toHaveLength(0);

    client.connect();
    client.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    await settle();
    expect(sockets[0]!.events().map((event) => event.payload.args)).toEqual([['before']]);

    client.disconnect();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
    console.log('between');
    client.connect();
    sockets[1]!.open();
    sockets[1]!.receive({ t: 'welcome', lastSeq: 1 });
    await settle();
    expect(sockets[1]!.events().map((event) => event.payload.args)).toEqual([['between']]);

    client.stop();
    client.connect();
    expect(sockets).toHaveLength(2);
  });

  it('marks logs and requests with what they were for, and nothing else', async () => {
    let during: string | undefined = 'r1';
    const emitted: Plugin = {
      name: 'test',
      setup(ctx) {
        ctx.emit('network.request', { id: 'a', initiator: 'other', method: 'GET', url: 'http://x/', headers: {} });
        ctx.emit('network.error', { id: 'a', message: 'no', duration: 1, aborted: false });
        during = undefined;
        ctx.emit('log', { level: 'log', source: 'api', args: [] });
        return () => {};
      },
    };
    const { sockets } = setup([emitted], { context: () => (during ? { during } : undefined) });
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    await settle();
    expect(sockets[0]!.events().map((event) => event.payload.during)).toEqual(['r1', undefined, undefined]);
  });
});

describe('server logs React repeats in the browser', () => {
  const style = 'background: #e6e6e6;background: light-dark(rgba(0,0,0,0.1), rgba(255,255,255,0.25));color: #000000;border-radius: 2px';

  it('loses the badge and says where it ran', () => {
    expect(replayedLog(['%c%s%c Stock read', style, ' Server ', '', { left: 3 }])).toEqual({ env: 'Server', args: ['Stock read', { left: 3 }] });
    expect(replayedLog(['%c%s%c', style, ' Cache ', '', { left: 3 }])).toEqual({ env: 'Cache', args: [{ left: 3 }] });
  });

  it('leaves the log of an app alone that styles its own', () => {
    expect(replayedLog(['%c%s%c ready', 'color: red', ' Server ', ''])).toBeUndefined();
    expect(replayedLog(['%c%s%c ready', style, ' Worker ', ''])).toBeUndefined();
    expect(replayedLog(['%cready', style])).toBeUndefined();
  });

  it('is recorded with its environment, and with no call site, which would be React’s', async () => {
    const { sockets } = setup([consolePlugin()], { callSites: true });
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    console.log('%c%s%c Stock read', style, ' Server ', '', 3);
    console.log('of the page');
    vi.runOnlyPendingTimers();
    const logs = sockets[0]!.events().filter((event) => event.kind === 'log');
    expect(logs[0].payload).toMatchObject({ args: ['Stock read', 3], env: 'Server' });
    expect(logs[0].payload.site).toBeUndefined();
    expect(logs[1].payload.env).toBeUndefined();
    expect(logs[1].payload.site).toBeDefined();
  });
});

describe('createClient', () => {
  it('says hello on open and sends events only after the welcome', () => {
    const { client, sockets } = setup();
    const socket = sockets[0]!;
    socket.open();
    expect(socket.sent[0]).toMatchObject({ t: 'hello', protocol: 1, session: { appName: 'Test', id: client.session.id } });

    client.log('info', 'hello', { a: 1 });
    vi.runOnlyPendingTimers();
    expect(socket.events()).toEqual([]);

    socket.receive({ t: 'welcome', lastSeq: 0 });
    expect(socket.events()).toMatchObject([
      { seq: 1, kind: 'log', payload: { level: 'info', source: 'api', args: ['hello', { a: 1 }] } },
    ]);
    expect(client.connected).toBe(true);
  });

  it('sends at once from a hidden page, whose timers the browser holds back', async () => {
    const { client, sockets } = setup([], { flushInterval: 50 });
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ t: 'welcome', lastSeq: 0 });
    const page = { visibilityState: 'visible' };
    (globalThis as { document?: unknown }).document = page;
    try {
      client.log('log', 'visible');
      await settle();
      expect(socket.events()).toEqual([]);

      // A batch waiting on its timer goes out too once the page is hidden.
      page.visibilityState = 'hidden';
      client.log('log', 'hidden');
      client.log('log', 'same task');
      expect(socket.events()).toEqual([]);
      await settle();
      expect(socket.events().map((e: any) => e.payload.args[0])).toEqual(['visible', 'hidden', 'same task']);
      expect(socket.sent.filter((m) => m.t === 'events')).toHaveLength(1);

      vi.advanceTimersByTime(50);
      expect(socket.sent.filter((m) => m.t === 'events')).toHaveLength(1);
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
  });

  it('names its plugins in the hello', () => {
    const { sockets } = setup([{ name: 'network' }, { name: 'state' }]);
    sockets[0]!.open();
    expect(sockets[0]!.sent[0]).toMatchObject({ t: 'hello', session: { plugins: ['network', 'state'] } });
  });

  it('after a reconnect resends only what the server is missing', () => {
    const { client, sockets } = setup();
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    client.log('log', 'one');
    client.log('log', 'two');
    client.log('log', 'three');
    vi.runOnlyPendingTimers();
    expect(sockets[0]!.events().map((e: any) => e.seq)).toEqual([1, 2, 3]);

    sockets[0]!.drop();
    expect(client.connected).toBe(false);
    vi.advanceTimersByTime(1_000);
    const second = sockets[1]!;
    second.open();
    second.receive({ t: 'welcome', lastSeq: 2 });
    expect(second.events().map((e: any) => e.seq)).toEqual([3]);
  });

  it('drops the oldest events when the buffer is full', () => {
    const { client, sockets } = setup([], { maxBufferEvents: 2 });
    client.log('log', 'a');
    client.log('log', 'b');
    client.log('log', 'c');
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    expect(sockets[0]!.events().map((e: any) => e.payload.args[0])).toEqual(['b', 'c']);
  });

  it('runs plugin commands and reports results and errors', async () => {
    const plugin: Plugin = {
      name: 'demo',
      commands: {
        echo: (params) => ({ got: params }),
        fail: () => {
          throw new Error('nope');
        },
      },
    };
    const { sockets } = setup([plugin]);
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ t: 'welcome', lastSeq: 0 });
    socket.receive({ t: 'command', id: 'c1', plugin: 'demo', method: 'echo', params: 42 });
    socket.receive({ t: 'command', id: 'c2', plugin: 'demo', method: 'fail' });
    socket.receive({ t: 'command', id: 'c3', plugin: 'demo', method: 'missing' });
    await settle();
    // Synchronous failures reply before awaited successes, so compare in id order.
    const results = socket.sent.filter((m) => m.t === 'result').sort((a, b) => a.id.localeCompare(b.id));
    expect(results).toEqual([
      { t: 'result', id: 'c1', ok: true, result: { got: 42 } },
      { t: 'result', id: 'c2', ok: false, error: 'nope' },
      { t: 'result', id: 'c3', ok: false, error: 'Unknown command demo.missing' },
    ]);
  });

  it('records console calls, still calls the original, and restores it on stop', () => {
    const calls: unknown[][] = [];
    const realWarn = console.warn;
    const stub = (...args: unknown[]) => calls.push(args);
    console.warn = stub;
    try {
      const { client, sockets } = setup([consolePlugin()]);
      sockets[0]!.open();
      sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
      console.warn('careful', { n: 1 });
      vi.runOnlyPendingTimers();
      expect(calls).toEqual([['careful', { n: 1 }]]);
      expect(sockets[0]!.events()).toMatchObject([
        { kind: 'log', payload: { level: 'warn', source: 'console', args: ['careful', { n: 1 }] } },
      ]);
      client.stop();
      expect(console.warn).toBe(stub);
    } finally {
      console.warn = realWarn;
    }
  });

  it('records groups, tables, timers, counters, assertions and traces the way browsers print them', () => {
    const names = ['log', 'warn', 'error', 'table', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeLog', 'timeEnd', 'count', 'countReset', 'assert', 'trace'] as const;
    const real = names.map((name) => [name, console[name]] as const);
    for (const name of names) (console as unknown as Record<string, () => void>)[name] = () => {};
    try {
      const { client, sockets } = setup([consolePlugin()]);
      sockets[0]!.open();
      sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
      console.group('Loading');
      console.log('inside');
      console.groupCollapsed();
      console.table([{ a: 1 }], ['a']);
      console.groupEnd();
      console.groupEnd();
      // One more than was opened.
      console.groupEnd();
      console.log('outside');
      console.count();
      console.count('clicks');
      console.count();
      console.countReset('nope');
      console.assert(true, 'fine');
      console.assert(false, 'Expected %d items', 3);
      console.assert(false);
      console.timeEnd('missing');
      console.time('load');
      console.timeLog('load', 'step');
      console.timeEnd('load');
      console.error(Object.assign(new Error('Uncaught (in promise, id: 0): "Error: Session expired"'), { stack: undefined }));
      console.trace('here');
      vi.runOnlyPendingTimers();
      const payloads = sockets[0]!.events().map((event: { payload: unknown }) => event.payload);
      expect(payloads.slice(0, 14)).toEqual([
        { level: 'log', source: 'console', args: ['Loading'], method: 'group' },
        { level: 'log', source: 'console', args: ['inside'], depth: 1 },
        { level: 'log', source: 'console', args: ['console.groupCollapsed'], depth: 1, method: 'groupCollapsed' },
        { level: 'log', source: 'console', args: [[{ a: 1 }], ['a']], depth: 2, method: 'table' },
        { level: 'log', source: 'console', args: ['outside'] },
        { level: 'log', source: 'console', args: ['default: 1'] },
        { level: 'log', source: 'console', args: ['clicks: 1'] },
        { level: 'log', source: 'console', args: ['default: 2'] },
        { level: 'warn', source: 'console', args: ["Count for 'nope' does not exist"] },
        { level: 'error', source: 'console', args: ['Assertion failed: Expected %d items', 3] },
        { level: 'error', source: 'console', args: ['Assertion failed'] },
        { level: 'warn', source: 'console', args: ["Timer 'missing' does not exist"] },
        { level: 'log', source: 'console', args: [expect.stringMatching(/^load: \d+\.\d{3} ms$/), 'step'] },
        { level: 'log', source: 'console', args: [expect.stringMatching(/^load: \d+\.\d{3} ms$/)] },
      ]);
      expect(payloads[14]).toMatchObject({ level: 'error', source: 'unhandledrejection' });
      const trace = payloads[15] as { method: string; args: [string, { $t: string; name: string; stack: string }] };
      expect(trace.method).toBe('trace');
      expect(trace.args[0]).toBe('here');
      expect(trace.args[1]).toMatchObject({ $t: 'error', name: 'Trace' });
      // The stack starts at the app's call, not in the SDK.
      expect(trace.args[1].stack.split('\n')[0]).toBe('Trace');
      expect(trace.args[1].stack.split('\n')[1]).toContain('client.test.ts');
      client.stop();
    } finally {
      for (const [name, original] of real) (console as unknown as Record<string, unknown>)[name] = original;
    }
  });

  it('leaves a console wrapper installed after its own on stop', () => {
    const calls: unknown[][] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => calls.push(args);
    try {
      const { client } = setup([consolePlugin()]);
      // LogBox and Sentry wrap console.error this way.
      const ours = console.error;
      const theirs = (...args: unknown[]) => ours(...args);
      console.error = theirs;
      client.stop();
      expect(console.error).toBe(theirs);
      console.error('after stop');
      expect(calls).toEqual([['after stop']]);
    } finally {
      console.error = realError;
    }
  });

  it('prints but does not record console calls that match an ignore pattern', () => {
    const calls: unknown[][] = [];
    const realInfo = console.info;
    console.info = (...args: unknown[]) => calls.push(args);
    try {
      const { client, sockets } = setup([consolePlugin({ ignore: [/React DevTools/] })]);
      sockets[0]!.open();
      sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
      console.info('%cDownload the React DevTools for a better development experience', 'font-weight:bold');
      console.info('kept', 'React DevTools');
      vi.runOnlyPendingTimers();
      expect(calls).toHaveLength(2);
      expect(sockets[0]!.events()).toMatchObject([{ kind: 'log', payload: { level: 'info', args: ['kept', 'React DevTools'] } }]);
      client.stop();
    } finally {
      console.info = realInfo;
    }
  });

  it('dates what the page timed by both of its clocks, and nothing else', () => {
    const { client, sockets } = setup([
      {
        name: 'timed',
        setup(ctx) {
          ctx.emit('perf.timing', { kind: 'mark', name: 'boot', start: 12 });
          ctx.emit('storage.change', { adapter: 'localStorage', op: 'set', key: 'theme' });
        },
      },
    ]);
    sockets[0]!.open();
    sockets[0]!.receive({ t: 'welcome', lastSeq: 0 });
    vi.runOnlyPendingTimers();
    const [timing, other] = sockets[0]!.events();
    expect(timing.mono).toBeCloseTo(performance.now(), -3);
    expect('mono' in other).toBe(false);
    client.stop();
  });

  it('replaces an earlier client instead of patching twice', () => {
    const realLog = console.log;
    const stub = () => {};
    console.log = stub;
    try {
      setup([consolePlugin()]);
      const second = setup([consolePlugin()]).client;
      expect(getActiveClient()).toBe(second);
      second.stop();
      // Only unwinds to the stub if the first client removed its patch when it was replaced.
      expect(console.log).toBe(stub);
    } finally {
      console.log = realLog;
    }
  });
});
