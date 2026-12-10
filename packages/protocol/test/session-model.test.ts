import { describe, expect, it } from 'vitest';
import { applySessionEvents, callSiteOf, emptySessionModel, type CapybaraEvent, type EventPayloads, type SiteFrame } from '../src/index.js';

let seq = 0;
const event = <K extends keyof EventPayloads>(kind: K, payload: EventPayloads[K]) =>
  ({ seq: ++seq, ts: 1_000 + seq, kind, payload }) as CapybaraEvent;
const apply = (events: CapybaraEvent[], limits = {}) => applySessionEvents(emptySessionModel(), events, limits);

describe('applySessionEvents', () => {
  it('pairs requests with their responses and errors, and ignores a response whose request is gone', () => {
    const { network } = apply([
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'https://api.test/me', headers: {} }),
      event('network.request', { id: 'r2', initiator: 'xhr', method: 'POST', url: 'https://api.test/cart', headers: {} }),
      event('network.response', { id: 'r1', status: 200, headers: { 'content-type': 'application/json' }, duration: 12 }),
      event('network.error', { id: 'r2', message: 'Failed to fetch', duration: 5, cause: 'cross-origin', credentials: true }),
      event('network.response', { id: 'gone', status: 200, headers: {}, duration: 1 }),
    ]);
    expect(network.map((entry) => [entry.id, entry.state, entry.status, entry.error])).toEqual([
      ['r1', 'done', 200, undefined],
      ['r2', 'failed', undefined, 'Failed to fetch'],
    ]);
    expect(network[1]!.failure).toEqual({ cause: 'cross-origin', credentials: true, aborted: undefined, timeout: undefined });
  });

  it('keeps a streamed response pending with what has arrived, until the last response finishes it', () => {
    const request = event('network.request', { id: 'r1', initiator: 'fetch', method: 'POST', url: 'https://api.test/chat', headers: {} });
    const first = event('network.response', {
      id: 'r1',
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
      body: { kind: 'text', text: '{"t":"Hel"}', size: 11 },
      duration: 40,
      streaming: true,
    });
    const streaming = apply([request, first]).network[0]!;
    expect(streaming).toMatchObject({ state: 'pending', streaming: true, status: 200, responseBody: { text: '{"t":"Hel"}' } });
    const last = event('network.response', { id: 'r1', status: 200, headers: {}, body: { kind: 'text', text: '{"t":"Hel"}\n{"t":"lo"}', size: 23 }, duration: 40 });
    const done = apply([request, first, last]).network[0]!;
    expect(done.state).toBe('done');
    expect('streaming' in done).toBe(false);
    expect(done.responseBody?.text).toBe('{"t":"Hel"}\n{"t":"lo"}');
  });

  it('follows a WebSocket from connect to close, telling a clean close from a dropped one', () => {
    const { network } = apply([
      event('ws.connect', { id: 'w1', url: 'wss://api.test/live' }),
      event('ws.open', { id: 'w1', protocol: 'json', duration: 9 }),
      event('ws.message', { id: 'w1', direction: 'sent', data: { kind: 'text', text: 'hi', size: 2 } }),
      event('ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: 'hello', size: 5 } }),
      event('ws.close', { id: 'w1', code: 1000, wasClean: true, duration: 50 }),
      event('ws.connect', { id: 'w2', url: 'wss://api.test/live' }),
      event('ws.open', { id: 'w2', duration: 9 }),
      event('ws.close', { id: 'w2', code: 1006, duration: 80 }),
      event('ws.connect', { id: 'w3', url: 'wss://api.test/live' }),
      event('ws.error', { id: 'w3', message: 'Connection refused' }),
      event('ws.close', { id: 'w3', code: 1006, duration: 3 }),
    ]);
    const [clean, dropped, refused] = network;
    expect(clean).toMatchObject({ state: 'done', status: 101, duration: 50, socket: { protocol: 'json', sent: 1, received: 1, bytes: 7, closeCode: 1000 } });
    expect(dropped).toMatchObject({ state: 'failed', error: 'Closed with code 1006' });
    expect(refused).toMatchObject({ state: 'failed', error: 'Connection refused' });
  });

  it('keeps the newest within the limits, counting the socket messages it drops', () => {
    const connect = event('ws.connect', { id: 'w1', url: 'wss://api.test/live' });
    const messages = Array.from({ length: 5 }, () =>
      event('ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: 'x', size: 1 } }),
    );
    const logs = Array.from({ length: 4 }, (_, i) => event('log', { level: 'log', source: 'console', args: [`#${i}`] }));
    const model = apply([connect, ...messages, ...logs], {
      socketMessages: 3,
      logs: 2,
    });
    expect(model.network[0]!.socket).toMatchObject({ received: 5, dropped: 2 });
    expect(model.network[0]!.socket!.messages.map((message) => message.seq)).toEqual(messages.slice(2).map((message) => message.seq));
    expect(model.logs.map((entry) => entry.args[0])).toEqual(['#2', '#3']);
  });

  it('reads a body that comes in parts as events: SSE cut anywhere, NDJSON with its last line, text as it came', () => {
    const response = (id: string, type: string, extra = {}) =>
      event('network.response', { id, status: 200, headers: { 'Content-Type': type }, duration: 30, streaming: true, ...extra });
    const { network } = apply([
      event('network.request', { id: 's', initiator: 'fetch', method: 'POST', url: 'https://api.test/v1/messages', headers: {} }),
      response('s', 'text/event-stream'),
      event('network.chunk', { id: 's', text: 'event: message_start\ndata: {"a":1}\n\nid: 7\nevent: content_block_delta\ndata: {"del', size: 70 }),
      event('network.chunk', { id: 's', text: 'ta":"Hi"}\r', size: 11, skipped: 4 }),
      event('network.chunk', { id: 's', text: '\n\r\nevent: unfinished\ndata: x', size: 25 }),
      event('network.response', { id: 's', status: 200, headers: { 'Content-Type': 'text/event-stream' }, duration: 30, body: { kind: 'stream', summary: 'Event stream' }, cut: { reason: 'aborted', after: 900 } }),
      event('network.request', { id: 'n', initiator: 'fetch', method: 'GET', url: 'https://api.test/feed', headers: {} }),
      response('n', 'application/x-ndjson'),
      event('network.chunk', { id: 'n', text: '{"i":0}\n{"i":', size: 12 }),
      event('network.chunk', { id: 'n', text: '1}', size: 2 }),
      event('network.response', { id: 'n', status: 200, headers: { 'Content-Type': 'application/x-ndjson' }, duration: 30, body: { kind: 'text', text: '{"i":0}\n{"i":1}' } }),
      event('network.request', { id: 't', initiator: 'fetch', method: 'GET', url: 'https://api.test/poll', headers: {} }),
      response('t', 'text/plain'),
      event('network.chunk', { id: 't', text: 'still ', size: 6 }),
      event('network.chunk', { id: 't', text: 'thinking', size: 8 }),
    ]);
    const [sse, ndjson, text] = network;
    expect(sse!.state).toBe('done');
    expect(sse!.cut).toEqual({ reason: 'aborted', after: 900 });
    expect(sse!.stream).toMatchObject({ format: 'sse', received: 2, bytes: 106, skippedBytes: 4, lastEventId: '7' });
    expect(sse!.stream!.events).toEqual([
      { ts: expect.any(Number), event: 'message_start', data: '{"a":1}' },
      { ts: sse!.stream!.events[0]!.ts + 2, event: 'content_block_delta', data: '{"delta":"Hi"}', id: '7' },
    ]);
    expect(ndjson!.stream!.events.map((item) => item.data)).toEqual(['{"i":0}', '{"i":1}']);
    expect(ndjson!.stream!.parser).toBeUndefined();
    expect(text!.stream).toMatchObject({ format: 'text', received: 2, bytes: 14 });
    expect(text!.stream!.events.map((item) => item.data)).toEqual(['still ', 'thinking']);
    expect(text!.state).toBe('pending');
  });

  it('follows an EventSource through reconnects and its close, and a beacon that has no response', () => {
    const at = 5_000;
    const { network } = apply([
      event('sse.connect', { id: 'e1', url: 'https://api.test/updates', withCredentials: false }),
      event('sse.open', { id: 'e1', duration: 40 }),
      event('sse.events', { id: 'e1', events: [{ event: 'message', data: 'a', lastEventId: '', at }, { event: 'price', data: '{"p":1}', lastEventId: '3', at: at + 5 }], skipped: 2 }),
      event('sse.error', { id: 'e1', readyState: 0 }),
      event('sse.open', { id: 'e1', duration: 12 }),
      event('sse.close', { id: 'e1' }),
      event('sse.connect', { id: 'e2', url: 'https://api.test/missing' }),
      event('sse.error', { id: 'e2', readyState: 2 }),
      event('network.request', { id: 'b', initiator: 'beacon', method: 'POST', url: 'https://api.test/collect', headers: {}, oneWay: true, queued: false }),
    ]);
    expect(network[0]).toMatchObject({ initiator: 'eventsource', method: 'GET', state: 'done', duration: 12 });
    expect(network[0]!.stream).toMatchObject({ format: 'sse', received: 4, skippedEvents: 2, reconnects: 1, lastEventId: '3' });
    expect(network[0]!.stream!.events).toEqual([
      { ts: at, data: 'a' },
      { ts: at + 5, event: 'price', data: '{"p":1}', id: '3' },
    ]);
    expect(network[1]).toMatchObject({ state: 'failed', error: 'The browser gave up on it' });
    expect(network[2]).toMatchObject({ initiator: 'beacon', state: 'done', oneWay: true, queued: false });
  });

  it('keeps the newest events of a stream, and leaves the stream of the model it was given as it was', () => {
    const request = event('network.request', { id: 's', initiator: 'fetch', method: 'GET', url: 'https://api.test/s', headers: {} });
    const head = event('network.response', { id: 's', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 1, streaming: true });
    const first = apply([request, head, event('network.chunk', { id: 's', text: 'data: 1\n\ndata: 2\n\ndata: 3', size: 24 })], { streamEvents: 2 });
    const before = JSON.stringify(first.network);
    const next = applySessionEvents(first, [event('network.chunk', { id: 's', text: '\n\ndata: 4\n\n', size: 10 })], { streamEvents: 2 });
    expect(JSON.stringify(first.network)).toBe(before);
    expect(next.network[0]!.stream).toMatchObject({ received: 4, dropped: 2 });
    expect(next.network[0]!.stream!.events.map((item) => item.data)).toEqual(['3', '4']);
  });

  it("keeps what an image's events tell: loaded without a status, or failed with one and the answer's headers", () => {
    const { network } = apply([
      event('network.request', { id: 'i1', initiator: 'image', method: 'GET', url: 'https://cdn.test/a.png', headers: {}, observed: 'events' }),
      event('network.response', { id: 'i1', status: 0, headers: {}, duration: 40, loaded: true, body: { kind: 'binary', summary: 'Image 4×4' } }),
      event('network.request', { id: 'i2', initiator: 'image', method: 'GET', url: 'https://cdn.test/b.png', headers: {}, observed: 'events' }),
      event('network.error', { id: 'i2', message: 'Failed to load https://cdn.test/b.png', duration: 30, status: 403, headers: { 'Content-Type': 'application/xml' } }),
    ]);
    expect(network[0]).toMatchObject({ observed: 'events', state: 'done', loaded: true, status: 0 });
    expect(network[1]).toMatchObject({ observed: 'events', state: 'failed', status: 403, responseHeaders: { 'Content-Type': 'application/xml' }, error: 'Failed to load https://cdn.test/b.png' });
  });

  it('skips events it has applied, and leaves the model it was given as it was', () => {
    const first = apply([
      event('log', { level: 'info', source: 'console', args: ['one'] }),
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'https://api.test/', headers: {} }),
      event('storage.change', { adapter: 'localStorage', op: 'set', key: 'cart' }),
    ]);
    const replayed = event('log', { level: 'info', source: 'console', args: ['two'] });
    const next = applySessionEvents(first, [
      { ...replayed, seq: first.lastSeq },
      replayed,
      event('network.response', { id: 'r1', status: 204, headers: {}, duration: 3 }),
      event('storage.change', { adapter: 'localStorage', op: 'remove', key: 'cart' }),
      event('state.store', { store: { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true } }),
    ]);
    expect(next.logs.map((entry) => entry.args[0])).toEqual(['one', 'two']);
    expect(next.network[0]!.state).toBe('done');
    expect(next.storageVersions).toEqual({ localStorage: 2 });
    expect(Object.keys(next.state.stores)).toEqual(['redux:1']);
    // The UI keeps the old model for the render in progress.
    expect(first.logs).toHaveLength(1);
    expect(first.network[0]!.state).toBe('pending');
    expect(first.storageVersions).toEqual({ localStorage: 1 });
    expect(first.state.stores).toEqual({});
  });
});

