import type { MockBook, MockRule } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerFetch, answerXhr, networkPlugin, serialize, type PluginContext } from '../src/index.js';
import { createMocks, type MockOptions } from '../src/plugins/network/mock.js';

type Recorded = { kind: string; payload: any };
let at = 0;
const rule = (url: string, extra: Partial<MockRule> = {}): MockRule => ({ id: `m${++at}`, enabled: true, match: { kind: 'contains', url }, action: 'respond', by: 'ui', at, ...extra });

const teardowns: Array<() => void> = [];
const realFetch = globalThis.fetch;
/** The server's side of every request that gets through, by URL. */
const server = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ from: 'server', url: String(input) }), { status: 200, headers: { 'content-type': 'application/json', 'content-length': '40' } }));

const answers = { fetch: answerFetch, xhr: answerXhr };

function harness(rules?: MockRule[], options: Partial<MockOptions> = {}) {
  const events: Recorded[] = [];
  const warned: string[] = [];
  const ctx: PluginContext = {
    emit: (kind, payload) => events.push({ kind, payload }),
    serialize: (value) => serialize(value),
    console: { ...console, warn: (text) => warned.push(String(text)) },
  };
  const { mocks, plugin } = createMocks({ answers: () => answers, ...options });
  const stops = [plugin.setup!(ctx) as () => void, networkPlugin({}, mocks).setup!(ctx) as () => void];
  const stop = () => {
    for (const one of stops.splice(0)) one();
  };
  teardowns.push(stop);
  const send = (book: MockBook | undefined) => plugin.mocks!(book);
  if (rules) send({ rules });
  return { events, warned, send, stop, status: () => plugin.commands!.status!(undefined) as MockBook & { unconfirmed: boolean }, of: (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload) };
}

beforeEach(() => {
  server.mockClear();
  globalThis.fetch = server as unknown as typeof fetch;
});
afterEach(() => {
  for (const stop of teardowns.splice(0)) stop();
  globalThis.fetch = realFetch;
  delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  vi.useRealTimers();
});

