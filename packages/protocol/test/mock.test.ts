import { describe, expect, it } from 'vitest';
import { applySessionEvents, emptySessionModel, matchesEverything, matchesUrl, matchRule, mockHeaders, mockRules, ruleSummary, validateRule, type CapybaraEvent, type MockMatch, type MockRule } from '../src/index.js';

const rule = (extra: Partial<MockRule> = {}): MockRule => ({ id: 'm1', enabled: true, match: { kind: 'contains', url: '/api/cart' }, action: 'respond', status: 500, by: 'ui', at: 1, ...extra });
const errorOf = (value: unknown) => {
  const checked = validateRule(value);
  return checked.ok ? undefined : checked.error;
};
const kept = (value: unknown) => {
  const checked = validateRule(value);
  if (!checked.ok) throw new Error(checked.error);
  return checked.rule;
};
const match = { kind: 'contains', url: '/api' };

describe('checking a rule', () => {
  it('keeps what it knows, in one form', () => {
    expect(kept({ match: { kind: 'exact', url: ' /api/cart ', method: ['post', 'POST'] }, action: 'respond', headers: { 'X-A': '1' }, body: '[]', times: 2, evil: 1 })).toEqual({
      match: { kind: 'exact', url: '/api/cart', method: ['POST'] },
      action: 'respond',
      status: 200,
      headers: { 'X-A': '1' },
      body: '[]',
      times: 2,
    });
    // An answer is for those who answer: the rest of the draft is left out.
    expect(kept({ match, action: 'fail', status: 500, body: 'x' })).toEqual({ match, action: 'fail' });
    expect(kept({ match, action: 'respond', status: 204, body: 'x' })).toEqual({ match, action: 'respond', status: 204 });
  });

  it('refuses what would throw in the app, with why', () => {
    expect(errorOf({ match, action: 'respond', status: 99 })).toContain('200 to 599');
    expect(errorOf({ match, action: 'respond', status: 600 })).toContain('200 to 599');
    expect(errorOf({ match, action: 'respond', headers: { 'bad name': '1' } })).toContain('"bad name"');
    expect(errorOf({ match, action: 'respond', headers: { 'X-A': 'a\r\nSet-Cookie: b' } })).toContain('X-A');
    expect(errorOf({ match, action: 'respond', statusText: 'bon\u0100' })).toContain('status text');
    expect(errorOf({ match, action: 'respond', body: 'x'.repeat(128 * 1024 + 1) })).toContain('128 KB');
    expect(errorOf({ match, action: 'modify' })).toContain('what to change');
    expect(errorOf({ match, action: 'delay' })).toContain('how long');
    expect(errorOf({ match, action: 'delay', delayMs: 60_001 })).toContain('60000');
    expect(errorOf({ match, action: 'fail', times: 0 })).toContain('times');
    expect(errorOf({ match: { kind: 'regex', url: 'a' }, action: 'fail' })).toContain('match.kind');
    expect(errorOf({ match: { kind: 'contains', url: ' ' }, action: 'fail' })).toContain('URL');
    expect(errorOf(null)).toBe('A rule is an object');
  });
});

