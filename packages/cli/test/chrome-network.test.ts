import { readFileSync } from 'node:fs';
import { applySessionEvents, emptySessionModel, type CapybaraEvent, type NetworkEntry } from '@capybara-devtools/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChromeConsole } from '../src/chrome-console.js';
import { ChromeNetwork } from '../src/chrome-network.js';

interface Recorded {
  at: number;
  on: string;
  method: string;
  params: any;
}

// What Chrome 158 sent for the pages of spike 15, fields Capybara does not read left out.
const { cases } = JSON.parse(readFileSync(new URL('./fixtures/chrome-network.json', import.meta.url), 'utf8')) as { cases: Record<string, Recorded[]> };
const recorded = (name: string): Recorded[] => structuredClone(cases[name]!);

type Reply = unknown | ((params: any, sessionId: string) => unknown);

function relay(replies: Record<string, Reply> = {}, ignore: (url: string) => boolean = () => false) {
  const events: CapybaraEvent[] = [];
  const calls: Array<{ method: string; params: any; sessionId: string }> = [];
  let seq = 0;
  const network = new ChromeNetwork({
    emit: (kind, payload, ts) => events.push({ seq: ++seq, ts: ts ?? Date.now(), kind, payload } as CapybaraEvent),
    call: async <T,>(method: string, params: object, sessionId: string) => {
      calls.push({ method, params, sessionId });
      const reply = replies[method];
      if (reply instanceof Error) throw reply;
      return (typeof reply === 'function' ? reply(params, sessionId) : (reply ?? {})) as T;
    },
    ignore,
    site: () => undefined,
    label: () => 'the test page',
  });
  const play = async (list: Recorded[]) => {
    for (const event of list) await network.onEvent(event.method, event.params, event.on);
  };
  const model = () => applySessionEvents(emptySessionModel(), events);
  const only = (): NetworkEntry => {
    const { network: entries } = model();
    expect(entries).toHaveLength(1);
    return entries[0]!;
  };
  const kinds = () => events.map((event) => event.kind);
  return { network, events, calls, play, model, only, kinds };
}

const body = (text: string) => ({ body: text, base64Encoded: false });

afterEach(() => {
  vi.useRealTimers();
});

