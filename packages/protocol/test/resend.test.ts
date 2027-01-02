import { describe, expect, it } from 'vitest';
import { applySessionEvents, emptySessionModel, isResendable, sendFromRequest, validateSend, type CapybaraEvent, type NetworkEntry } from '../src/index.js';

const entry = (extra: Partial<NetworkEntry> = {}): NetworkEntry => ({ id: 'r1', seq: 1, ts: 1, initiator: 'fetch', method: 'POST', url: 'http://localhost:5173/api/cart', requestHeaders: { 'content-type': 'application/json' }, requestBody: { kind: 'text', text: '{"id":1}' }, state: 'done', ...extra });
const web = { platform: 'web', url: 'http://localhost:5173/shop' };

describe('sendFromRequest', () => {
  it('keeps what the app set, and leaves out what the browser sets itself', () => {
    const requestHeaders = { 'Content-Type': 'application/json', authorization: '[redacted]', 'User-Agent': 'Mozilla', 'sec-ch-ua': 'x', Referer: 'http://localhost:5173/', 'Content-Length': '8', Cookie: 'a=1' };
    expect(sendFromRequest(entry({ requestHeaders }), web)).toEqual({
      request: { method: 'POST', url: 'http://localhost:5173/api/cart', headers: { 'Content-Type': 'application/json', authorization: '[redacted]' }, body: '{"id":1}', of: 'r1' },
      notes: [],
    });
    // An app that is no page sets its own.
    expect(Object.keys(sendFromRequest(entry({ requestHeaders }), { platform: 'ios' }).request.headers)).toEqual(['Content-Type', 'authorization', 'User-Agent', 'sec-ch-ua', 'Referer', 'Cookie']);
  });

  it('says what of the body it does not have', () => {
    const form = entry({ requestHeaders: { 'content-type': 'multipart/form-data; boundary=x' }, requestBody: { kind: 'form', text: 'title=Trip\nsecond line\nphoto=[file a.png, image/png, 12 B]' } });
    expect(sendFromRequest(form, web)).toEqual({ request: { method: 'POST', url: form.url, headers: {}, form: [['title', 'Trip\nsecond line']], of: 'r1' }, notes: ['Files are not recorded, so “photo” is left out.'] });
    for (const [requestBody, note] of [
      [{ kind: 'text', text: '{"a', truncated: true }, 'Only the beginning'],
      [{ kind: 'binary', summary: 'Blob' }, 'not text'],
    ] as const) {
      const { request, notes } = sendFromRequest(entry({ requestBody }), web);
      expect(request.body).toBeUndefined();
      expect(notes).toEqual([expect.stringContaining(note)]);
    }
  });

  it('sends another origin’s cookies when the page did', () => {
    const url = 'https://api.test/me';
    const cookie = { name: 'sid', value: '1' };
    expect(sendFromRequest(entry({ url, credentials: 'include' }), web).request.credentials).toBe('include');
    expect(sendFromRequest(entry({ url, cookies: [cookie] }), web).request.credentials).toBe('include');
    expect(sendFromRequest(entry({ url, cookies: [{ ...cookie, blocked: ['SameSiteLax'] }] }), web).request.credentials).toBeUndefined();
    // They go along with one of the page's own origin as it is.
    expect(sendFromRequest(entry({ cookies: [cookie] }), web).request.credentials).toBeUndefined();
  });
});

describe('validateSend', () => {
  it('gives the request in one form', () => {
    expect(validateSend({ url: ' /api/x ', method: 'post', headers: { a: '1' }, body: 'b', extra: 1 })).toEqual({ ok: true, request: { url: '/api/x', method: 'POST', headers: { a: '1' }, body: 'b' } });
    expect(validateSend({ url: 'https://a.test', body: '' })).toEqual({ ok: true, request: { url: 'https://a.test', method: 'GET', headers: {} } });
  });

  it.each([
    [{}, 'address'],
    [{ url: 'ftp://a.test' }, 'starts with'],
    [{ url: '//evil.test/x' }, 'starts with'],
    [{ url: 'https:///x' }, 'starts with'],
    [{ url: '/x', method: 'GE T' }, 'HTTP method'],
    [{ url: '/x', method: 'trace' }, 'cannot send TRACE'],
    [{ url: '/x', body: 'a' }, 'GET request has no body'],
    [{ url: '/x', method: 'POST', body: 'a', form: [['a', 'b']] }, 'not both'],
    [{ url: '/x', method: 'POST', form: [['a']] }, 'names and values'],
    [{ url: '/x', headers: { 'a b': '1' } }, 'not a header name'],
    [{ url: '/x', headers: { a: '1\r\nb: 2' } }, 'cannot have'],
    [{ url: '/x', method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }, 'longer than 1 MB'],
  ])('refuses %j', (given, why) => {
    expect(validateSend(given)).toEqual({ ok: false, error: expect.stringContaining(why) });
  });
});

describe('a request sent again', () => {
  it('is known in the session by what it started from', () => {
    const event = { seq: 1, ts: 1, kind: 'network.request', payload: { id: 'r2', initiator: 'fetch', method: 'GET', url: 'https://a.test/', headers: {}, credentials: 'include', resent: { of: 'r1' } } } as CapybaraEvent;
    expect(applySessionEvents(emptySessionModel(), [event]).network[0]).toMatchObject({ credentials: 'include', resent: { of: 'r1' } });
  });

  it('is one the app’s code could make', () => {
    expect(isResendable(entry())).toBe(true);
    for (const extra of [{ initiator: 'image' }, { initiator: 'eventsource' }, { oneWay: true }, { incoming: true }, { observed: 'events' }, { url: 'blob:x' }] as Array<Partial<NetworkEntry>>) expect(isResendable(entry(extra))).toBe(false);
  });
});
