import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_GLOBAL, NETWORK_GLOBAL, networkPlugin, serialize, type NetworkPluginOptions, type PluginContext } from '../src/index.js';

type Recorded = { kind: string; payload: any };

function harness(options?: NetworkPluginOptions) {
  const events: Recorded[] = [];
  const ctx: PluginContext = {
    emit: (kind, payload) => events.push({ kind, payload }),
    serialize: (value) => serialize(value),
    console,
  };
  const teardown = networkPlugin(options).setup!(ctx) as () => void;
  const of = (kind: string) => events.filter((e) => e.kind === kind).map((e) => e.payload);
  return { events, of, teardown };
}

class FakeXHR extends EventTarget {
  readyState = 0;
  status = 0;
  statusText = '';
  responseType: XMLHttpRequestResponseType = '';
  responseText = '';
  response: unknown = null;
  private rawHeaders = '';
  open(_method: string, _url: string) {
    this.readyState = 1;
    this.status = 0;
    this.responseText = '';
    this.response = null;
  }
  setRequestHeader(_name: string, _value: string) {}
  send(_body?: unknown) {}
  getAllResponseHeaders() {
    return this.rawHeaders;
  }
  respond(status: number, body: string, rawHeaders: string) {
    this.readyState = 4;
    this.status = status;
    this.statusText = 'OK';
    this.responseText = body;
    this.response = body;
    this.rawHeaders = rawHeaders;
    this.dispatchEvent(new Event('load'));
    this.dispatchEvent(new Event('loadend'));
  }
  fail() {
    this.readyState = 4;
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(new Event('loadend'));
  }
}

/** A body the test writes into as it goes, and whose cancel it can await. */
function pushable() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let onCancel!: (reason: unknown) => void;
  const cancelled = new Promise<unknown>((resolve) => (onCancel = resolve));
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel: (reason) => onCancel(reason),
  });
  return {
    stream,
    cancelled,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    fail: (error: unknown) => controller.error(error),
  };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as Record<string, unknown>).XMLHttpRequest;
});

