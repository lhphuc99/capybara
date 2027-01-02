import type { MockRule, NetworkMockPayload } from '@capybara-devtools/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChromeMock, fetchPatterns, type PausedRequest } from '../src/chrome-mock.js';

let at = 0;
const rule = (url: string, extra: Partial<MockRule> = {}): MockRule => ({ id: `m${++at}`, enabled: true, match: { kind: 'contains', url }, action: 'respond', by: 'ui', at, ...extra });

function tab({ leave = () => false, fail = [] as string[] }: { leave?: (paused: PausedRequest) => boolean; fail?: string[] } = {}) {
  const calls: Array<{ method: string; params: any; sessionId: string }> = [];
  const marks: Array<{ networkId?: string } & Omit<NetworkMockPayload, 'id'>> = [];
  const mock = new ChromeMock({
    call: async <T>(method: string, params: object, sessionId: string) => {
      calls.push({ method, params, sessionId });
      if (fail.includes(method)) throw new Error('Invalid InterceptionId.');
      return {} as T;
    },
    leave,
    mark: (networkId, payload) => marks.push({ networkId, ...payload }),
  });
  mock.attach('page', 'page');
  let n = 0;
  const pause = (url: string, extra: Omit<Partial<PausedRequest>, 'request'> & { method?: string; headers?: Record<string, string> } = {}) => {
    const { method = 'GET', headers, ...rest } = extra;
    const id = `f${++n}`;
    return { id, done: mock.onPaused({ requestId: id, networkId: `n${n}`, request: { url, method, headers }, ...rest }, 'page') };
  };
  const of = (method: string) => calls.filter((call) => call.method === method).map((call) => call.params);
  return { mock, calls, marks, pause, of };
}
const headers = (params: any) => Object.fromEntries(params.responseHeaders.map(({ name, value }: { name: string; value: string }) => [name.toLowerCase(), value]));

afterEach(() => vi.useRealTimers());

describe('the patterns Chrome pauses requests by', () => {
  it('let through nothing a rule may be for, and as little else as they can', () => {
    const of = (kind: 'contains' | 'exact' | 'glob', url: string) => fetchPatterns([{ match: { kind, url } }]).map(({ urlPattern }) => urlPattern);
    expect(of('contains', 'api/cart')).toEqual(['*api/cart*']);
    // Chrome's ? stands for one character, and its * for any: those of the rule are themselves.
    expect(of('contains', 'q=*&a?b\\')).toEqual(['*q=\\*&a\\?b\\\\*']);
    expect(of('exact', '/api/cart')).toEqual(['*/api/cart', '*/api/cart\\?*']);
    expect(of('exact', 'https://a.test/x?y=1')).toEqual(['https://a.test/x\\?y=1']);
    expect(of('glob', '/api/*/items')).toEqual(['*/api/*/items', '*/api/*/items\\?*']);
  });
});

