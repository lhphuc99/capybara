import { describe, expect, it } from 'vitest';
import { mockFileName, readMockFile, writeMockFile, type MockRule } from '../src/index.js';

const rule = (extra: Partial<MockRule>): MockRule => ({ id: 'm1', enabled: true, match: { kind: 'exact', url: '/api/cart' }, action: 'respond', status: 200, by: 'ui', at: 1, ...extra });

describe('a file of mocks', () => {
  it('reads as people would write it, with JSON as JSON', () => {
    const text = writeMockFile([rule({ match: { kind: 'exact', url: '/api/cart', method: ['GET'] }, body: '{"items":[]}', used: 2, times: 3 })], 'Shop');
    expect(JSON.parse(text)).toEqual({ capybaraMocks: 1, app: 'Shop', rules: [{ url: '/api/cart', method: 'GET', action: 'respond', status: 200, json: { items: [] }, times: 3 }] });
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('gives back every rule as it was', () => {
    const rules = [
      rule({ body: '{"items":[]}', headers: { 'x-a': '1' }, statusText: 'Fine', note: 'Empty' }),
      // None of these comes out of JSON the same, so they stay text.
      rule({ body: '{"id": 12345678901234567890}' }),
      rule({ body: '{ "a": 1 }' }),
      rule({ body: 'not json' }),
      rule({ body: '' }),
      rule({ match: { kind: 'glob', url: '/api/*', method: ['GET', 'POST'] }, action: 'delay', status: undefined, delayMs: 2_000 }),
      rule({ match: { kind: 'contains', url: 'ads' }, action: 'block', status: undefined, enabled: false }),
    ];
    const read = readMockFile(writeMockFile(rules));
    expect(read).toEqual({ ok: true, rules: rules.map(({ id: _, at: _at, by: _by, enabled, status, ...rest }) => ({ ...rest, ...(status !== undefined && { status }), ...(!enabled && { enabled })})) });
  });

  it('takes one written by hand, with the least said', () => {
    expect(readMockFile('\ufeff{"capybaraMocks": 1, "rules": [{"url": "/api/count", "json": 3}, {"url": "/x", "action": "fail", "method": "post"}]}')).toEqual({
      ok: true,
      rules: [
        { match: { kind: 'exact', url: '/api/count' }, action: 'respond', status: 200, body: '3', headers: { 'content-type': 'application/json' } },
        { match: { kind: 'exact', url: '/x', method: ['POST'] }, action: 'fail' },
      ],
    });
  });

  it.each([
    ['{', 'not JSON'],
    ['[]', 'not a file of Capybara mocks'],
    ['{"log":{"entries":[]}}', 'not a file of Capybara mocks'],
    ['{"capybaraMocks":2,"rules":[]}', 'newer Capybara'],
    ['{"capybaraMocks":1,"rules":[{"url":"/a"},{"url":"/b","status":99}]}', 'Rule 2 (/b): The status'],
    ['{"capybaraMocks":1,"rules":[{"url":"/a","json":1,"body":"1"}]}', 'both json and body'],
    ['{"capybaraMocks":1,"rules":[{"action":"fail"}]}', 'Rule 1: Give the URL'],
    ['{"capybaraMocks":1,"rules":["x"]}', 'Rule 1 is not an object'],
  ])('says what is wrong with %s', (text, why) => {
    expect(readMockFile(text)).toEqual({ ok: false, error: expect.stringContaining(why) });
  });

  it('is named after the app', () => {
    expect([mockFileName('My Shop (dev)'), mockFileName('Tiệm Bánh'), mockFileName('店')]).toEqual(['my-shop-dev.mocks.json', 'tiem-banh.mocks.json', 'capybara.mocks.json']);
  });
});
