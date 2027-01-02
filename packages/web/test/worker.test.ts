// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveClient } from '@capybara-devtools/core';
import { initWorker, workerName, type WorkerInitOptions } from '../src/worker.js';
import { isWorkerError, workersPlugin, WORKER_KEY } from '../src/workers.js';

/** The server's end of what the SDK connects to. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen?: (event: unknown) => void;
  onmessage?: (event: unknown) => void;
  onclose?: (event: unknown) => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
    this.onmessage?.({ data: JSON.stringify({ t: 'welcome', lastSeq: 0 }) });
  }
  events() {
    return this.sent.filter((m) => m.t === 'events').flatMap((m) => m.events);
  }
}

const PAGE = { sessionId: 'page-1', url: 'ws://192.0.2.7:7357/client', timeOrigin: 0 };
/** What the worker posts to its page. */
let posted: any[] = [];
const listeners: Array<[string, EventListener]> = [];

/** Node's global as a dedicated worker's: what the page posts comes as `message` events on it. */
function asWorker(href = 'http://localhost:5173/src/search.worker.ts?worker_file&type=module', name = '') {
  posted = [];
  const target = new EventTarget();
  vi.stubGlobal('DedicatedWorkerGlobalScope', { [Symbol.hasInstance]: (value: unknown) => value === globalThis });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('location', { href });
  vi.stubGlobal('name', name);
  vi.stubGlobal('navigator', { userAgent: 'Test' });
  vi.stubGlobal('postMessage', (message: unknown) => posted.push(message));
  vi.stubGlobal('addEventListener', (type: string, listener: EventListener) => {
    listeners.push([type, listener]);
    target.addEventListener(type, listener);
  });
  vi.stubGlobal('removeEventListener', (type: string, listener: EventListener) => target.removeEventListener(type, listener));
  return {
    fromPage: (data: unknown) => target.dispatchEvent(new MessageEvent('message', { data })),
    emit: (event: Event) => target.dispatchEvent(event),
  };
}
const quiet: WorkerInitOptions = { network: false, tasks: false };
const settle = () => vi.advanceTimersByTimeAsync(300);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  for (const level of ['log', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  getActiveClient()?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('initWorker', () => {
  it('does nothing outside a worker, when turned off, or in a production build', () => {
    expect(initWorker()).toBeUndefined();
    asWorker();
    expect(initWorker({ enabled: false })).toBeUndefined();
    vi.stubEnv('NODE_ENV', 'production');
    expect(initWorker()).toBeUndefined();
    expect(posted).toEqual([]);
    expect(initWorker({ ...quiet, allowProduction: true })).toBeDefined();
  });

  it('asks its page, connects where the page does, and joins its session on its clock', async () => {
    const { fromPage } = asWorker();
    const heard = vi.fn();
    const client = initWorker(quiet)!;
    globalThis.addEventListener('message', heard);
    expect(posted).toEqual([{ [WORKER_KEY]: 'hello' }]);
    expect(FakeSocket.all).toEqual([]);
    fromPage({ [WORKER_KEY]: 'page', ...PAGE, timeOrigin: performance.timeOrigin - 1_234 });
    expect(FakeSocket.all.map((one) => one.url)).toEqual([PAGE.url]);
    FakeSocket.all[0]!.open();
    expect(FakeSocket.all[0]!.sent[0]).toMatchObject({
      t: 'hello',
      session: { appName: 'search (worker)', platform: 'web' },
      join: { sessionId: 'page-1', thread: { id: client.session.id, name: 'search', url: 'http://localhost:5173/src/search.worker.ts?worker_file&type=module' }, shift: 1_234 },
    });
    // The app hears its own messages, and never the SDK's.
    fromPage('from the app');
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0]![0] as MessageEvent).data).toBe('from the app');
  });

  it('is named as the page named it, and one of a blob that has no name is a worker', () => {
    const { fromPage } = asWorker('blob:http://localhost:5173/0b1c', 'search');
    initWorker(quiet);
    fromPage({ [WORKER_KEY]: 'page', ...PAGE });
    FakeSocket.all[0]!.open();
    expect(FakeSocket.all[0]!.sent[0].join.thread.name).toBe('search');
    getActiveClient()?.stop();
    asWorker('blob:http://localhost:5173/0b1c');
    expect(initWorker(quiet)!.session.appName).toBe('worker (worker)');
  });

  it('is named after its file, without what bundlers add to it, unless it is given a name', () => {
    const names = {
      '/src/search.worker.ts': 'search',
      '/assets/search.worker-DBPFWhkQ.js': 'search',
      '/assets/my-searcher.js': 'my-searcher',
      '/worker.js': 'worker',
      '/_next/static/chunks/_app-pages-browser_app_find_search_worker_ts.js': 'app_find_search',
      '/_next/static/chunks/turbopack-worker-%5Bclient-fs%5D__next_1_hyo._.js': 'worker',
      '/': 'worker',
    };
    expect(Object.fromEntries(Object.keys(names).map((path) => [path, workerName(path)]))).toEqual(names);
    asWorker(undefined, 'from the page');
    expect(initWorker({ ...quiet, name: 'finder' })!.session.appName).toBe('finder (worker)');
  });

  it('records what it does before its page answers', async () => {
    const { fromPage } = asWorker();
    initWorker(quiet);
    console.log('first thing');
    fromPage({ [WORKER_KEY]: 'page', ...PAGE });
    FakeSocket.all[0]!.open();
    await settle();
    expect(FakeSocket.all[0]!.events().filter((e) => e.kind === 'log').map((e) => e.payload.args[0])).toEqual(['first thing']);
  });

  it('records uncaught errors with their stack, and rejections, which the page never hears of', async () => {
    const { fromPage, emit } = asWorker();
    initWorker(quiet);
    fromPage({ [WORKER_KEY]: 'page', ...PAGE });
    FakeSocket.all[0]!.open();
    emit(Object.assign(new Event('error'), { error: new Error('Thrown in the worker') }));
    emit(Object.assign(new Event('unhandledrejection'), { reason: new Error('Rejected in the worker') }));
    await settle();
    const logs = FakeSocket.all[0]!.events().filter((e) => e.kind === 'log').map((e) => e.payload);
    expect(logs.map((log) => [log.source, log.args[0].message])).toEqual([
      ['uncaught', 'Thrown in the worker'],
      ['unhandledrejection', 'Rejected in the worker'],
    ]);
    expect(logs[0].args[0].stack).toContain('worker.test.ts');
  });

  it('is an app of its own when no page answers, on the port it was given', async () => {
    asWorker();
    initWorker({ ...quiet, port: 7999, appName: 'Search' });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(FakeSocket.all).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeSocket.all.map((one) => one.url)).toEqual(['ws://localhost:7999/client']);
    FakeSocket.all[0]!.open();
    expect(FakeSocket.all[0]!.sent[0].session.appName).toBe('Search');
    expect(FakeSocket.all[0]!.sent[0].join).toBeUndefined();
  });

  it('gives the client it has when it is called again', () => {
    asWorker();
    expect(initWorker(quiet)).toBe(initWorker(quiet));
    expect(posted).toHaveLength(1);
  });
});

