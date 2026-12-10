import type { NetworkEntry } from '@capybara-devtools/protocol';
import { describe, expect, it } from 'vitest';
import { filterRequests, requestDetail, requestLine } from '../src/mcp-network.js';
import { redactor } from '../src/mcp-redact.js';

const redact = redactor(true);
const entry = (id: string, extra: Partial<NetworkEntry>): NetworkEntry => ({
  id,
  seq: Number(id.slice(1)),
  ts: 1_700_000_000_000,
  initiator: 'fetch',
  method: 'GET',
  url: `https://api.test/${id}`,
  requestHeaders: {},
  state: 'done',
  status: 200,
  ...extra,
});

describe('requests in capybara mcp', () => {
  it('searches headers and bodies only when asked, and never the values it hides', () => {
    const requests = [
      entry('r1', { responseBody: { kind: 'text', text: '{"plan":"pro","accessToken":"zzz"}' }, responseHeaders: { 'x-trace': 'abc-42' } }),
      entry('r2', { requestBody: { kind: 'text', text: 'email=a@b.c' } }),
    ];
    const ids = (search: string, inContent?: boolean) => filterRequests(requests, { search, inContent }, redact).map((request) => request.id);
    expect(ids('plan')).toEqual([]);
    expect(ids('plan', true)).toEqual(['r1']);
    expect(ids('abc-42', true)).toEqual(['r1']);
    expect(ids('a@b.c', true)).toEqual(['r2']);
    expect(ids('zzz', true)).toEqual([]);
    expect(ids('/api/users', true)).toEqual([]);
  });

  it('says that a streamed response is still arriving', () => {
    expect(requestLine(entry('r3', { state: 'pending', streaming: true }), redact)).toContain('200 streaming');
  });

  it('tells what the browser added to a request of a page read through Chrome, its cookies hidden', () => {
    const chrome = entry('r4', {
      url: 'http://localhost:5173/old',
      resource: 'fetch',
      redirects: [
        {
          url: 'http://localhost:5173/old',
          method: 'GET',
          status: 302,
          location: 'http://localhost:5173/new',
          requestHeaders: {},
          responseHeaders: {},
          duration: 4,
          cookies: [{ name: 'session', value: 'abc' }],
          setCookies: [{ line: 'seen=1; Path=/', name: 'seen' }],
        },
      ],
      preflight: { status: 204, requestHeaders: { 'Access-Control-Request-Method': 'PUT' }, responseHeaders: { 'access-control-allow-methods': 'PUT' }, duration: 3 },
      wireRequestHeaders: { Cookie: 'session=abc', Host: 'localhost:5173' },
      cookies: [
        { name: 'session', value: 'abc' },
        { name: 'promo', value: 'x1', blocked: ['SameSiteStrict'] },
      ],
      setCookies: [
        { line: 'token=s3cret; Path=/; HttpOnly', name: 'token' },
        { line: 'bad=1; Domain=example.com', name: 'bad', blocked: ['InvalidDomain'] },
      ],
    });
    expect(requestLine(chrome, redact)).toContain('{1 redirect, preflight}');
    const text = requestDetail(chrome, redact, 'none');
    expect(text).toContain('1. 302 GET http://localhost:5173/old → http://localhost:5173/new (4 ms)');
    expect(text).toContain('Preflight (OPTIONS the browser sent first): 204');
    expect(text).toContain('  → Access-Control-Request-Method: PUT');
    expect(text).toContain('Request headers, as the browser sent them:');
    expect(text).toContain('  promo=[hidden]  not sent: SameSite=Strict, and the request comes from another site');
    expect(text).toContain('  token=[hidden]; Path=/; HttpOnly  stored');
    expect(text).toContain('  bad=[hidden]; Domain=example.com  refused: its Domain is not this site’s');
    expect(text).not.toMatch(/abc|s3cret|x1/);
    // With --show-secrets the values are shown.
    expect(requestDetail(chrome, redactor(false), 'none')).toContain('  session=abc  sent');
  });

  it('says why CORS blocked a request and what the server answered, instead of sending it to diagnose_request', () => {
    const blocked = entry('r5', {
      state: 'failed',
      status: undefined,
      error: 'Blocked by CORS: the answer has no Access-Control-Allow-Origin',
      failure: { cause: 'cross-origin', corsError: 'MissingAllowOriginHeader', netError: 'net::ERR_FAILED' },
      wireStatus: 200,
      wireResponseHeaders: { 'content-type': 'application/json' },
    });
    const text = requestDetail(blocked, redact, 'none');
    expect(text).toContain('Failed: Blocked by CORS: the answer has no Access-Control-Allow-Origin.');
    expect(text).toContain('The server answered 200; the browser kept the answer from the page because the answer has no Access-Control-Allow-Origin.');
    expect(text).toContain('Response headers, as the browser received them:');
    expect(text).not.toContain('diagnose_request');
  });

  it('filters by what the browser loaded a request as, and names it so', () => {
    const requests = [entry('r6', { initiator: 'other', resource: 'stylesheet' }), entry('r7', { resource: 'fetch' })];
    expect(filterRequests(requests, { type: 'stylesheet' }, redact).map((request) => request.id)).toEqual(['r6']);
    expect(filterRequests(requests, { type: 'fetch' }, redact).map((request) => request.id)).toEqual(['r7']);
    expect(requestLine(requests[0]!, redact)).toContain('stylesheet');
  });
});