describe('a request the browser reports', () => {
  it('tells what the page sent and got, the headers that went over the wire, and how long each step took', async () => {
    const { play, only, calls, events } = relay({ 'Network.getResponseBody': body('{"ok":true}') });
    await play(recorded('extra-info-plain'));
    const entry = only();
    expect(entry).toMatchObject({ resource: 'fetch', initiator: 'fetch', priority: 'High', state: 'done', status: 200 });
    expect(entry.responseBody).toMatchObject({ kind: 'text', text: '{"ok":true}' });
    // The page's own view stays, the wire's is beside it.
    expect(entry.requestHeaders).not.toHaveProperty('Host');
    expect(entry.wireRequestHeaders).toMatchObject({ Host: '127.0.0.1:47960', 'Sec-Fetch-Mode': 'cors' });
    expect(entry.wireStatus).toBe(200);
    expect(entry.timing).toMatchObject({ dns: 0, connect: 0.4, waiting: 0.7, protocol: 'http/1.1' });
    expect(calls.map((call) => call.method)).toEqual(['Network.getResponseBody']);
    // Four events: the wire view of the request waited for the answer's, as one.
    expect(events.map((event) => event.kind)).toEqual(['network.request', 'network.extra', 'network.response', 'network.timing']);
    expect(events.find((event) => event.kind === 'network.request')!.ts).toBeGreaterThan(1.7e12);
  });

  it('keeps each hop of a redirect, with the cookies sent and set on it, and the last answer on the request', async () => {
    const { play, only } = relay({ 'Network.getResponseBody': body('{}') });
    await play(recorded('extra-info-redirect'));
    const entry = only();
    expect(entry.url).toBe('http://127.0.0.1:47960/redirect?n=3&tag=redirect-1');
    expect(entry.redirects?.map((hop) => [hop.status, hop.url.replace('http://127.0.0.1:47960', ''), hop.location?.replace('http://127.0.0.1:47960', '')])).toEqual([
      [302, '/redirect?n=3&tag=redirect-1', '/redirect?n=2&tag=redirect-1'],
      [302, '/redirect?n=2&tag=redirect-1', '/redirect?n=1&tag=redirect-1'],
      [302, '/redirect?n=1&tag=redirect-1', '/json?redirected&tag=redirect-1'],
    ]);
    // Each hop sets a cookie the next one sends.
    expect(entry.redirects?.map((hop) => hop.cookies?.length)).toEqual([0, 1, 2]);
    expect(entry.redirects?.map((hop) => hop.setCookies?.map((cookie) => cookie.name))).toEqual([['hop3'], ['hop2'], ['hop1']]);
    expect(entry.cookies?.map((cookie) => cookie.name).sort()).toEqual(['hop1', 'hop2', 'hop3']);
    expect(entry).toMatchObject({ state: 'done', status: 200, wireStatus: 200 });
  });

  it('gives every hop its own wire headers whatever order the browser sends them in', async () => {
    const inOrder = relay({ 'Network.getResponseBody': body('{}') });
    await inOrder.play(recorded('extra-info-redirect'));
    const expected = inOrder.only();
    const extras = (list: Recorded[]) => list.filter((event) => event.method.endsWith('ExtraInfo'));
    const main = (list: Recorded[]) => list.filter((event) => !event.method.endsWith('ExtraInfo'));
    const all = recorded('extra-info-redirect');
    // Under load, ExtraInfo came before its requestWillBeSent, or after the request ended (spike 15).
    const orders = {
      'all after the end': [...main(all), ...extras(all)],
      'each before its hop': (() => {
        const out: Recorded[] = [];
        const waiting = extras(all);
        for (const event of main(all)) {
          if (event.method === 'Network.requestWillBeSent') out.push(...waiting.splice(0, 2));
          out.push(event);
        }
        return [...out, ...waiting];
      })(),
    };
    for (const [name, order] of Object.entries(orders)) {
      const shuffled = relay({ 'Network.getResponseBody': body('{}') });
      await shuffled.play(order);
      const entry = shuffled.only();
      expect(entry.redirects, name).toEqual(expected.redirects);
      expect(entry.wireRequestHeaders, name).toEqual(expected.wireRequestHeaders);
      expect(entry.cookies, name).toEqual(expected.cookies);
    }
  });

  it('expects nothing more of an answer from a cache, and says it came from one', async () => {
    for (const name of ['extra-info-memory-cache', 'extra-info-disk-cache']) {
      const { play, only, kinds } = relay({ 'Network.getResponseBody': body('{}') });
      await play(recorded(name));
      const entry = only();
      expect(entry.state, name).toBe('done');
      expect(entry.timing?.cached, name).toBe(true);
      expect(kinds(), name).not.toContain('network.extra');
    }
    // An image: its body is described, not read.
    const image = relay();
    await image.play(recorded('extra-info-memory-cache'));
    expect(image.calls).toEqual([]);
    expect(image.only().responseBody).toMatchObject({ kind: 'binary', contentType: 'image/png' });
  });

  it('tells a 304 the browser answered from its cache apart from the 200 the page sees', async () => {
    const { play, only } = relay({ 'Network.getResponseBody': body('cached text') });
    await play(recorded('extra-info-revalidated-304'));
    expect(only()).toMatchObject({ status: 200, wireStatus: 304 });
  });

  it('reads a worker’s request from the worker, with the wire headers that come on the page’s session after it ended', async () => {
    const { play, only, calls, kinds } = relay({ 'Network.getResponseBody': body('{}') });
    await play(recorded('extra-info-worker'));
    expect(calls).toEqual([{ method: 'Network.getResponseBody', params: { requestId: '5369.12' }, sessionId: 'worker' }]);
    expect(kinds()).toEqual(['network.request', 'network.response', 'network.timing', 'network.extra', 'network.extra']);
    expect(only().wireRequestHeaders).toMatchObject({ 'Sec-Fetch-Dest': 'empty' });
  });

  it('sends what the browser sent of a request that gets no answer for a while', async () => {
    vi.useFakeTimers();
    const { play, only } = relay();
    await play(recorded('extra-info-plain').slice(0, 2));
    expect(only().wireRequestHeaders).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(only().wireRequestHeaders).toMatchObject({ Host: '127.0.0.1:47960' });
  });

  it('ends the requests of a worker that went away', async () => {
    const { network, play, only } = relay();
    await play(recorded('extra-info-worker').slice(0, 1));
    network.sessionClosed('worker');
    expect(only()).toMatchObject({ state: 'failed', error: 'The frame or worker that made it went away before it ended' });
  });

  it('reads the files of a form the page sent, though the browser keeps them out of the event', async () => {
    const form =
      '------WebKitFormBoundaryC1ajwvji84TDJth4\r\nContent-Disposition: form-data; name="name"\r\n\r\nAnn\r\n------WebKitFormBoundaryC1ajwvji84TDJth4\r\nContent-Disposition: form-data; name="photo"; filename="hello.txt"\r\nContent-Type: text/plain\r\n\r\nhello file\r\n------WebKitFormBoundaryC1ajwvji84TDJth4--\r\n';
    const picked = form.replace('hello file', '');
    for (const [text, line, note] of [
      [form, 'photo=[file hello.txt, text/plain, 10 B]', {}],
      [picked, 'photo=[file hello.txt, text/plain]', { summary: 'The browser does not show the content of files picked from disk' }],
    ] as const) {
      const { play, only, calls } = relay({ 'Network.getRequestPostData': { postData: text }, 'Network.getResponseBody': body('{}') });
      await play(recorded('post-formdata-file'));
      expect(calls[0]).toEqual({ method: 'Network.getRequestPostData', params: { requestId: '1120.5' }, sessionId: 'page' });
      expect(only().requestBody).toEqual({ kind: 'form', text: `name=Ann\n${line}`, contentType: 'multipart/form-data', size: text.length, truncated: false, ...note });
    }
  });

  it('leaves the page’s own documents, scripts and style sheets unread until asked', async () => {
    const { network, play, only, calls } = relay({ 'Network.getResponseBody': body('export const a = 1;') });
    await play([
      { at: 0, on: 'page', method: 'Network.requestWillBeSent', params: { requestId: 's1', type: 'Script', timestamp: 10, wallTime: 1.8e9, request: { url: 'http://localhost:5173/src/a.ts', method: 'GET', headers: {} } } },
      { at: 1, on: 'page', method: 'Network.responseReceived', params: { requestId: 's1', timestamp: 10.01, type: 'Script', response: { status: 200, headers: { 'content-type': 'text/javascript' }, mimeType: 'text/javascript' } } },
      { at: 2, on: 'page', method: 'Network.dataReceived', params: { requestId: 's1', timestamp: 10.02, dataLength: 19 } },
      { at: 3, on: 'page', method: 'Network.loadingFinished', params: { requestId: 's1', timestamp: 10.02, encodedDataLength: 300 } },
    ]);
    expect(only().responseBody).toMatchObject({ kind: 'unknown', lazy: true, size: 19 });
    expect(calls).toEqual([]);
    expect(await network.body('s1')).toMatchObject({ kind: 'text', text: 'export const a = 1;' });
    expect(await network.body('unknown')).toBeUndefined();
  });

  it('takes a 204 that ends as a failure for what it is: an answer', async () => {
    const { play, only } = relay();
    await play([
      { at: 0, on: 'page', method: 'Network.requestWillBeSent', params: { requestId: 'p1', type: 'Image', timestamp: 10, request: { url: 'http://localhost:5173/pixel', method: 'GET', headers: {} } } },
      { at: 1, on: 'page', method: 'Network.responseReceived', params: { requestId: 'p1', timestamp: 10.01, type: 'Image', response: { status: 204, statusText: 'No Content', headers: {} } } },
      { at: 2, on: 'page', method: 'Network.loadingFailed', params: { requestId: 'p1', timestamp: 10.02, errorText: 'net::ERR_ABORTED', canceled: false } },
    ]);
    expect(only()).toMatchObject({ state: 'done', status: 204 });
  });

  it('leaves out the requests it is told to, and those that never reach the network', async () => {
    const { play, events } = relay({}, (url) => url.includes(':7357/'));
    await play([
      { at: 0, on: 'page', method: 'Network.requestWillBeSent', params: { requestId: 'c1', type: 'WebSocket', timestamp: 10, request: { url: 'http://127.0.0.1:7357/client', method: 'GET', headers: {} } } },
      { at: 0, on: 'page', method: 'Network.requestWillBeSent', params: { requestId: 'd1', type: 'Image', timestamp: 10, request: { url: 'data:image/png;base64,AAAA', method: 'GET', headers: {} } } },
      { at: 1, on: 'page', method: 'Network.requestWillBeSentExtraInfo', params: { requestId: 'c1', headers: { Host: 'x' }, associatedCookies: [] } },
      { at: 2, on: 'page', method: 'Network.loadingFinished', params: { requestId: 'c1', timestamp: 10.02 } },
    ]);
    expect(events).toEqual([]);
  });
});