describe('networkPlugin: fetch', () => {
  it('records request and response while the app can still read the body', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } }),
    );
    const { of, teardown } = harness({ xhr: false });

    const response = await fetch('https://api.test/items', {
      method: 'post',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
      body: '{"name":"a"}',
    });
    expect(await response.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(1));

    const [request] = of('network.request');
    expect(request).toMatchObject({
      initiator: 'fetch',
      method: 'POST',
      url: 'https://api.test/items',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
      body: { kind: 'text', text: '{"name":"a"}', contentType: 'application/json' },
    });
    expect(of('network.response')[0]).toMatchObject({
      id: request.id,
      status: 201,
      headers: { 'content-type': 'application/json' },
      body: { kind: 'text', text: '{"ok":true}', truncated: false },
    });
    teardown();
  });

  it('reads an NDJSON body as the app reads it, sending each new part, then ends with all of it', async () => {
    vi.useFakeTimers();
    try {
      const { stream, push, close } = pushable();
      globalThis.fetch = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } }));
      const { of, teardown } = harness();
      const response = await fetch('https://api.test/chat', { method: 'POST' });
      expect(of('network.response')).toMatchObject([{ status: 200, streaming: true }]);
      expect(of('network.response')[0].body).toBeUndefined();
      push('{"t":"Hel"}\n');
      await vi.advanceTimersByTimeAsync(600);
      // The app has read nothing, so neither has the SDK: the server's stream waits for the app.
      expect(of('network.chunk')).toEqual([]);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"t":"Hel"}\n');
      expect(of('network.chunk')).toEqual([{ id: of('network.request')[0].id, text: '{"t":"Hel"}\n', size: 12 }]);
      push('{"t":"lo"}\n');
      await reader.read();
      close();
      expect((await reader.read()).done).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      expect(of('network.chunk').map((chunk) => chunk.text)).toEqual(['{"t":"Hel"}\n', '{"t":"lo"}\n']);
      const [, last] = of('network.response');
      expect(last).toMatchObject({ status: 200, body: { kind: 'text', text: '{"t":"Hel"}\n{"t":"lo"}\n', size: 23 } });
      expect('streaming' in last).toBe(false);
      teardown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a slow text body in parts once it takes a while, then all of it', async () => {
    vi.useFakeTimers();
    try {
      const { stream, push, close } = pushable();
      globalThis.fetch = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/plain' } }));
      const { of, teardown } = harness();
      const response = await fetch('https://api.test/poll');
      push('thinking');
      await vi.advanceTimersByTimeAsync(600);
      expect(of('network.response')).toMatchObject([{ status: 200, streaming: true }]);
      expect(of('network.chunk')).toMatchObject([{ text: 'thinking', size: 8 }]);
      push(' done');
      close();
      expect(await response.text()).toBe('thinking done');
      await vi.advanceTimersByTimeAsync(150);
      expect(of('network.chunk').map((chunk) => chunk.text)).toEqual(['thinking', ' done']);
      expect(of('network.response').at(-1)).toMatchObject({ body: { kind: 'text', text: 'thinking done' } });
      expect('streaming' in of('network.response').at(-1)).toBe(false);
      teardown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the app an event stream that looks like the real one, and tells the server when the app stops reading', async () => {
    const { stream, push, cancelled } = pushable();
    const real = new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    Object.defineProperty(real, 'url', { value: 'https://api.test/v1/messages' });
    globalThis.fetch = vi.fn(async () => real);
    const { of, teardown } = harness();
    const response = await fetch('https://api.test/v1/messages', { method: 'POST' });
    expect(response).not.toBe(real);
    expect(response).toBeInstanceOf(Response);
    expect([response.url, response.type, response.redirected, response.status, response.ok]).toEqual([real.url, real.type, real.redirected, 200, true]);
    expect(response.headers).toBe(real.headers);
    push('event: content_block_delta\ndata: {"delta":{"text":"Hi"}}\n\n');
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel('stop');
    // The cancel goes to the real body, which ends the request on the server.
    expect(await cancelled).toBe('stop');
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(2));
    expect(of('network.chunk')).toMatchObject([{ text: 'event: content_block_delta\ndata: {"delta":{"text":"Hi"}}\n\n' }]);
    expect(of('network.response')[1]).toMatchObject({
      body: { kind: 'stream', summary: 'Event stream', size: 58 },
      cut: { reason: 'cancelled', message: 'stop', after: expect.any(Number) },
    });
    teardown();
  });

  it('gives clones of a streamed response the real one\'s address, and both read the whole stream', async () => {
    const { stream, push, close } = pushable();
    const real = new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
    Object.defineProperty(real, 'url', { value: 'https://api.test/feed' });
    globalThis.fetch = vi.fn(async () => real);
    const { teardown } = harness();
    const response = await fetch('https://api.test/feed');
    const copy = response.clone();
    expect([copy.url, copy.type, copy.headers]).toEqual([real.url, real.type, real.headers]);
    push('{"a":1}\n');
    close();
    expect(await Promise.all([response.text(), copy.text()])).toEqual(['{"a":1}\n', '{"a":1}\n']);
    teardown();
  });

  it('keeps what came of a stream the app aborts, and throws the abort reason as the real body does', async () => {
    const abort = new AbortController();
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const { stream, push, fail } = pushable();
      push('data: one\n\n');
      init!.signal!.addEventListener('abort', () => fail(init!.signal!.reason));
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
    const { of, teardown } = harness();
    const response = await fetch('https://api.test/stream', { signal: abort.signal });
    const text = response.text();
    await vi.waitFor(() => expect(of('network.chunk')).toHaveLength(1));
    abort.abort(new Error('user pressed stop'));
    await expect(text).rejects.toThrow('user pressed stop');
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(2));
    expect(of('network.response')[1].cut).toMatchObject({ reason: 'aborted', message: 'user pressed stop' });
    teardown();
  });

  it('throws what the real body threw after an abort, as Safari throws its own AbortError whatever the reason', async () => {
    const abort = new AbortController();
    const safari = new DOMException('Fetch is aborted', 'AbortError');
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const { stream, push, fail } = pushable();
      push('data: one\n\n');
      init!.signal!.addEventListener('abort', () => fail(safari));
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
    const { of, teardown } = harness();
    const response = await fetch('https://api.test/stream', { signal: abort.signal });
    const copy = response.clone();
    const texts = [response.text(), copy.text()];
    await vi.waitFor(() => expect(of('network.chunk')).toHaveLength(1));
    abort.abort(new Error('mine'));
    for (const text of texts) await expect(text).rejects.toBe(safari);
    teardown();
  });

  it('throws the error of a failed fetch from a promise of its own, so one the app does not catch is still unhandled', async () => {
    const error = new TypeError('Failed to fetch');
    const original = Promise.reject(error);
    original.catch(() => {});
    globalThis.fetch = vi.fn(() => original);
    const { teardown } = harness();
    const promise = fetch('https://api.test/down');
    expect(promise).not.toBe(original);
    await expect(promise).rejects.toBe(error);
    teardown();
  });

  it('sends a keepalive request at once, marked, as the page may be going', async () => {
    globalThis.fetch = vi.fn(async () => new Response('ok'));
    const flush = vi.fn();
    const events: Recorded[] = [];
    const teardown = networkPlugin({ timing: false }).setup!({ emit: (kind, payload) => events.push({ kind, payload }), serialize, console, flush }) as () => void;
    await fetch('https://api.test/collect', { method: 'POST', keepalive: true, body: 'bye' });
    expect(events[0]).toMatchObject({ kind: 'network.request', payload: { keepalive: true } });
    expect(flush).toHaveBeenCalledTimes(1);
    await fetch('https://api.test/plain');
    expect(flush).toHaveBeenCalledTimes(1);
    teardown();
  });

  it('truncates large bodies and redacts headers', async () => {
    globalThis.fetch = vi.fn(async () => new Response('x'.repeat(50), { headers: { 'content-type': 'text/plain' } }));
    const { of, teardown } = harness({ xhr: false, maxBodySize: 10, redactHeaders: ['authorization'] });
    await fetch('https://api.test/big', { headers: { Authorization: 'secret' } });
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(1));
    expect(of('network.request')[0].headers).toEqual({ Authorization: '[redacted]' });
    expect(of('network.response')[0].body).toMatchObject({ text: 'x'.repeat(10), truncated: true });
    teardown();
  });

  it('records failures and lets the rejection reach the caller', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const { of, teardown } = harness({ xhr: false });
    await expect(fetch('https://down.test/')).rejects.toThrow('Failed to fetch');
    await vi.waitFor(() => expect(of('network.error')).toHaveLength(1));
    expect(of('network.error')[0]).toMatchObject({ message: 'Failed to fetch', aborted: false });
    teardown();
  });

  it('skips ignored URLs and restores fetch on teardown', async () => {
    const stub = vi.fn(async () => new Response('ok'));
    globalThis.fetch = stub;
    const { events, teardown } = harness({ xhr: false, ignoreUrls: ['/health', /\/metrics$/] });
    await fetch('https://api.test/health');
    await fetch('https://api.test/metrics');
    expect(events).toEqual([]);
    teardown();
    expect(globalThis.fetch).toBe(stub);
  });
});