describe('mock rules in a tab', () => {
  it('pause its requests only while a rule is on, in each target that makes some', async () => {
    const { mock, calls } = tab();
    mock.attach('frame', 'iframe');
    expect(mock.attach('sw', 'service_worker')).toEqual([]);
    expect(calls).toEqual([]);
    const one = rule('/api');
    await mock.set({ rules: [one] });
    await mock.set({ rules: [one, rule('/off', { enabled: false })] });
    expect(calls.map(({ method, sessionId }) => [method, sessionId])).toEqual([['Fetch.enable', 'page'], ['Fetch.enable', 'frame']]);
    // One that attaches later has them before it runs.
    await Promise.all(mock.attach('worker', 'worker'));
    expect(calls.at(-1)).toEqual({ method: 'Fetch.enable', params: { patterns: [{ urlPattern: '*/api*' }] }, sessionId: 'worker' });
    await mock.set({ rules: [one], off: true });
    expect(calls.slice(-3).map(({ method }) => method)).toEqual(['Fetch.disable', 'Fetch.disable', 'Fetch.disable']);
  });

  it('answer, fail and block without the server, and let the rest go', async () => {
    const { mock, marks, pause, of } = tab();
    await mock.set({ rules: [rule('/cart', { status: 500, statusText: 'Broken', body: 'trà', headers: { 'X-A': '1' } }), rule('/fail', { action: 'fail' }), rule('/block', { action: 'block' }), rule('/none', { status: 204, body: 'x' })] });
    await Promise.all([pause('http://a.test/cart').done, pause('http://a.test/fail').done, pause('http://a.test/block').done, pause('http://a.test/none').done, pause('http://a.test/other').done]);
    const [cart, none] = of('Fetch.fulfillRequest');
    expect(cart).toMatchObject({ requestId: 'f1', responseCode: 500, responsePhrase: 'Broken', body: Buffer.from('trà').toString('base64') });
    expect(headers(cart)).toEqual({ 'x-a': '1', 'content-type': 'text/plain;charset=UTF-8' });
    expect([none.responseCode, none.body]).toEqual([204, undefined]);
    expect(of('Fetch.failRequest')).toEqual([{ requestId: 'f2', errorReason: 'Failed' }, { requestId: 'f3', errorReason: 'BlockedByClient' }]);
    expect(of('Fetch.continueRequest')).toEqual([{ requestId: 'f5' }]);
    expect(marks.map(({ networkId, action }) => [networkId, action])).toEqual([['n1', 'respond'], ['n2', 'fail'], ['n3', 'block'], ['n4', 'respond']]);
  });

  it('let a page of another origin see a made-up answer, its preflight answered too', async () => {
    const { mock, pause, of, marks } = tab();
    await mock.set({ rules: [rule('/cart', { body: '{}', headers: { 'X-A': '1' }, match: { kind: 'contains', url: '/cart', method: ['PUT'] } })] });
    const from = { origin: 'http://localhost:5173' };
    await pause('http://api.test/cart', { method: 'OPTIONS', headers: { ...from, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'x-token' } }).done;
    await pause('http://api.test/cart', { method: 'PUT', headers: from }).done;
    await pause('http://api.test/cart', { method: 'OPTIONS', headers: { ...from, 'Access-Control-Request-Method': 'DELETE' } }).done;
    const [preflight, answer] = of('Fetch.fulfillRequest');
    expect([preflight.responseCode, headers(preflight)]).toEqual([204, { 'access-control-allow-origin': from.origin, 'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': 'x-token' }]);
    expect(headers(answer)).toMatchObject({ 'access-control-allow-origin': from.origin, 'access-control-allow-credentials': 'true', 'access-control-expose-headers': 'X-A' });
    expect(of('Fetch.continueRequest')).toEqual([{ requestId: 'f3' }]);
    expect(marks).toHaveLength(1);
  });

  it('change a real answer as it comes back', async () => {
    const { mock, pause, of, marks } = tab();
    await mock.set({ rules: [rule('/status', { action: 'modify', status: 503, headers: { 'X-A': 'new' } }), rule('/body', { action: 'modify', body: '[]' }), rule('/sse', { action: 'modify', body: '[]' })] });
    const back = { responseStatusCode: 200, responseStatusText: 'OK', responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Content-Length', value: '9' }, { name: 'x-a', value: 'old' }] };
    for (const [i, path] of ['/status', '/body', '/sse'].entries()) await pause(`http://a.test${path}`, { networkId: `q${i}` }).done;
    expect(of('Fetch.continueRequest')).toEqual(['f1', 'f2', 'f3'].map((requestId) => ({ requestId, interceptResponse: true })));
    await pause('http://a.test/status', { networkId: 'q0', ...back }).done;
    expect([of('Fetch.continueResponse')[0].responseCode, headers(of('Fetch.continueResponse')[0])]).toEqual([503, { 'content-type': 'application/json', 'content-length': '9', 'x-a': 'new' }]);
    await pause('http://a.test/body', { networkId: 'q1', ...back }).done;
    expect([of('Fetch.fulfillRequest')[0], headers(of('Fetch.fulfillRequest')[0])]).toEqual([expect.objectContaining({ responseCode: 200, responsePhrase: 'OK', body: Buffer.from('[]').toString('base64') }), { 'content-type': 'application/json', 'x-a': 'old' }]);
    await pause('http://a.test/sse', { networkId: 'q2', responseStatusCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/event-stream' }] }).done;
    expect(of('Fetch.continueRequest').at(-1)).toEqual({ requestId: 'f6' });
    expect(marks.at(-1)).toMatchObject({ networkId: 'q2', action: 'skipped', why: expect.stringContaining('event stream') });
  });

  it('follow a redirect to its end before they change it, and take a request once', async () => {
    const { mock, pause, of, marks } = tab();
    await mock.set({ rules: [rule('/', { action: 'modify', status: 500, times: 1 })] });
    await pause('http://a.test/old', { networkId: 'q' }).done;
    await pause('http://a.test/old', { networkId: 'q', responseStatusCode: 302 }).done;
    await pause('http://a.test/new', { networkId: 'q', redirectedRequestId: 'f1' }).done;
    await pause('http://a.test/new', { networkId: 'q', responseStatusCode: 200, responseHeaders: [] }).done;
    expect(of('Fetch.continueRequest')).toEqual([{ requestId: 'f1', interceptResponse: true }, { requestId: 'f2' }, { requestId: 'f3', interceptResponse: true }]);
    expect(of('Fetch.continueResponse')).toMatchObject([{ requestId: 'f4', responseCode: 500 }]);
    expect(marks).toHaveLength(1);
  });

  it('hold a request as long as they say, and no longer once turned off', async () => {
    vi.useFakeTimers();
    const { mock, pause, of, marks } = tab();
    const held = rule('/held', { status: 500, delayMs: 60_000 });
    await mock.set({ rules: [rule('/slow', { action: 'delay', delayMs: 2_000 }), held] });
    const slow = pause('http://a.test/slow');
    const waiting = pause('http://a.test/held');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(of('Fetch.continueRequest')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await slow.done;
    expect(of('Fetch.continueRequest')).toEqual([{ requestId: 'f1' }]);
    await mock.set({ rules: [{ ...held, enabled: false }] });
    await waiting.done;
    expect(of('Fetch.continueRequest').at(-1)).toEqual({ requestId: 'f2' });
    expect(marks.at(-1)).toMatchObject({ action: 'skipped', why: expect.stringContaining('turned off') });
  });

  it('leave what is not theirs, and never leave a request without an answer', async () => {
    const { mock, pause, of, marks } = tab({ leave: ({ request }) => request.url.includes(':7357'), fail: ['Fetch.fulfillRequest'] });
    await mock.set({ rules: [rule('http')] });
    await pause('http://localhost:7357/').done;
    expect(marks).toEqual([]);
    // Chrome refuses an answer: the real one goes to the page.
    await pause('http://a.test/').done;
    expect(of('Fetch.continueRequest')).toEqual([{ requestId: 'f1' }, { requestId: 'f2' }]);
  });
});
