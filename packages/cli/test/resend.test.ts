import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExpectedRequests, resendIn } from '../src/resend.js';

afterEach(() => vi.useRealTimers());

/** An app whose debugger tells of each request it makes. */
function app({ fetch }: { fetch?: (url: string, init: any) => unknown } = {}) {
  const expected = new ExpectedRequests();
  const calls: Array<[string, any]> = [];
  const claims: unknown[] = [];
  const vm = createContext({
    FormData: class { fields: unknown[] = []; append(...field: unknown[]) { this.fields.push(field); } },
    fetch: fetch ?? ((url: string, init: any) => {
      calls.push([url, { ...init, ...(init.body?.fields && { body: init.body.fields }) }]);
      claims.push(expected.claim(`n${calls.length}`, init.method, url));
      return Promise.resolve({ body: null });
    }),
    Promise,
    Date,
  });
  const evaluate = async (expression: string) => runInContext(expression, vm);
  return { expected, calls, claims, evaluate };
}

describe('sending from an app without the SDK', () => {
  it('runs its own fetch, and knows the request its debugger tells of', async () => {
    const { expected, calls, claims, evaluate } = app();
    const sent = await resendIn(expected, { url: '/api/cart?a=1#x', method: 'POST', headers: { a: '</script>"' }, body: '{"n":"\u2028"}', credentials: 'include', of: 'r1' }, { evaluate, pageUrl: 'http://localhost:5173/shop', browser: true });
    expect(sent).toEqual({ id: 'n1' });
    expect(calls).toEqual([['http://localhost:5173/api/cart?a=1#x', { method: 'POST', headers: { a: '</script>"' }, body: '{"n":"\u2028"}', credentials: 'include', cache: 'no-store' }]]);
    expect(claims).toEqual([{ of: 'r1' }]);
    await resendIn(expected, { url: 'https://a.test/up', method: 'POST', headers: {}, form: [['a', '1']] }, { evaluate });
    // React Native's fetch gets no `cache`, which would change the address.
    expect(calls[1]).toEqual(['https://a.test/up', { method: 'POST', headers: {}, body: [['a', '1']] }]);
  });

  it('has hidden headers put back, and says which it went without', async () => {
    const { expected, calls, evaluate } = app();
    const hidden = (id: string, name: string) => (id === 'r1' && name === 'x-token' ? 's3cret' : undefined);
    expect(await resendIn(expected, { url: 'https://a.test/', headers: { 'X-Token': '[redacted]', 'X-Other': '[redacted]' }, of: 'r1' }, { evaluate, hidden })).toEqual({ id: 'n1', withheld: ['X-Other'] });
    expect(calls[0]![1].headers).toEqual({ 'X-Token': 's3cret' });
  });

  it('says why it could not: no address, nothing to send it with, or a request never told of', async () => {
    const { expected, evaluate } = app({ fetch: () => { throw new TypeError('no fetch here'); } });
    await expect(resendIn(expected, { url: '/x' }, { evaluate })).rejects.toThrow('whole address');
    await expect(resendIn(expected, { url: 'https://a.test/x' }, { evaluate })).rejects.toThrow('no fetch here');
    vi.useFakeTimers();
    const quiet = app({ fetch: () => Promise.resolve({}) });
    const sent = resendIn(quiet.expected, { url: 'https://a.test/x' }, { evaluate: quiet.evaluate });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await sent).toEqual({});
    // One the app makes later by itself is its own.
    expect(quiet.expected.claim('later', 'GET', 'https://a.test/x')).toBeUndefined();
  });

  it('leaves a request it was not asked for alone, and one the session leaves out without an id', async () => {
    const expected = new ExpectedRequests();
    const told = expected.expect({ url: 'https://a.test/x', method: 'GET', headers: {} });
    expect(expected.claim('1', 'POST', 'https://a.test/x')).toBeUndefined();
    expect(expected.claim('2', 'GET', 'https://a.test/y')).toBeUndefined();
    expect(expected.claim('3', 'GET', 'https://a.test/x', false)).toEqual({});
    expect(await told).toBeUndefined();
  });
});