describe('networkPlugin: XMLHttpRequest', () => {
  it('records request headers, body and the response', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new FakeXHR();
    xhr.open('get', 'https://api.test/users/2');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.send(null);
    xhr.respond(200, '{"id":2}', 'Content-Type: application/json\r\nX-Request-Id: abc\r\n');

    expect(of('network.request')[0]).toMatchObject({
      initiator: 'xhr',
      method: 'GET',
      url: 'https://api.test/users/2',
      headers: { Accept: 'application/json' },
    });
    expect(of('network.response')[0]).toMatchObject({
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': 'abc' },
      body: { kind: 'text', text: '{"id":2}' },
    });
    teardown();
  });

  it('tells when the headers came, as the loadend is after the handlers that used the answer', () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    try {
      (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
      const { of, teardown } = harness({ fetch: false });
      const xhr = new FakeXHR();
      xhr.open('GET', 'https://api.test/slow');
      xhr.addEventListener('load', () => vi.advanceTimersByTime(300));
      xhr.send();
      vi.advanceTimersByTime(40);
      xhr.readyState = 2;
      xhr.dispatchEvent(new Event('readystatechange'));
      vi.advanceTimersByTime(10);
      xhr.respond(200, 'ok', '');
      expect(of('network.response')[0]).toMatchObject({ duration: 350, headersAt: 40 });
      teardown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records network errors', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new FakeXHR();
    xhr.open('POST', 'https://down.test/');
    xhr.send('payload');
    xhr.fail();
    expect(of('network.request')[0].body).toMatchObject({ kind: 'text', text: 'payload' });
    expect(of('network.error')[0]).toMatchObject({ message: 'Network request failed' });
    teardown();
  });

  it('records fetch built on XHR (whatwg-fetch, bare React Native) once, as fetch', async () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    // whatwg-fetch marks itself, and opens and sends its XHR inside the call.
    const polyfill = Object.assign(
      (url: string) =>
        new Promise((resolve) => {
          const xhr = new FakeXHR();
          xhr.open('GET', url);
          xhr.send(null);
          resolve(undefined);
        }),
      { polyfill: true },
    );
    globalThis.fetch = polyfill as unknown as typeof fetch;
    const { of, teardown } = harness();
    await fetch('https://api.test/fetched');
    const xhr = new FakeXHR();
    xhr.open('GET', 'https://api.test/plain');
    xhr.send(null);

    expect(of('network.request').map((request) => [request.initiator, request.url])).toEqual([
      ['fetch', 'https://api.test/fetched'],
      ['xhr', 'https://api.test/plain'],
    ]);
    expect((globalThis.fetch as unknown as { polyfill?: boolean }).polyfill).toBe(true);
    teardown();
    expect(globalThis.fetch).toBe(polyfill);
  });

  it('records each request of a reused XHR once', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new FakeXHR();
    xhr.open('GET', 'https://api.test/poll?n=1');
    xhr.send(null);
    xhr.respond(200, 'first', 'Content-Type: text/plain\r\n');
    xhr.open('GET', 'https://api.test/poll?n=2');
    xhr.send(null);
    xhr.respond(201, 'second', 'Content-Type: text/plain\r\n');

    const [first, second] = of('network.request');
    expect(of('network.response').map((response) => [response.id, response.status, response.body.text])).toEqual([
      [first.id, 200, 'first'],
      [second.id, 201, 'second'],
    ]);
    expect(of('network.error')).toEqual([]);
    teardown();
  });

  it('records a request cut off by opening its XHR again as aborted', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new FakeXHR();
    xhr.open('GET', 'https://api.test/slow');
    xhr.send(null);
    // Browsers fire no event for the request that open() ends.
    xhr.open('GET', 'https://api.test/next');
    xhr.send(null);
    xhr.respond(200, 'next', 'Content-Type: text/plain\r\n');

    const [slow, next] = of('network.request');
    expect(of('network.error')).toEqual([expect.objectContaining({ id: slow.id, aborted: true, message: 'Request aborted' })]);
    expect(of('network.response').map((response) => [response.id, response.body.text])).toEqual([[next.id, 'next']]);
    teardown();
  });

  it('records a request whose XHR is opened again from onload, before its loadend', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new FakeXHR();
    xhr.addEventListener(
      'load',
      () => {
        xhr.open('GET', 'https://api.test/poll?n=2');
        xhr.send(null);
      },
      { once: true },
    );
    xhr.open('GET', 'https://api.test/poll?n=1');
    xhr.send(null);
    // The loadend that follows this load belongs to the first request, though the second is on its way by then.
    xhr.respond(200, 'first', 'Content-Type: text/plain\r\n');
    expect(of('network.response')).toHaveLength(1);
    xhr.respond(200, 'second', 'Content-Type: text/plain\r\n');

    const [first, second] = of('network.request');
    expect(of('network.response').map((response) => [response.id, response.body.text])).toEqual([
      [first.id, 'first'],
      [second.id, 'second'],
    ]);
    expect(of('network.error')).toEqual([]);
    teardown();
  });

  it('leaves wrappers installed after its own on teardown, and records nothing through them', async () => {
    const fakeOpen = FakeXHR.prototype.open;
    const fakeSend = FakeXHR.prototype.send;
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const fetched: string[] = [];
    globalThis.fetch = (async (url: string) => {
      fetched.push(url);
      return new Response('ok');
    }) as unknown as typeof fetch;
    const { of, teardown } = harness();
    // Another library wraps open and fetch after Capybara, as Sentry does.
    const ourOpen = FakeXHR.prototype.open;
    const ourFetch = globalThis.fetch;
    const theirOpen = function (this: FakeXHR, method: string, url: string) {
      return ourOpen.call(this, method, url);
    };
    const theirFetch = ((input: string) => ourFetch(input)) as typeof fetch;
    FakeXHR.prototype.open = theirOpen;
    globalThis.fetch = theirFetch;
    try {
      teardown();
      expect(FakeXHR.prototype.open).toBe(theirOpen);
      expect(globalThis.fetch).toBe(theirFetch);
      expect(FakeXHR.prototype.send).toBe(fakeSend);

      const xhr = new FakeXHR();
      xhr.open('GET', 'https://api.test/after');
      xhr.send(null);
      xhr.respond(200, 'ok', 'Content-Type: text/plain\r\n');
      await fetch('https://api.test/after-fetch');
      expect(fetched).toEqual(['https://api.test/after-fetch']);
      expect(of('network.request')).toEqual([]);
    } finally {
      FakeXHR.prototype.open = fakeOpen;
    }
  });

  it('restores the prototype on teardown', () => {
    const { open, send, setRequestHeader } = FakeXHR.prototype;
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { teardown } = harness({ fetch: false });
    expect(FakeXHR.prototype.open).not.toBe(open);
    teardown();
    expect(FakeXHR.prototype.open).toBe(open);
    expect(FakeXHR.prototype.send).toBe(send);
    expect(FakeXHR.prototype.setRequestHeader).toBe(setRequestHeader);
  });
});

