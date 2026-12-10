import type { CapybaraEvent } from '@capybara-devtools/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChromeStorage, webStorageCommand } from '../src/chrome-storage.js';

const DAY = 86_400;

function storage({ cookiesOnly = false, cookies = [] as Array<Record<string, unknown>>, evaluate }: { cookiesOnly?: boolean; cookies?: Array<Record<string, unknown>>; evaluate?: (expression: string) => unknown } = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const events: Array<Pick<CapybaraEvent, 'kind' | 'payload'>> = [];
  let jar = cookies.map((cookie) => ({ path: '/', expires: -1, httpOnly: false, secure: false, session: true, ...cookie }) as Record<string, unknown>);
  const relay = new ChromeStorage({
    frameId: 'F1',
    pageUrl: () => 'http://localhost:5173/cart',
    cookiesOnly,
    emit: (kind, payload) => events.push({ kind, payload } as never),
    call: async <T,>(method: string, params: any): Promise<T> => {
      calls.push({ method, params });
      switch (method) {
        case 'Network.getCookies':
          return { cookies: jar } as T;
        case 'Network.deleteCookies':
          jar = jar.filter((cookie) => !(cookie.name === params.name && cookie.domain === params.domain && cookie.path === params.path));
          return {} as T;
        case 'Network.setCookie':
          return { success: true } as T;
        case 'Page.createIsolatedWorld':
          return { executionContextId: 77 } as T;
        case 'Storage.getStorageKeyForFrame':
          return { storageKey: 'http://localhost:5173/' } as T;
        case 'Runtime.evaluate':
          return { result: { value: evaluate?.(params.expression) ?? null } } as T;
      }
      return {} as T;
    },
  });
  return { relay, calls, events, of: (method: string) => calls.filter((call) => call.method === method) };
}

const local = { local: true };
const remote = { local: false };

afterEach(() => {
  vi.useRealTimers();
});

