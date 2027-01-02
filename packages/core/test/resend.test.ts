import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkPlugin, serialize, type PluginContext } from '../src/index.js';
import { createMocks } from '../src/plugins/network/mock.js';
import { createResend } from '../src/plugins/network/resend.js';
import { answerFetch } from '../src/plugins/network/mock-fetch.js';

const realFetch = globalThis.fetch;
const realXhr = globalThis.XMLHttpRequest;
let calls: Array<{ url: string; init: any }>;
let answer: () => Response;
let stop: (() => void) | undefined;

function start({ redactHeaders = [] as string[], ignoreUrls = [] as string[], mocks = undefined as ReturnType<typeof createMocks> | undefined } = {}) {
  const events: Array<{ kind: string; payload: any }> = [];
  const ctx: PluginContext = { emit: (kind, payload) => events.push({ kind, payload }), serialize: (value) => serialize(value), console, callSites: { take: () => ({ site: 7 }) } as never };
  const { resend, plugin } = createResend(redactHeaders);
  const undo = networkPlugin({ redactHeaders, ignoreUrls }, mocks?.mocks, resend).setup!(ctx) as () => void;
  stop = undo;
  return { events, send: plugin.commands!.send!, of: (kind: string) => events.filter((one) => one.kind === kind).map((one) => one.payload) };
}

beforeEach(() => {
  calls = [];
  answer = () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url, init });
    return answer();
  }) as typeof fetch;
});
afterEach(() => {
  stop?.();
  globalThis.fetch = realFetch;
  globalThis.XMLHttpRequest = realXhr;
});

describe('a request Capybara has the app send', () => {
  it('goes through the app’s fetch, and is recorded as sent again', async () => {
    const { send, of } = start();
    const { id } = send({ url: 'https://a.test/x', method: 'POST', headers: { 'x-a': '1' }, body: '{"n":2}', credentials: 'include', of: 'r1' }) as { id: string };
    expect(calls).toEqual([{ url: 'https://a.test/x', init: { method: 'POST', headers: { 'x-a': '1' }, body: '{"n":2}', credentials: 'include', cache: 'no-store' } }]);
    const [request] = of('network.request');
    expect(request).toMatchObject({ id, method: 'POST', resent: { of: 'r1' }, credentials: 'include', body: { text: '{"n":2}' } });
    // No line of the app's called for it.
    expect(request.site).toBeUndefined();
    await vi.waitFor(() => expect(of('network.response')).toMatchObject([{ id, status: 200, body: { text: '{"ok":true}' } }]));
    await globalThis.fetch('https://a.test/own');
    expect(of('network.request')[1]).toMatchObject({ site: 7 });
    expect(of('network.request')[1].resent).toBeUndefined();
  });

  it('has the headers the app hides put back in the app, or goes without', async () => {
    const { send, of } = start({ redactHeaders: ['Authorization'] });
    await globalThis.fetch('https://a.test/me', { headers: { authorization: 'Bearer s3cret' } });
    const was = of('network.request')[0];
    expect(was.headers).toEqual({ authorization: '[redacted]' });
    const { withheld } = send({ url: 'https://a.test/me', headers: was.headers, of: was.id }) as { withheld?: string[] };
    expect(withheld).toBeUndefined();
    expect(calls[1]!.init.headers).toEqual({ authorization: 'Bearer s3cret' });
    expect(of('network.request')[1].headers).toEqual({ authorization: '[redacted]' });
    expect(send({ url: 'https://a.test/me', headers: was.headers, of: 'gone' })).toMatchObject({ withheld: ['authorization'] });
    expect(calls[2]!.init.headers).toEqual({});
  });

  it('sends a form’s fields, and reads a stream to its end', async () => {
    const { send, of } = start();
    answer = () => new Response(new ReadableStream({ start(stream) { for (const n of [1, 2]) stream.enqueue(new TextEncoder().encode(`data: ${n}\n\n`)); stream.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    send({ url: 'https://a.test/up', method: 'POST', headers: {}, form: [['a', '1'], ['a', '2']] });
    expect([...(calls[0]!.init.body as FormData).getAll('a')]).toEqual(['1', '2']);
    await vi.waitFor(() => expect(of('network.chunk').flatMap((one) => one.events ?? one.chunks ?? [one])).not.toEqual([]));
    await vi.waitFor(() => expect(of('network.response').at(-1).streaming).toBeUndefined());
  });

  it('is answered by a mock rule as any request is', async () => {
    const mocks = createMocks({ answers: () => ({ fetch: answerFetch, xhr: () => {} }) });
    const { send, of } = start({ mocks });
    mocks.plugin.mocks!({ rules: [{ id: 'm', enabled: true, match: { kind: 'contains', url: '/x' }, action: 'respond', status: 503, by: 'ui', at: 1 }] });
    send({ url: 'https://a.test/x', headers: {} });
    await vi.waitFor(() => expect(of('network.response')).toMatchObject([{ status: 503 }]));
    expect(calls).toEqual([]);
  });

  it('says what it cannot send, and that one left out of the record was sent', () => {
    const { send, of } = start({ ignoreUrls: ['/quiet'] });
    expect(() => send({ url: 'nope' })).toThrow('starts with');
    expect(send({ url: 'https://a.test/quiet', headers: {} })).toEqual({});
    expect(calls).toHaveLength(1);
    expect(of('network.request')).toEqual([]);
  });

  it('is recorded once where fetch runs on XHR, its address left as it is', () => {
    class Xhr extends EventTarget {
      readyState = 0;
      withCredentials = true;
      open() { this.readyState = 1; }
      setRequestHeader() {}
      send() {}
      getAllResponseHeaders() { return ''; }
    }
    globalThis.XMLHttpRequest = Xhr as never;
    globalThis.fetch = Object.assign((url: string, init: any) => {
      calls.push({ url, init });
      const xhr = new XMLHttpRequest();
      xhr.open(init.method, url);
      xhr.send(init.body);
      return new Promise(() => {});
    }, { polyfill: true }) as never;
    const { send, of } = start();
    const { id } = send({ url: 'https://a.test/x', headers: {}, of: 'r1' }) as { id: string };
    expect(calls[0]!.init.cache).toBeUndefined();
    expect(of('network.request')).toMatchObject([{ id, initiator: 'fetch', resent: { of: 'r1' } }]);
    // React Native's default, which says nothing of what the app asked for.
    expect(of('network.request')[0].credentials).toBeUndefined();
  });
});