describe('fetch under mock rules', () => {
  it('answers without the network, and is recorded as any other with what answered it', async () => {
    const { of } = harness([rule('/api/cart', { status: 500, statusText: 'Broken', body: '{"error":"x"}', headers: { 'x-a': '1' } })]);
    const response = await fetch('http://shop.test/api/cart#top');
    expect(server).not.toHaveBeenCalled();
    expect([response.status, response.ok, response.statusText, response.url, response.clone().url, response.headers.get('content-type'), response.headers.get('x-a')]).toEqual([500, false, 'Broken', 'http://shop.test/api/cart', 'http://shop.test/api/cart', 'application/json', '1']);
    expect(await response.json()).toEqual({ error: 'x' });
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(1));
    expect(of('network.response')[0]).toMatchObject({ status: 500, body: { text: '{"error":"x"}' } });
    expect(of('network.mock')).toEqual([{ id: of('network.request')[0].id, rule: expect.any(String), action: 'respond', label: '/api/cart → 500' }]);
  });

  it('leaves a request no rule is for exactly as it was', async () => {
    const { of } = harness([rule('/api/cart')]);
    const init = { method: 'POST', body: 'x' };
    const response = await fetch('http://shop.test/api/users', init);
    expect(server.mock.calls).toEqual([['http://shop.test/api/users', init]]);
    expect(response.status).toBe(200);
    expect(of('network.mock')).toEqual([]);
  });

  it('fails as the network does, with no guess at why', async () => {
    const { of } = harness([rule('/a', { action: 'fail' }), rule('/b', { action: 'block' })]);
    await expect(fetch('http://shop.test/a')).rejects.toThrow(TypeError);
    await expect(fetch('http://shop.test/b')).rejects.toThrow('Failed to fetch');
    expect(of('network.error').map(({ message, cause }) => [message, cause])).toEqual([['Failed to fetch', undefined], ['Failed to fetch', undefined]]);
    expect(of('network.mock').map(({ action }) => action)).toEqual(['fail', 'block']);
  });

  it('waits, and stops waiting for a request that is aborted', async () => {
    const { of } = harness([rule('/slow', { action: 'delay', delayMs: 20 }), rule('/never', { delayMs: 60_000 })]);
    const began = performance.now();
    expect((await fetch('http://shop.test/slow')).status).toBe(200);
    expect(performance.now() - began).toBeGreaterThanOrEqual(19);
    const controller = new AbortController();
    const reason = new Error('changed my mind');
    const waiting = fetch('http://shop.test/never', { signal: controller.signal });
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await expect(fetch('http://shop.test/never', { signal: AbortSignal.timeout(10) })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(of('network.error')).toHaveLength(2);
    expect(server).toHaveBeenCalledTimes(1);
  });

  it('changes a real answer and keeps the rest of it', async () => {
    harness([rule('/status', { action: 'modify', status: 503, headers: { 'x-a': '1' } }), rule('/body', { action: 'modify', body: '[]' }), rule('/none', { action: 'modify', status: 204 })]);
    const status = await fetch('http://shop.test/status');
    expect([status.status, status.headers.get('x-a'), (await status.json()).from]).toEqual([503, '1', 'server']);
    const body = await fetch('http://shop.test/body');
    expect([body.status, body.headers.get('content-type'), body.headers.get('content-length'), await body.text()]).toEqual([200, 'application/json', null, '[]']);
    expect([(await fetch('http://shop.test/none')).status]).toEqual([204]);
    expect(server).toHaveBeenCalledTimes(3);
  });

  it('leaves alone what it cannot change, and says why', async () => {
    const { of } = harness([rule('/', { action: 'modify', body: '[]' })]);
    server.mockResolvedValueOnce(new Response('data: 1\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    expect(await (await fetch('http://shop.test/events')).text()).toBe('data: 1\n\n');
    const opaque = Object.defineProperty(new Response(null), 'type', { value: 'opaque' });
    server.mockResolvedValueOnce(opaque);
    expect((await fetch('http://shop.test/other')).type).toBe('opaque');
    expect(of('network.mock').filter(({ action }) => action === 'skipped').map(({ why }) => why)).toEqual([expect.stringContaining('event stream'), expect.stringContaining('no-cors')]);
  });

  it('lets a request it holds go to the server once the rule is off', async () => {
    const held = rule('/held', { status: 418, delayMs: 60_000 });
    const { send, of } = harness([held]);
    const waiting = fetch('http://shop.test/held');
    await new Promise((resolve) => setTimeout(resolve, 5));
    send({ rules: [held], off: true });
    expect((await waiting).status).toBe(200);
    expect(of('network.mock').at(-1)).toMatchObject({ action: 'skipped', why: expect.stringContaining('turned off') });
  });
});

/** A browser's XHR as far as the SDK uses it: its values are getters of the prototype, and `send` is the network. */
class BrowserXHR extends EventTarget {
  upload = new EventTarget();
  timeout = 0;
  responseType: XMLHttpRequestResponseType = '';
  sent = 0;
  private real = { ready: 0, status: 0, text: '', headers: '' };
  get readyState() {
    return this.real.ready;
  }
  get status() {
    return this.real.status;
  }
  get statusText() {
    return this.real.status ? 'OK' : '';
  }
  get responseURL() {
    return 'real';
  }
  get responseText() {
    return this.real.text;
  }
  get response() {
    return this.real.text;
  }
  get responseXML() {
    return null;
  }
  open(_method: string, _url: string, _async?: boolean) {
    const fresh = this.real.ready !== 1;
    this.real = { ready: 1, status: 0, text: '', headers: '' };
    if (fresh) this.dispatchEvent(new Event('readystatechange'));
  }
  setRequestHeader() {}
  getResponseHeader(name: string) {
    return /^content-type$/i.test(name) && this.real.status ? 'text/plain' : null;
  }
  getAllResponseHeaders() {
    return this.real.headers;
  }
  abort() {}
  send() {
    this.sent++;
    queueMicrotask(() => {
      this.real = { ready: 4, status: 200, text: 'from the server', headers: 'content-length: 15\r\ncontent-type: text/plain\r\n' };
      for (const type of ['readystatechange', 'load', 'loadend']) this.dispatchEvent(new Event(type));
    });
  }
}

describe('XHR under mock rules', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = BrowserXHR;
    (globalThis as Record<string, unknown>).ProgressEvent ??= class extends Event {};
  });
  const types = ['readystatechange', 'loadstart', 'progress', 'load', 'error', 'timeout', 'abort', 'loadend'];
  function open(url: string, method = 'GET', setup: (xhr: XMLHttpRequest) => void = () => {}) {
    const xhr = new XMLHttpRequest();
    const log: string[] = [];
    for (const type of types) xhr.addEventListener(type, () => log.push(type === 'readystatechange' ? `state ${xhr.readyState}` : type));
    xhr.open(method, url);
    setup(xhr);
    const ended = new Promise<void>((resolve) => xhr.addEventListener('loadend', () => resolve()));
    return { xhr, log, ended, sent: () => (xhr as unknown as BrowserXHR).sent };
  }

  it('answers with a real one’s events and values, and is recorded', async () => {
    const { of } = harness([rule('/api', { status: 404, body: '{"a":1}', headers: { 'X-B': '2', 'Set-Cookie': 'no' } })]);
    const { xhr, log, ended, sent } = open('http://shop.test/api', 'GET', (one) => (one.responseType = 'json'));
    xhr.send();
    expect(log).toEqual(['state 1', 'loadstart']);
    await ended;
    expect(log).toEqual(['state 1', 'loadstart', 'state 2', 'state 3', 'progress', 'state 4', 'load', 'loadend']);
    expect([xhr.status, xhr.response, xhr.response === xhr.response, xhr.responseURL, xhr.getResponseHeader('x-b'), xhr.getAllResponseHeaders()]).toEqual([404, { a: 1 }, true, 'http://shop.test/api', '2', 'content-type: application/json\r\nx-b: 2\r\n']);
    expect(() => xhr.responseText).toThrow(/responseType/);
    expect(sent()).toBe(0);
    expect(of('network.response')[0]).toMatchObject({ status: 404, body: { text: '{"a":1}' } });
  });

  it('ends as the standard says on a failure, a timeout and an abort', async () => {
    const { of } = harness([rule('/fail', { action: 'fail' }), rule('/slow', { delayMs: 60_000 })]);
    const failed = open('http://shop.test/fail');
    failed.xhr.send();
    await failed.ended;
    expect([failed.log.slice(2), failed.xhr.status]).toEqual([['state 4', 'error', 'loadend'], 0]);
    const late = open('http://shop.test/slow', 'GET', (xhr) => (xhr.timeout = 10));
    late.xhr.send();
    await late.ended;
    expect(late.log.slice(2)).toEqual(['state 4', 'timeout', 'loadend']);
    const aborted = open('http://shop.test/slow');
    aborted.xhr.send();
    expect(() => aborted.xhr.send()).toThrow(/must be OPENED/);
    aborted.xhr.abort();
    expect([aborted.log.slice(2), aborted.xhr.readyState, aborted.xhr.status]).toEqual([['state 4', 'abort', 'loadend'], 0, 0]);
    expect(of('network.error').map(({ message }) => message)).toEqual(['Network request failed', 'Request timed out', 'Request aborted']);
  });

  it('is the browser’s again once it is opened again', async () => {
    harness([rule('/api', { status: 500, body: 'made up' })]);
    const { xhr, log, ended, sent } = open('http://shop.test/api');
    xhr.send();
    await ended;
    log.length = 0;
    const again = new Promise<void>((resolve) => xhr.addEventListener('loadend', () => resolve()));
    xhr.open('GET', 'http://shop.test/real');
    expect([log, xhr.readyState, xhr.status]).toEqual([['state 1'], 1, 0]);
    xhr.send();
    await again;
    expect([xhr.status, xhr.responseText, sent()]).toEqual([200, 'from the server', 1]);
  });

  it('changes what a real answer reads as', async () => {
    const { of } = harness([rule('/api', { action: 'modify', status: 503, body: 'changed', headers: { 'X-B': '2' } })]);
    const { xhr, ended, sent } = open('http://shop.test/api');
    xhr.send();
    await ended;
    expect([sent(), xhr.status, xhr.responseText, xhr.getResponseHeader('X-B'), xhr.getAllResponseHeaders()]).toEqual([1, 503, 'changed', '2', 'content-type: text/plain\r\nx-b: 2\r\n']);
    expect(of('network.response')[0]).toMatchObject({ status: 503, body: { text: 'changed' } });
  });

  it('leaves a synchronous one to the browser, and says so', () => {
    const { of } = harness([rule('/api')]);
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'http://shop.test/api', false);
    xhr.send();
    expect((xhr as unknown as BrowserXHR).sent).toBe(1);
    expect(of('network.mock')).toEqual([expect.objectContaining({ action: 'skipped', why: expect.stringContaining('synchronous') })]);
  });

  it('puts the prototype back when it stops', () => {
    const { abort, open: opens, send } = BrowserXHR.prototype;
    const { stop } = harness([]);
    expect(XMLHttpRequest.prototype.abort).not.toBe(abort);
    stop();
    expect([BrowserXHR.prototype.abort, BrowserXHR.prototype.open, BrowserXHR.prototype.send]).toEqual([abort, opens, send]);
  });
});