describe('workersPlugin', () => {
  class NativeWorker extends EventTarget {
    posted: unknown[] = [];
    constructor(
      readonly url: string,
      readonly options?: object,
    ) {
      super();
    }
    postMessage(message: unknown) {
      this.posted.push(message);
    }
    say(data: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  const make = (page: Parameters<typeof workersPlugin>[0] = () => PAGE) => {
    vi.stubGlobal('Worker', NativeWorker);
    const stop = workersPlugin(page).setup!({} as never) as () => void;
    const Patched = globalThis.Worker as unknown as typeof NativeWorker;
    return { stop, Patched };
  };

  it('answers a worker that says hello, before the app hears of it', async () => {
    const { Patched } = make();
    const worker = new Patched('/search.js', { name: 'search' });
    const heard: unknown[] = [];
    worker.addEventListener('message', (event) => heard.push((event as MessageEvent).data));
    worker.say({ [WORKER_KEY]: 'hello' });
    await settle();
    expect(worker.posted).toEqual([{ [WORKER_KEY]: 'page', ...PAGE }]);
    worker.say({ found: 3 });
    worker.say(null);
    expect(heard).toEqual([{ found: 3 }, null]);
  });

  it('sends nothing to a worker without the SDK, and leaves the constructor as the app knows it', () => {
    const { Patched, stop } = make();
    const worker = new Patched('/plain.js', { type: 'module' });
    worker.say('ready');
    expect(worker.posted).toEqual([]);
    expect([worker instanceof NativeWorker, worker instanceof Patched, Patched.name, Patched.length, worker.url]).toEqual([true, true, 'NativeWorker', 2, '/plain.js']);
    class Own extends Patched {}
    expect(new Own('/own.js')).toBeInstanceOf(Own);
    stop();
    expect(globalThis.Worker).toBe(NativeWorker);
  });

  it('knows an error of a worker that records its own, and no other', async () => {
    const { Patched } = make();
    const at = { message: 'Uncaught Error: boom', filename: 'http://localhost:5173/search.js', lineno: 4 };
    const plain = new Patched('/plain.js');
    plain.dispatchEvent(Object.assign(new Event('error'), at));
    expect(isWorkerError(at)).toBe(false);
    const worker = new Patched('/search.js');
    worker.say({ [WORKER_KEY]: 'hello' });
    worker.dispatchEvent(Object.assign(new Event('error'), at));
    expect([isWorkerError(at), isWorkerError({ ...at, lineno: 5 })]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(300);
    expect(isWorkerError(at)).toBe(false);
  });

  it('does without where there are no workers, and lets one of a page that is not recorded wait', async () => {
    vi.stubGlobal('Worker', undefined);
    expect(workersPlugin(() => PAGE).setup!({} as never)).toBeUndefined();
    const { Patched } = make(() => undefined);
    const worker = new Patched('/search.js');
    worker.say({ [WORKER_KEY]: 'hello' });
    await settle();
    expect(worker.posted).toEqual([]);
  });
});