describe('networkPlugin: while Capybara’s Chrome bridge records the page', () => {
  const scope = globalThis as Record<string, unknown>;
  const lease = (ms: number) => {
    scope[BRIDGE_GLOBAL] = { network: true, until: Date.now() + ms };
  };
  afterEach(() => {
    delete scope[BRIDGE_GLOBAL];
  });

  it('tells the bridge its settings, and leaves fetch requests that reach the network to it while the lease holds', async () => {
    const stub = vi.fn(async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
    globalThis.fetch = stub;
    const { events, of, teardown } = harness({ xhr: false, ignoreUrls: ['/health', /\/metrics$/i], redactHeaders: ['X-Token'], maxBodySize: 64 });
    expect(scope[NETWORK_GLOBAL]).toEqual({ version: 1, ignoreUrls: ['/health', { source: '\\/metrics$', flags: 'i' }], redactHeaders: ['X-Token'], maxBodySize: 64 });
    lease(15_000);
    const response = await fetch('https://api.test/items', { method: 'POST', body: '{}' });
    expect(await response.json()).toEqual({ ok: true });
    expect(stub).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    // The lease ran out: the bridge is gone, and the SDK records again.
    lease(-1);
    await (await fetch('https://api.test/items')).text();
    await vi.waitFor(() => expect(of('network.response')).toHaveLength(1));
    teardown();
    expect(scope[NETWORK_GLOBAL]).toBeUndefined();
  });

  it('still records what never reaches the network, which the browser never logs', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const { of, teardown } = harness({ xhr: false });
    lease(15_000);
    const aborted = new AbortController();
    aborted.abort();
    await fetch('chrome://settings').catch(() => {});
    await fetch('https://api.test/a', { signal: aborted.signal }).catch(() => {});
    await fetch('https://api.test/b', { method: 'GET', body: 'x' } as RequestInit).catch(() => {});
    await fetch('https://api.test/c').catch(() => {});
    await vi.waitFor(() => expect(of('network.error')).toHaveLength(3));
    expect(of('network.request').map((request) => request.url)).toEqual(['chrome://settings', 'https://api.test/a', 'https://api.test/b']);
    teardown();
  });

  it('leaves XHR requests to the bridge too', () => {
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    const { events, teardown } = harness({ fetch: false });
    lease(15_000);
    const xhr = new FakeXHR();
    xhr.open('GET', 'https://api.test/users/2');
    xhr.send(null);
    xhr.respond(200, '{"id":2}', 'Content-Type: application/json\r\n');
    expect(events).toEqual([]);
    teardown();
  });
});