describe('cookies read through Chrome', () => {
  const session = { name: 'session', value: 's%3Ak7', domain: 'localhost', httpOnly: true, sameSite: 'Lax' };
  const theme = { name: 'theme', value: 'dark', domain: 'localhost', expires: Date.now() / 1000 + 29 * DAY, session: false, sameSite: 'Lax' };
  const chat = { name: 'yz_chat', value: 'v2', domain: '.chat.yuzu.example', secure: true, sameSite: 'None', partitionKey: { topLevelSite: 'http://localhost', hasCrossSiteAncestor: false } };

  it('lists every cookie of the page with its attributes, HttpOnly ones hidden from MCP', async () => {
    const { relay } = storage({ cookiesOnly: true, cookies: [theme, session, chat] });
    expect(await relay.command('list', undefined, remote)).toMatchObject([{ id: 'cookies', valueColumn: true, refresh: 2_000 }]);
    const { entries, total } = (await relay.command('entries', { adapter: 'cookies' }, remote)) as { entries: any[]; total: number };
    expect(total).toBe(3);
    expect(entries.map((entry) => [entry.keyLabel, entry.meta.expiresIn, entry.meta.flags, entry.secret])).toEqual([
      ['session', 'Session', 'HttpOnly · Lax', true],
      ['theme', 'in 29 days', 'Lax', undefined],
      ['yz_chat', 'Session', 'Secure · None · Partitioned', undefined],
    ]);
    expect(JSON.parse(entries[2].key)).toEqual(['yz_chat', '.chat.yuzu.example', '/', 'http://localhost']);
    expect(await relay.command('get', { adapter: 'cookies', key: entries[1].key }, remote)).toMatchObject({ value: 'dark', meta: { domain: 'localhost', expires: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) } });
  });

  it('changes cookies for viewers on this computer only, as the browser keeps them, and clears the page’s own one by one', async () => {
    const { relay, of } = storage({ cookies: [session, theme] });
    const key = JSON.stringify(['session', 'localhost', '/', '']);
    await expect(relay.command('set', { adapter: 'cookies', key, value: 'x' }, remote)).rejects.toThrow('Only the computer Capybara runs on can change cookies');
    await expect(relay.command('clear', { adapter: 'cookies' }, remote)).rejects.toThrow();
    expect(await relay.command('set', { adapter: 'cookies', key, value: 'new', meta: { sameSite: 'Strict', secure: true } }, local)).toBeNull();
    // A host-only cookie is set through its host's URL, keeping HttpOnly.
    expect(of('Network.setCookie')[0]!.params).toEqual({ name: 'session', value: 'new', url: 'https://localhost/', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
    // Another path is another cookie: the old one goes, and the viewer learns the new key.
    expect(await relay.command('set', { adapter: 'cookies', key, value: 'new', meta: { path: '/api' } }, local)).toEqual({ key: JSON.stringify(['session', 'localhost', '/api', '']) });
    expect(of('Network.deleteCookies')[0]!.params).toEqual({ name: 'session', domain: 'localhost', path: '/' });
    await relay.command('set', { adapter: 'cookies', key: 'promo', value: '1' }, local);
    expect(of('Network.setCookie').at(-1)!.params).toEqual({ name: 'promo', value: '1', url: 'http://localhost/', path: '/', secure: false, httpOnly: false });
    await expect(relay.command('set', { adapter: 'cookies', key: JSON.stringify(['theme', 'localhost', '/', '']), value: 'x', meta: { expires: 'soon' } }, local)).rejects.toThrow('Not a date: soon');
    await relay.command('clear', { adapter: 'cookies' }, local);
    expect(of('Network.deleteCookies').map((call) => call.params.name)).toEqual(['session', 'theme']);
    expect(of('Network.clearBrowserCookies')).toEqual([]);
    expect(of('Storage.clearCookies')).toEqual([]);
  });

  it('answers only for cookies beside a page’s SDK', async () => {
    const { relay } = storage({ cookiesOnly: true });
    expect((await relay.command('list', undefined, local)) as unknown[]).toHaveLength(1);
    await expect(relay.command('entries', { adapter: 'localStorage' }, local)).rejects.toThrow('Unknown storage "localStorage"');
  });
});

describe('the stores of a page without the SDK', () => {
  it('runs the SDK’s readers in a world of its own in the page, made once', async () => {
    const { relay, of } = storage({
      evaluate: (expression) => {
        if (expression === 'isSecureContext') return true;
        if (expression.includes('"databases"')) return [{ name: 'shop', version: 3, stores: [{ name: 'cart', keyPath: 'id', autoIncrement: false, indexes: ['by-sku'] }] }];
        if (expression.includes('"caches"')) return ['assets-v4'];
        return { entries: [], total: 0 };
      },
    });
    const list = (await relay.command('list', undefined, remote)) as Array<{ id: string; group?: string; note?: string }>;
    expect(list.map((adapter) => adapter.id)).toEqual(['localStorage', 'sessionStorage', 'cookies', 'idb:["shop","cart"]', 'cache:assets-v4', 'serviceWorkers']);
    expect(list[3]).toMatchObject({ group: 'IndexedDB · shop', note: 'version 3 · key path id · indexes by-sku' });
    await relay.command('entries', { adapter: 'idb:["shop","cart"]', limit: 50 }, remote);
    await relay.command('entries', { adapter: 'localStorage' }, remote);
    expect(of('Page.createIsolatedWorld')).toEqual([{ method: 'Page.createIsolatedWorld', params: { frameId: 'F1', worldName: 'capybara' } }]);
    const runs = of('Runtime.evaluate');
    expect(runs.every((call) => call.params.contextId === 77)).toBe(true);
    const read = runs.find((call) => call.params.expression.includes('inspectIndexedDb("entries"'))!.params.expression;
    expect(read).toContain('const inspectIndexedDb = ');
    expect(read).toContain('"store":"cart"');
    expect(read).toContain('"limit":50');
  });

  it('tells of the page’s writes, once for a burst, and not of other origins’', async () => {
    vi.useFakeTimers();
    const { relay, events } = storage();
    await relay.watch();
    const area = { storageKey: 'http://localhost:5173/', isLocalStorage: true };
    relay.onEvent('DOMStorage.domStorageItemAdded', { storageId: area, key: 'cart', newValue: '1' });
    relay.onEvent('DOMStorage.domStorageItemUpdated', { storageId: area, key: 'cart', newValue: '2' });
    relay.onEvent('DOMStorage.domStorageItemsCleared', { storageId: { ...area, storageKey: 'http://other.test/' } });
    for (let i = 0; i < 100; i++) relay.onEvent('Storage.indexedDBContentUpdated', { storageKey: 'http://localhost:5173/', databaseName: 'shop', objectStoreName: 'cart' });
    relay.onEvent('Storage.cacheStorageContentUpdated', { storageKey: 'http://localhost:5173/', cacheName: 'assets-v4' });
    await vi.advanceTimersByTimeAsync(300);
    expect(events.map((event) => event.payload)).toEqual([
      { adapter: 'localStorage', op: 'set', key: 'cart' },
      { adapter: 'idb:["shop","cart"]', op: 'unknown' },
      { adapter: 'cache:assets-v4', op: 'unknown' },
    ]);
  });

  it('reads and writes Local and Session Storage as the SDK’s adapter does', () => {
    const items = new Map([
      ['b', 'x'.repeat(30)],
      ['a', '1'],
    ]);
    const fake = {
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
      clear: () => items.clear(),
    };
    (globalThis as Record<string, unknown>).sessionStorage = fake;
    try {
      const limits = { keys: 10, preview: 20, value: 100 };
      expect(webStorageCommand('sessionStorage', 'entries', {}, limits)).toEqual({
        entries: [
          { key: 'a', value: '1', size: 1, truncated: false },
          { key: 'b', value: 'x'.repeat(20), size: 30, truncated: true },
        ],
        total: 2,
      });
      webStorageCommand('sessionStorage', 'set', { key: 'c', value: '3' }, limits);
      expect(webStorageCommand('sessionStorage', 'get', { key: 'c' }, limits)).toEqual({ key: 'c', value: '3', size: 1, truncated: false });
      webStorageCommand('sessionStorage', 'clear', {}, limits);
      expect(items.size).toBe(0);
    } finally {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    }
  });
});