describe('what CORS did', () => {
  it('says why it blocked a request, and what the server had answered', async () => {
    const { play, only } = relay();
    await play(recorded('cors-blocked'));
    const entry = only();
    expect(entry).toMatchObject({ state: 'failed', error: 'Blocked by CORS: the answer has no Access-Control-Allow-Origin', wireStatus: 200 });
    expect(entry.failure).toMatchObject({ corsError: 'MissingAllowOriginHeader', netError: 'net::ERR_FAILED', cause: 'cross-origin' });
    expect(entry.wireResponseHeaders).toMatchObject({ 'content-type': 'application/json' });
  });

  it('keeps the preflight on the request it was for, not as a request of its own', async () => {
    const { play, only } = relay({ 'Network.getResponseBody': body('{}') });
    const events = recorded('cors-preflight-ok');
    // The spike stopped recording before this request ended.
    events.push({ at: 5, on: 'page', method: 'Network.loadingFinished', params: { requestId: '835.5', timestamp: events.at(-1)!.params.timestamp + 0.001 } });
    await play(events);
    const entry = only();
    expect(entry.preflight).toMatchObject({ status: 204 });
    expect(entry.preflight?.requestHeaders).toMatchObject({ 'Access-Control-Request-Method': 'PUT' });
    expect(Object.keys(entry.preflight?.responseHeaders ?? {}).map((name) => name.toLowerCase())).toContain('access-control-allow-origin');
  });

  it('says the preflight is what failed', async () => {
    const { play, only } = relay();
    await play(recorded('cors-preflight-failed'));
    const entry = only();
    expect(entry.preflight).toMatchObject({ status: 200 });
    expect(entry.failure?.corsError).toBe('PreflightMissingAllowOriginHeader');
    expect(entry.error).toBe('Blocked by CORS: the preflight’s answer has no Access-Control-Allow-Origin');
  });
});