describe('what the browser tells of a request (pages read through Chrome)', () => {
  it('keeps the redirects in order, each with what the browser added to it, and the last answer on the request', () => {
    const { network } = apply([
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://localhost:5173/api/orders', headers: { accept: '*/*' }, resource: 'fetch', priority: 'High' }),
      event('network.redirect', {
        id: 'r1',
        hop: { url: 'http://localhost:5173/api/orders', method: 'GET', status: 301, location: '/api/v2/orders', requestHeaders: {}, responseHeaders: { location: '/api/v2/orders' }, duration: 12 },
      }),
      event('network.extra', { id: 'r1', hop: 0, requestHeaders: { Cookie: 'session=1' }, cookies: [{ name: 'session', value: '1' }] }),
      // An extra for a hop that is not there is dropped.
      event('network.extra', { id: 'r1', hop: 4, requestHeaders: { lost: '1' } }),
      event('network.response', { id: 'r1', status: 200, headers: { 'content-type': 'application/json' }, duration: 30 }),
      event('network.extra', { id: 'r1', responseHeaders: { 'content-type': 'application/json', 'set-cookie': 'a=1' }, setCookies: [{ line: 'a=1', name: 'a' }] }),
    ]);
    const [entry] = network;
    expect(entry).toMatchObject({ resource: 'fetch', priority: 'High', status: 200, state: 'done' });
    expect(entry!.redirects).toEqual([
      {
        url: 'http://localhost:5173/api/orders',
        method: 'GET',
        status: 301,
        location: '/api/v2/orders',
        requestHeaders: { Cookie: 'session=1' },
        responseHeaders: { location: '/api/v2/orders' },
        duration: 12,
        cookies: [{ name: 'session', value: '1' }],
      },
    ]);
    expect(entry!.wireResponseHeaders).toEqual({ 'content-type': 'application/json', 'set-cookie': 'a=1' });
    expect(entry!.responseHeaders).toEqual({ 'content-type': 'application/json' });
    expect(entry!.setCookies).toEqual([{ line: 'a=1', name: 'a' }]);
    expect(entry!.throttled).toBeUndefined();
  });

  it('marks a request Capybara’s network throttling slowed down', () => {
    const [entry] = apply([
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://localhost:5173/api/orders', headers: {} }),
      event('network.extra', { id: 'r1', requestHeaders: { accept: '*/*' }, throttled: true }),
    ]).network;
    expect(entry!.throttled).toBe(true);
  });

  it('moves what the browser told of a hop to that hop once it turns out to be a redirect', () => {
    const [entry] = apply([
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://localhost/old', headers: {} }),
      event('network.extra', { id: 'r1', requestHeaders: { Cookie: 'a=1' }, status: 302, cookies: [{ name: 'a', value: '1' }] }),
      event('network.redirect', {
        id: 'r1',
        hop: { url: 'http://localhost/old', method: 'GET', status: 302, requestHeaders: { Cookie: 'a=1' }, responseHeaders: {}, duration: 3, cookies: [{ name: 'a', value: '1' }] },
      }),
    ]).network;
    expect(entry!.redirects?.[0]?.requestHeaders).toEqual({ Cookie: 'a=1' });
    expect(entry).not.toHaveProperty('wireRequestHeaders');
    expect(entry).not.toHaveProperty('wireStatus');
    expect(entry).not.toHaveProperty('cookies');
  });

  it('takes the headers on the wire whether they come before or after the response, and keeps the page’s own', () => {
    const request = () => event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://localhost/x', headers: { accept: '*/*' } });
    const extra = () => event('network.extra', { id: 'r1', requestHeaders: { accept: '*/*', Cookie: 'a=1', 'User-Agent': 'Chrome' } });
    const response = () => event('network.response', { id: 'r1', status: 200, headers: { 'x-page': '1' }, duration: 5 });
    // Events come numbered in the order the server stored them.
    for (const order of [[request, extra, response], [request, response, extra]]) {
      const [entry] = apply(order.map((make) => make())).network;
      expect(entry!.requestHeaders).toEqual({ accept: '*/*' });
      expect(entry!.wireRequestHeaders).toEqual({ accept: '*/*', Cookie: 'a=1', 'User-Agent': 'Chrome' });
      expect(entry!.responseHeaders).toEqual({ 'x-page': '1' });
    }
  });

  it('tells what the server answered to a request CORS refused, and why it was refused', () => {
    const [entry] = apply([
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://api.localhost/cart', headers: {} }),
      event('network.extra', { id: 'r1', status: 200, responseHeaders: { 'content-type': 'application/json' } }),
      event('network.error', { id: 'r1', message: 'net::ERR_FAILED', duration: 9, corsError: 'MissingAllowOriginHeader', netError: 'net::ERR_FAILED' }),
      event('network.preflight', { id: 'r1', status: 204, requestHeaders: { 'Access-Control-Request-Method': 'PUT' }, responseHeaders: { 'access-control-allow-methods': 'PUT' }, duration: 4 }),
    ]).network;
    expect(entry).toMatchObject({ state: 'failed', wireStatus: 200, wireResponseHeaders: { 'content-type': 'application/json' } });
    expect(entry!.failure).toMatchObject({ corsError: 'MissingAllowOriginHeader', netError: 'net::ERR_FAILED' });
    expect(entry!.preflight).toEqual({ status: 204, requestHeaders: { 'Access-Control-Request-Method': 'PUT' }, responseHeaders: { 'access-control-allow-methods': 'PUT' }, duration: 4 });
  });

  it('keeps what the browser logged, with the request it is about', () => {
    const { logs } = apply([event('log', { level: 'error', source: 'browser', args: ['Access to fetch … blocked by CORS policy'], request: 'r1', issue: 'CorsIssue' })]);
    expect(logs[0]).toMatchObject({ source: 'browser', request: 'r1', issue: 'CorsIssue' });
  });
});