describe('what answers, when it is loaded only once there are rules', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = BrowserXHR;
    (globalThis as Record<string, unknown>).ProgressEvent ??= class extends Event {};
  });

  it('holds the first requests until it is in', async () => {
    let load!: (loaded: typeof answers) => void;
    const answersOnce = vi.fn(() => new Promise<typeof answers>((resolve) => (load = resolve)));
    harness([rule('/api', { status: 500 })], { answers: answersOnce });
    const response = fetch('http://shop.test/api');
    const [xhr, aborted] = [new XMLHttpRequest(), new XMLHttpRequest()];
    for (const one of [xhr, aborted]) {
      one.open('GET', 'http://shop.test/api');
      one.send();
    }
    const log: string[] = [];
    for (const type of ['abort', 'loadend']) aborted.addEventListener(type, () => log.push(type));
    aborted.abort();
    const ended = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
    load(answers);
    await ended;
    expect([(await response).status, xhr.status, log]).toEqual([500, 500, ['abort', 'loadend']]);
    expect(answersOnce).toHaveBeenCalledTimes(1);
    expect(server).not.toHaveBeenCalled();
  });

  it('lets them through when it cannot be loaded, and says so', async () => {
    const { of } = harness([rule('/api', { status: 500 })], { answers: () => Promise.reject(new Error('blocked')) });
    expect((await fetch('http://shop.test/api')).status).toBe(200);
    const xhr = new XMLHttpRequest();
    const ended = new Promise((resolve) => xhr.addEventListener('loadend', resolve));
    xhr.open('GET', 'http://shop.test/api');
    xhr.send();
    await ended;
    expect(xhr.responseText).toBe('from the server');
    expect(of('network.mock').filter(({ action }) => action === 'skipped')).toHaveLength(2);
  });
});