describe('cookies', () => {
  it('tells each Set-Cookie stored or refused, and why', async () => {
    const { play, only } = relay({ 'Network.getResponseBody': body('{}') });
    await play(recorded('cookies-set'));
    const set = only().setCookies ?? [];
    expect(set.map((cookie) => cookie.name)).toEqual(['plain', 'ho', 'lax', 'strict', 'nonesecure', 'badDomain']);
    expect(set.find((cookie) => cookie.name === 'badDomain')?.blocked).toEqual(['InvalidDomain']);
    expect(set.filter((cookie) => cookie.blocked)).toHaveLength(1);
  });

  it('tells each cookie sent to another site or held back, and why', async () => {
    const { play, only } = relay({ 'Network.getResponseBody': body('{}') });
    await play(recorded('cookies-cross-site'));
    const cookies = only().cookies ?? [];
    expect(Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.blocked ?? 'sent']))).toEqual({
      plain: ['SchemefulSameSiteUnspecifiedTreatedAsLax'],
      ho: ['SchemefulSameSiteUnspecifiedTreatedAsLax'],
      lax: ['SchemefulSameSiteLax'],
      strict: ['SchemefulSameSiteStrict'],
      nonesecure: 'sent',
    });
    expect(cookies.find((cookie) => cookie.name === 'ho')).toMatchObject({ httpOnly: true, value: 'secret-http-only' });
  });
});