describe('networkPlugin: why a request failed', () => {
  function page(href: string, onLine = true, userAgent = 'Mozilla/5.0 Firefox/140.0') {
    const document = new EventTarget();
    const url = new URL(href);
    vi.stubGlobal('location', { href, origin: url.origin, protocol: url.protocol });
    vi.stubGlobal('navigator', { onLine, userAgent });
    vi.stubGlobal('document', document);
    return document;
  }
  const failingFetch = () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
  };
  afterEach(() => vi.unstubAllGlobals());

  it('marks cross-origin failures, with whether cookies were sent, for the server to diagnose', async () => {
    page('http://localhost:6868/');
    failingFetch();
    const { of, teardown } = harness({ xhr: false });
    await expect(fetch('https://api.example.test/auth/me', { credentials: 'include' })).rejects.toThrow();
    await fetch('/same-origin').catch(() => {});
    await vi.waitFor(() => expect(of('network.error')).toHaveLength(2));
    expect(of('network.error')[0]).toMatchObject({ message: 'Failed to fetch', cause: 'cross-origin', credentials: true });
    expect(of('network.error')[1].cause).toBeUndefined();
    teardown();
  });

  it('tells offline, mixed content and CSP blocks apart', async () => {
    const document = page('https://app.example.test/');
    failingFetch();
    const { of, teardown } = harness({ xhr: false });
    await fetch('http://api.example.test/data').catch(() => {});
    await fetch('http://localhost:8787/data').catch(() => {});
    await fetch('https://tracker.example.test/beacon').catch(() => {});
    // Browsers may report the violation after the request has already failed.
    document.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), {
      blockedURI: 'https://tracker.example.test/beacon', effectiveDirective: 'connect-src',
    }));
    await vi.waitFor(() => expect(of('network.error')).toHaveLength(3));
    const [mixed, local, csp] = of('network.error');
    expect(mixed).toMatchObject({ cause: 'mixed-content', message: 'Blocked as mixed content: an https page cannot call http://api.example.test' });
    expect(local.cause).toBe('cross-origin');
    expect(csp).toMatchObject({ cause: 'csp', message: "Blocked by the page's Content-Security-Policy (connect-src)" });
    teardown();

    // Chrome allows these and leaves them to its Local Network Access checks.
    for (const userAgent of ['Mozilla/5.0 Firefox/140.0', 'Mozilla/5.0 AppleWebKit/537.36 Chrome/155.0.0.0 Safari/537.36']) {
      page('https://app.example.test/', true, userAgent);
      const lan = harness({ xhr: false });
      await fetch('http://192.168.1.20:3000/data').catch(() => {});
      await fetch('http://printer.local/status').catch(() => {});
      await fetch('http://192.168.1.20.nip.io/data').catch(() => {});
      await vi.waitFor(() => expect(lan.of('network.error')).toHaveLength(3));
      expect(lan.of('network.error').map((error) => error.cause)).toEqual(
        userAgent.includes('Chrome') ? ['cross-origin', 'cross-origin', 'mixed-content'] : ['mixed-content', 'mixed-content', 'mixed-content'],
      );
      lan.teardown();
    }

    page('https://app.example.test/', false);
    const offline = harness({ xhr: false });
    await fetch('https://api.example.test/data').catch(() => {});
    await vi.waitFor(() => expect(offline.of('network.error')[0]).toMatchObject({ cause: 'offline', message: 'The browser is offline' }));
    offline.teardown();
  });

  it("keeps React Native's native reason for a failed XHR", () => {
    // React Native hands the native error text only to this internal method.
    class NativeXHR extends FakeXHR {
      __didCompleteResponse(_requestId: number, _error: string) {
        this.readyState = 4;
        this.dispatchEvent(new Event('error'));
        this.dispatchEvent(new Event('loadend'));
      }
    }
    (globalThis as Record<string, unknown>).XMLHttpRequest = NativeXHR;
    const original = NativeXHR.prototype.__didCompleteResponse;
    const { of, teardown } = harness({ fetch: false });
    const xhr = new NativeXHR();
    xhr.open('GET', 'https://dev-api.example.test/me');
    xhr.send();
    xhr.__didCompleteResponse(1, 'Unable to resolve host "dev-api.example.test": No address associated with hostname');
    expect(of('network.error')[0].message).toBe('Unable to resolve host "dev-api.example.test": No address associated with hostname');
    teardown();
    expect(NativeXHR.prototype.__didCompleteResponse).toBe(original);
  });
});