describe('the rules a page keeps', () => {
  function storage(text: string | null = null) {
    const kept = { text };
    return { kept, store: { read: () => kept.text, write: (next: string | null) => void (kept.text = next) } };
  }
  const book = (...rules: MockRule[]) => JSON.stringify({ rules });

  it('apply to the first requests of the next load, and go when Capybara does not answer', async () => {
    vi.useFakeTimers();
    const { kept, store } = storage(book(rule('/api', { status: 500 })));
    const { warned, status } = harness(undefined, { store });
    expect((await fetch('http://shop.test/api')).status).toBe(500);
    expect(status()).toMatchObject({ unconfirmed: true });
    vi.advanceTimersByTime(5_000);
    expect((await fetch('http://shop.test/api')).status).toBe(200);
    expect([kept.text, warned]).toEqual([null, [expect.stringContaining('not running any more')]]);
  });

  it('go too when the connection is lost and does not come back', () => {
    vi.useFakeTimers();
    const { send, status } = harness([rule('/api')]);
    send(undefined);
    vi.advanceTimersByTime(3_000);
    send({ rules: [rule('/api')] });
    vi.advanceTimersByTime(10_000);
    expect(status().rules).toHaveLength(1);
    send(undefined);
    vi.advanceTimersByTime(5_000);
    expect(status().rules).toHaveLength(0);
  });

  it('are dropped in time in a page whose timers run late', async () => {
    vi.useFakeTimers();
    const { store } = storage(book(rule('/api', { status: 500 })));
    harness(undefined, { store });
    vi.setSystemTime(Date.now() + 5_001);
    expect((await fetch('http://shop.test/api')).status).toBe(200);
  });

  it('are told of once, and written down without the off, the long and the used up', async () => {
    const { kept, store } = storage();
    const once = rule('/once', { times: 1 });
    const { send, warned } = harness([rule('/a', { enabled: false }), rule('/b', { body: 'x'.repeat(16 * 1024 + 1) }), once], { store });
    expect(JSON.parse(kept.text!).rules.map((one: MockRule) => one.id)).toEqual([once.id]);
    await fetch('http://shop.test/once');
    expect(kept.text).toBeNull();
    send({ rules: [once] });
    expect(warned).toEqual([expect.stringContaining('2 mock rules change what this page gets')]);
  });

  it('never throw where storage does', async () => {
    const broken = { read: () => { throw new Error('blocked'); }, write: () => { throw new Error('full'); } };
    harness([rule('/api', { status: 500 })], { store: broken });
    expect((await fetch('http://shop.test/api')).status).toBe(500);
  });
});