describe('bodies that stream', () => {
  const first = (text: string) => ({ bufferedData: Buffer.from(text).toString('base64') });

  it('sends the events of an event stream read with fetch as they come, as the SDK does', async () => {
    const { play, model, calls, kinds } = relay({ 'Network.streamResourceContent': first('id: 1\nevent: tick\ndata: {"n":1}\n\n') });
    await play(recorded('stream-sse-fetch'));
    expect(calls.map((call) => call.method)).toEqual(['Network.streamResourceContent']);
    expect(kinds()[0]).toBe('network.request');
    expect(kinds().filter((kind) => kind === 'network.response')).toHaveLength(2);
    const [entry] = model().network;
    expect(entry).toMatchObject({ state: 'done', responseBody: { kind: 'stream', summary: 'Event stream' } });
    expect(entry!.stream?.events.map((event) => [event.event, event.data, event.id])).toEqual(
      Array.from({ length: 8 }, (_, index) => ['tick', `{"n":${index + 1}}`, String(index + 1)]),
    );
  });

  it('sends a slow text body in parts after half a second, and keeps all of it for the request', async () => {
    vi.useFakeTimers();
    const { network, model, kinds } = relay({ 'Network.streamResourceContent': first('chunk 1\n') });
    const events = recorded('stream-fetch-stream');
    const answered = events.findIndex((event) => event.method === 'Network.responseReceived');
    for (const event of events.slice(0, answered + 2)) await network.onEvent(event.method, event.params, event.on);
    await vi.advanceTimersByTimeAsync(500);
    for (const event of events.slice(answered + 2)) {
      await network.onEvent(event.method, event.params, event.on);
      await vi.advanceTimersByTimeAsync(150);
    }
    expect(kinds().filter((kind) => kind === 'network.chunk').length).toBeGreaterThan(2);
    const [entry] = model().network;
    expect(entry!.responseBody).toMatchObject({ kind: 'text', text: Array.from({ length: 10 }, (_, index) => `chunk ${index + 1}\n`).join('') });
    expect(entry!.stream?.events.map((event) => event.data).join('')).toBe(entry!.responseBody!.text);
  });

  it('ends a request whose body the page never reads, which Chrome never ends, with the body it had', async () => {
    vi.useFakeTimers();
    const { network, model, calls } = relay({ 'Network.streamResourceContent': first('{"ok":true,"q":"?tag=unread"}') });
    // The page reads the status and leaves the body: no loadingFinished comes (spike 15).
    const events = recorded('body-unread').filter((event) => event.method !== 'Network.loadingFinished');
    for (const event of events) await network.onEvent(event.method, event.params, event.on);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.map((call) => call.method)).toEqual(['Network.streamResourceContent']);
    expect(model().network[0]).toMatchObject({ state: 'pending', streaming: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(model().network[0]).toMatchObject({ state: 'done', status: 200, responseBody: { kind: 'text', text: '{"ok":true,"q":"?tag=unread"}' } });
  });

  it('keeps the data that came before the browser answered with what it had buffered in order', async () => {
    let answer: (value: unknown) => void = () => {};
    const { network, model } = relay({ 'Network.streamResourceContent': () => new Promise((resolve) => (answer = resolve)) });
    const events = recorded('stream-sse-fetch');
    const answered = events.findIndex((event) => event.method === 'Network.responseReceived');
    for (const event of events.slice(0, answered + 1)) await network.onEvent(event.method, event.params, event.on);
    // Two parts come before the answer.
    for (const event of events.slice(answered + 2, answered + 4)) await network.onEvent(event.method, event.params, event.on);
    answer(first('id: 1\nevent: tick\ndata: {"n":1}\n\n'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const event of events.slice(answered + 4)) await network.onEvent(event.method, event.params, event.on);
    expect(model().network[0]!.stream?.events.map((event) => event.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });

  it('tells an EventSource as the SDK does: one entry, its events, and its close', async () => {
    const { play, model, kinds } = relay();
    await play(recorded('sse-eventsource'));
    expect(kinds()).toEqual(['sse.connect', 'network.extra', 'sse.open', 'sse.events', 'sse.events', 'sse.close']);
    const [entry] = model().network;
    expect(entry).toMatchObject({ initiator: 'eventsource', state: 'done' });
    expect(entry!.stream?.events).toHaveLength(8);
    expect(entry!.wireRequestHeaders).toMatchObject({ Accept: 'text/event-stream' });
  });

  it('keeps one entry for an EventSource that connects again', async () => {
    const { play, model, kinds } = relay();
    const open = recorded('sse-eventsource').slice(0, 6);
    const again = structuredClone(open).map((event) => ({ ...event, params: { ...event.params, requestId: 'again' } }));
    await play([
      ...open,
      { at: 10, on: 'page', method: 'Network.loadingFinished', params: { requestId: '1057.57', timestamp: 1 } },
      ...again,
    ]);
    expect(kinds().filter((kind) => kind === 'sse.connect')).toHaveLength(1);
    const [entry] = model().network;
    expect(entry!.stream?.reconnects).toBe(1);
    expect(entry!.state).toBe('open');
  });
});

describe('WebSockets', () => {
  it('tells a socket the page opened, its messages and its close', async () => {
    const { play, model } = relay();
    const at = { timestamp: 20 };
    await play([
      { at: 0, on: 'page', method: 'Network.webSocketCreated', params: { requestId: 'w1', url: 'ws://localhost:5173/live' } },
      { at: 1, on: 'page', method: 'Network.webSocketWillSendHandshakeRequest', params: { requestId: 'w1', timestamp: 20, wallTime: 1.8e9, request: { headers: { Cookie: 'a=1' } } } },
      {
        at: 2,
        on: 'page',
        method: 'Network.webSocketHandshakeResponseReceived',
        params: { requestId: 'w1', timestamp: 20.01, response: { status: 101, headers: { 'Sec-WebSocket-Protocol': 'graphql-transport-ws' } } },
      },
      { at: 3, on: 'page', method: 'Network.webSocketFrameSent', params: { requestId: 'w1', ...at, response: { opcode: 1, payloadData: '{"type":"connection_init"}' } } },
      { at: 4, on: 'page', method: 'Network.webSocketFrameReceived', params: { requestId: 'w1', ...at, response: { opcode: 2, payloadData: Buffer.from([1, 2, 3]).toString('base64') } } },
      { at: 5, on: 'page', method: 'Network.webSocketClosed', params: { requestId: 'w1', timestamp: 21 } },
    ]);
    const [entry] = model().network;
    expect(entry).toMatchObject({ initiator: 'websocket', state: 'done', status: 101, wireRequestHeaders: { Cookie: 'a=1' } });
    expect(entry!.socket?.protocol).toBe('graphql-transport-ws');
    expect(entry!.socket?.messages.map((message) => [message.direction, message.data.kind, message.data.size])).toEqual([
      ['sent', 'text', 26],
      ['received', 'binary', 3],
    ]);
    expect(entry!.duration).toBe(1000);
  });
});

describe('what the browser logs of a page', () => {
  it('logs the browser’s own messages once, with the request each is about, and leaves the page’s own to the console relay', () => {
    const logs: CapybaraEvent[] = [];
    const known: Record<string, string> = { 'https://localhost:47962/cors/noacao': '1979.7', 'http://127.0.0.1:47960/img.png?mixed': '1979.3' };
    const relayed = new ChromeConsole({
      emit: (kind, payload, ts) => logs.push({ seq: logs.length + 1, ts: ts ?? 0, kind, payload } as CapybaraEvent),
      site: () => undefined,
      requestFor: (url) => known[url],
    });
    const events = recorded('console-browser-messages');
    events.unshift({ at: 0, on: 'page', method: 'Log.entryAdded', params: { entry: { source: 'other', level: 'info', text: '3 log entries are not shown.', timestamp: 0 } } });
    for (const event of events) relayed.onEvent(event.method, event.params);
    const lines = logs.map((event) => {
      const payload = event.payload as { level: string; args: string[]; request?: string; issue?: string };
      return [payload.level, payload.args[0]!.slice(0, 24), payload.args[1], payload.request, payload.issue];
    });
    expect(lines).toEqual([
      ['warn', 'Mixed Content: The page ', undefined, '1979.3', undefined],
      ['error', "Loading the image 'https", undefined, undefined, undefined],
      ['warn', 'Deprecated: a synchronou', undefined, undefined, 'DeprecationIssue'],
      // A failed load names its URL beside the message, as browsers show it.
      ['error', 'Failed to load resource:', 'https://127.0.0.1:47962/missing', '1979.6', undefined],
      ['error', "Access to fetch at 'http", undefined, '1979.7', undefined],
      ['error', 'Failed to load resource:', 'https://127.0.0.1:47962/favicon.ico', '1979.10', undefined],
    ]);
    expect(logs.every((event) => (event.payload as { source: string }).source === 'browser')).toBe(true);
    expect(logs[0]!.ts).toBe(1796898447997);
  });
});