describe('networkPlugin: timing', () => {
  /** A browser's observer of resource entries; `deliver` hands it entries as the browser would once a body is in. */
  class ResourceObserver {
    static supportedEntryTypes = ['resource'];
    static current: ResourceObserver | undefined;
    constructor(private readonly callback: (list: { getEntries(): unknown[] }) => void) {
      ResourceObserver.current = this;
    }
    observe() {}
    disconnect() {
      ResourceObserver.current = undefined;
    }
    static deliver(...entries: unknown[]) {
      ResourceObserver.current?.callback({ getEntries: () => entries });
    }
  }
  const entry = (name: string, startTime: number, steps = true) => ({
    name,
    initiatorType: 'fetch',
    startTime,
    duration: 80,
    domainLookupStart: steps ? startTime + 1 : 0,
    domainLookupEnd: steps ? startTime + 3 : 0,
    connectStart: steps ? startTime + 3 : 0,
    connectEnd: steps ? startTime + 10 : 0,
    secureConnectionStart: steps ? startTime + 5 : 0,
    requestStart: steps ? startTime + 12 : 0,
    responseStart: steps ? startTime + 60 : 0,
    responseEnd: steps ? startTime + 80 : 0,
    transferSize: 500,
    decodedBodySize: 400,
    nextHopProtocol: 'h2',
  });

  afterEach(() => {
    ResourceObserver.current = undefined;
    vi.unstubAllGlobals();
  });

  it('reports the steps of a request from the browser\'s entry for it, and says when they are hidden', async () => {
    vi.stubGlobal('PerformanceObserver', ResourceObserver);
    globalThis.fetch = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const { of, teardown } = harness({ xhr: false });
    const start = performance.now();
    await fetch('https://api.test/items');
    await fetch('https://cdn.test/other');
    const [first, second] = of('network.request');

    ResourceObserver.deliver(entry('https://api.test/elsewhere', start + 2), entry('https://api.test/items', start + 2), entry('https://cdn.test/other', start + 3, false));
    expect(of('network.timing')).toEqual([
      // 1 ms before DNS and 2 ms between connecting and sending: waiting in the browser.
      { id: first.id, queued: 3, dns: 2, connect: 7, tls: 5, waiting: 48, download: 20, total: 80, protocol: 'h2' },
      { id: second.id, hidden: true, total: 80, protocol: 'h2' },
    ]);
    teardown();
    expect(ResourceObserver.current).toBeUndefined();
  });

  it('says how long the page waited for its service worker, apart from the queue', async () => {
    vi.stubGlobal('PerformanceObserver', ResourceObserver);
    globalThis.fetch = vi.fn(async () => new Response('{}'));
    const { of, teardown } = harness({ xhr: false });
    const start = performance.now();
    await fetch('https://api.test/made');
    await fetch('https://api.test/safari');
    const plain = (name: string, at: number) => ({ ...entry(name, at), domainLookupStart: at, domainLookupEnd: at, connectStart: at, connectEnd: at, secureConnectionStart: 0 });
    ResourceObserver.deliver(
      { ...plain('https://api.test/made', start + 2), workerStart: start + 3, fetchStart: start + 9, requestStart: start + 10, transferSize: 0 },
      // Safari's entry begins once its service worker is done with it.
      { ...plain('https://api.test/safari', start + 200), workerStart: start + 40, fetchStart: start + 200, requestStart: start + 201, responseStart: start + 260, responseEnd: start + 280 },
    );
    expect(of('network.timing')).toEqual([
      { id: expect.any(String), queued: 2, dns: 0, connect: 0, waiting: 52, download: 20, total: 80, protocol: 'h2', cached: true, worker: 6 },
      { id: expect.any(String), queued: 1, dns: 0, connect: 0, waiting: 59, download: 20, total: 80, protocol: 'h2', worker: 0 },
    ]);
    teardown();
  });

  it('takes what React Native says: no kind of request, no length, no DNS', async () => {
    vi.stubGlobal('PerformanceObserver', ResourceObserver);
    globalThis.fetch = vi.fn(async () => new Response('{}'));
    const { of, teardown } = harness({ xhr: false });
    const start = performance.now();
    await fetch('https://api.test/todos/1');
    const at = start + 2;
    ResourceObserver.deliver({ name: 'https://api.test/todos/1', startTime: at, duration: 0, fetchStart: at, requestStart: at, connectStart: at, connectEnd: at + 101, responseStart: at + 102, responseEnd: at + 115, responseStatus: 200, encodedBodySize: -1, decodedBodySize: -1 });
    expect(of('network.timing')).toEqual([{ id: expect.any(String), queued: 0, waiting: 102, download: 13, total: 115 }]);
    teardown();
  });

  it('can be turned off, and does nothing where the runtime has no resource entries', async () => {
    vi.stubGlobal('PerformanceObserver', ResourceObserver);
    globalThis.fetch = vi.fn(async () => new Response('{}'));
    harness({ xhr: false, timing: false }).teardown();
    expect(ResourceObserver.current).toBeUndefined();
    vi.stubGlobal('PerformanceObserver', undefined);
    const { teardown } = harness({ xhr: false });
    await fetch('https://api.test/items');
    teardown();
  });
});