describe('call sites', () => {
  const frame = (file: string, line: number, app: boolean): SiteFrame => ({ file, line, column: 3, app });

  it('names the site of each log and request, and adds what the server mapped once it comes', () => {
    const stack = '    at load (http://localhost:5173/src/api.ts:12:3)';
    const site = event('code.site', { id: 1, stack });
    const log = event('log', { level: 'log', source: 'console', args: ['hi'], site: 1 });
    const request = event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: '/a', headers: {}, site: 1 });
    const socket = event('ws.connect', { id: 'w1', url: 'wss://a.test', site: 1 });
    const stream = event('sse.connect', { id: 's1', url: '/events', site: 1 });
    const before = apply([site, log, request, socket, stream]);
    expect(before.network.map((entry) => entry.site)).toEqual([1, 1, 1]);
    expect(callSiteOf(before, before.logs[0]!)).toEqual({ id: 1, stack });
    const mapped = event('code.site.mapped', { id: 1, at: frame('src/api.ts', 12, true), frames: [frame('src/api.ts', 12, true)] });
    const after = applySessionEvents(before, [mapped]);
    expect(callSiteOf(after, after.logs[0]!)?.mapped?.at).toEqual(frame('src/api.ts', 12, true));
    // The model it was given keeps its own sites.
    expect(callSiteOf(before, before.logs[0]!)?.mapped).toBeUndefined();
    expect(callSiteOf(after, { site: 2 })).toBeUndefined();
    expect(callSiteOf(after, {})).toBeUndefined();
  });

  it('keeps a mapping that comes for a site it no longer has, and the newest sites past its limit', () => {
    const { sites } = apply(
      [
        event('code.site', { id: 1, stack: 'a' }),
        event('code.site', { id: 2, stack: 'b' }),
        event('code.site', { id: 3, stack: 'c' }),
        event('code.site.mapped', { id: 9, via: 'axios', frames: [] }),
      ],
      { sites: 3 },
    );
    expect([...sites.keys()]).toEqual([2, 3, 9]);
    expect(sites.get(9)).toEqual({ id: 9, stack: '', mapped: { id: 9, via: 'axios', frames: [] } });
  });

  it('skips sites it cannot read', () => {
    const { sites } = apply([
      event('code.site', { id: 'x', stack: 'a' } as never),
      event('code.site', { id: 1 } as never),
      event('code.site.mapped', { id: 1 } as never),
    ]);
    expect(sites.size).toBe(0);
  });
});