describe('matching', () => {
  const on = (kind: MockMatch['kind'], url: string, target: string) => matchesUrl({ kind, url }, target);

  it('looks for a part, all of it, or a pattern', () => {
    expect(on('contains', 'api/users', 'https://a.test/api/users/2?x=1')).toBe(true);
    expect(on('contains', 'api/users', 'https://a.test/api/cart')).toBe(false);
    // Without an origin or a query in the rule, those of the request do not count.
    expect(on('exact', '/api/users', 'https://a.test/api/users?page=2#top')).toBe(true);
    expect(on('exact', '/api/users', 'https://a.test/api/users/2')).toBe(false);
    expect(on('exact', '/api/users?page=1', 'https://a.test/api/users?page=2')).toBe(false);
    expect(on('exact', 'https://a.test/api/users', 'https://b.test/api/users')).toBe(false);
    expect(on('exact', '/', 'https://a.test')).toBe(true);
    expect(on('glob', '/api/*/items', 'https://a.test/api/cart/7/items?q=1')).toBe(true);
    expect(on('glob', '/api/*/items', 'https://a.test/api/items')).toBe(false);
    expect(on('glob', '*.png', 'https://a.test/i/a.png?v=3')).toBe(true);
    expect(on('glob', 'https://*.test/*', 'https://a.test/x')).toBe(true);
    // The parts may not share characters.
    expect(on('glob', '/aba*ba', 'https://a.test/aba')).toBe(false);
  });

  it('takes the first that is on and for the method', () => {
    const rules = [rule({ id: 'off', enabled: false }), rule({ id: 'post', match: { kind: 'contains', url: '/api', method: ['POST'] } }), rule({ id: 'any' })];
    expect(matchRule(rules, { url: 'http://a/api/cart', method: 'post' })?.id).toBe('post');
    expect(matchRule(rules, { url: 'http://a/api/cart', method: 'GET' })?.id).toBe('any');
    expect(matchRule(rules, { url: 'http://a/other', method: 'GET' })).toBeUndefined();
  });

  it('tells a rule for everything', () => {
    for (const url of ['*', '*://*', 'https://*', '*/*']) expect(matchesEverything({ kind: 'glob', url })).toBe(true);
    for (const url of ['/', 'http', 'https://'] as const) expect(matchesEverything({ kind: 'contains', url })).toBe(url !== 'http');
    expect(matchesEverything({ kind: 'glob', url: '*/api/*' })).toBe(false);
  });
});

describe('the rules of a page', () => {
  const cart = { url: 'http://a/api/cart', method: 'GET' };

  it('counts the uses itself, ahead of the server', () => {
    const rules = mockRules();
    expect(rules.active()).toBe(false);
    rules.set({ rules: [rule({ times: 2 }), rule({ id: 'm2', status: 404 })] });
    expect([1, 2, 3].map(() => rules.take(cart)?.id)).toEqual(['m1', 'm1', 'm2']);
    // The server has counted one so far: that gives nothing back.
    rules.set({ rules: [rule({ times: 2, used: 1 })] });
    expect(rules.take(cart)).toBeUndefined();
    expect(rules.active()).toBe(false);
    // Turned on again, it starts over.
    rules.set({ rules: [rule({ times: 2, at: 2 })] });
    expect(rules.take(cart)?.id).toBe('m1');
  });

  it('has none while all are off', () => {
    const rules = mockRules();
    rules.set({ rules: [rule()], off: true });
    expect([rules.active(), rules.take(cart)]).toEqual([false, undefined]);
  });
});

describe('a rule in words', () => {
  it('says what it is for and what it does', () => {
    expect(ruleSummary(rule({ match: { kind: 'contains', url: '/api/cart', method: ['POST'] } }))).toBe('POST /api/cart → 500');
    expect(ruleSummary(rule({ action: 'delay', delayMs: 2_000, status: undefined }))).toBe('/api/cart +2 s');
    expect(ruleSummary(rule({ action: 'modify', body: '[]', delayMs: 250 }))).toBe('/api/cart → status 500, body changed, +250 ms');
    expect(ruleSummary(rule({ action: 'block' }))).toBe('/api/cart blocked');
  });

  it('tells the type of a body that has none', () => {
    expect(mockHeaders({ body: '{"a":1}' })).toEqual({ 'content-type': 'application/json' });
    expect(mockHeaders({ body: '{oops' })).toEqual({ 'content-type': 'text/plain;charset=UTF-8' });
    expect(mockHeaders({ body: '{}', headers: { 'Content-Type': 'text/csv' } })).toEqual({ 'Content-Type': 'text/csv' });
  });
});

it('a mocked request says so from the moment the rule holds it', () => {
  const events = [
    { seq: 1, ts: 1, kind: 'network.request', payload: { id: 'r', initiator: 'fetch', method: 'GET', url: 'http://a/api/cart', headers: {} } },
    { seq: 2, ts: 1, kind: 'network.mock', payload: { id: 'r', rule: 'm1', action: 'delay', label: '/api/cart +2 s' } },
  ] as CapybaraEvent[];
  expect(applySessionEvents(emptySessionModel(), events).network[0]).toMatchObject({ state: 'pending', mock: { rule: 'm1', action: 'delay', label: '/api/cart +2 s' } });
});
