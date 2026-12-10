import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectCaches, inspectIndexedDb, inspectServiceWorkers, serialize } from '../src/index.js';

const limits = { preview: 2_000, value: 1_000_000, body: 128 * 1024 };
const idb = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
  inspectIndexedDb(method, { limits, ...params }, (value, size) => serialize(value, size === 'preview' ? { maxDepth: 3, maxNodes: 50 } : undefined));

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** The app's database: products keyed in-line, events keyed out of line, pairs keyed by two fields. */
function openShop(version = 3, upgrade?: (db: IDBDatabase, tx: IDBTransaction) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('shop', version);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (event.oldVersion === 0) {
        db.createObjectStore('products', { keyPath: 'id', autoIncrement: true }).createIndex('byName', 'name');
        db.createObjectStore('events');
        db.createObjectStore('pairs', { keyPath: ['a', 'b'] });
      }
      upgrade?.(db, request.transaction as IDBTransaction);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function put(store: string, records: Array<[unknown, IDBValidKey?]>): Promise<void> {
  const db = await openShop();
  const tx = db.transaction(store, 'readwrite');
  for (const [value, key] of records) tx.objectStore(store).put(value, key);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

async function read(store: string, key: IDBValidKey): Promise<unknown> {
  const db = await openShop();
  const value = await done(db.transaction(store).objectStore(store).get(key));
  db.close();
  return value;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

describe('inspectIndexedDb', () => {
  it('lists databases with their stores, and creates none it is asked for', async () => {
    (await openShop()).close();
    expect(await idb('databases', { names: ['gone'] })).toEqual([
      { name: 'gone', stores: [], error: 'There is no database gone' },
      {
        name: 'shop',
        version: 3,
        stores: [
          { name: 'events', keyPath: null, autoIncrement: false, indexes: [] },
          { name: 'pairs', keyPath: ['a', 'b'], autoIncrement: false, indexes: [] },
          { name: 'products', keyPath: 'id', autoIncrement: true, indexes: ['byName'] },
        ],
      },
    ]);
    expect((await indexedDB.databases()).map((db) => db.name)).toEqual(['shop']);
  });

  it('keeps the type of each key, and reads and removes a record by it', async () => {
    const day = new Date('2026-12-09T10:00:00.000Z');
    await put('events', [
      ['number', 42],
      ['string', 'abc'],
      ['date', day],
      ['array', [1, 'x']],
      ['binary', new Uint8Array([1, 2, 255])],
    ]);
    const { entries, total } = await idb('entries', { db: 'shop', store: 'events', limit: 100 });
    expect(total).toBe(5);
    expect(entries.map((entry: any) => [entry.key, entry.keyLabel, entry.value])).toEqual([
      ['n:42', '42', '"number"'],
      ['d:2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z', '"date"'],
      ['s:abc', 'abc', '"string"'],
      ['b:AQL/', '<3 bytes>', '"binary"'],
      ['a:["n:1","s:x"]', '[1, "x"]', '"array"'],
    ]);
    for (const entry of entries) expect((await idb('get', { db: 'shop', store: 'events', key: entry.key })).value).toBe(entry.value);
    await idb('remove', { db: 'shop', store: 'events', key: 'd:2026-12-09T10:00:00.000Z' });
    expect(await read('events', day)).toBeUndefined();
    expect(await idb('get', { db: 'shop', store: 'events', key: 'd:2026-12-09T10:00:00.000Z' })).toBeNull();
  });

  it('shows a value JSON keeps as JSON, and one it would change serialized and read-only', async () => {
    await put('products', [
      [{ id: 1, name: 'Tea', price: 12.5, tags: ['green'] }],
      [{ id: 2, name: 'Box', made: new Date('2026-01-02T00:00:00.000Z'), sizes: new Map([['s', 1]]), raw: new Uint8Array(4) }],
    ]);
    const { entries } = await idb('entries', { db: 'shop', store: 'products', limit: 10 });
    expect(entries[0]).toEqual({ key: 'n:1', keyLabel: '1', value: '{"id":1,"name":"Tea","price":12.5,"tags":["green"]}', size: 51, truncated: false });
    expect(entries[1]).toMatchObject({ key: 'n:2', readOnly: true, serialized: true });
    expect(JSON.parse(entries[1].value)).toMatchObject({
      id: 2,
      made: { $t: 'date', v: '2026-01-02T00:00:00.000Z' },
      sizes: { $t: 'map', size: 1 },
      raw: { $t: 'binary', name: 'Uint8Array', size: 4 },
    });
  });

  it('pages through a store after the last key shown, with its total', async () => {
    await put(
      'events',
      Array.from({ length: 250 }, (_, i) => [{ i }, i] as [unknown, IDBValidKey]),
    );
    const first = await idb('entries', { db: 'shop', store: 'events', limit: 100 });
    expect([first.entries.length, first.total, first.next]).toEqual([100, 250, 'n:99']);
    const second = await idb('entries', { db: 'shop', store: 'events', limit: 100, after: first.next });
    expect([second.entries[0].key, second.next]).toEqual(['n:100', 'n:199']);
    const last = await idb('entries', { db: 'shop', store: 'events', limit: 100, after: second.next });
    expect([last.entries.length, last.next]).toEqual([50, undefined]);
    expect(await idb('entries', { db: 'shop', store: 'events', limit: 0 })).toEqual({ entries: [], total: 250 });
  });

  it('sets a JSON value, and keeps a key that is part of the value', async () => {
    await put('products', [[{ id: 1, name: 'Tea' }]]);
    await put('pairs', [[{ a: 1, b: 'x', n: 0 }]]);
    await idb('set', { db: 'shop', store: 'events', key: 's:flag', value: '{"on":true}' });
    expect(await read('events', 'flag')).toEqual({ on: true });
    await idb('set', { db: 'shop', store: 'products', key: 'n:1', value: '{"id":1,"name":"Green tea"}' });
    expect(await read('products', 1)).toEqual({ id: 1, name: 'Green tea' });
    await idb('set', { db: 'shop', store: 'pairs', key: 'a:["n:1","s:x"]', value: '{"a":1,"b":"x","n":5}' });
    expect(await read('pairs', [1, 'x'])).toEqual({ a: 1, b: 'x', n: 5 });
    await expect(idb('set', { db: 'shop', store: 'products', key: 'n:1', value: '{"id":2,"name":"Moved"}' })).rejects.toThrow(
      'The key is part of the value (key path "id"): keep it as 1',
    );
    await expect(idb('set', { db: 'shop', store: 'products', key: 'n:1', value: 'not json' })).rejects.toThrow('IndexedDB values are set as JSON');
    expect(await read('products', 2)).toBeUndefined();
  });

  it('clears a store, deletes a database, and says when the app keeps it open', async () => {
    await put('events', [['a', 1]]);
    await idb('clear', { db: 'shop', store: 'events' });
    expect((await idb('entries', { db: 'shop', store: 'events', limit: 10 })).total).toBe(0);

    const held = await openShop();
    // An app that does not let go when asked to.
    held.onversionchange = null;
    await expect(idb('drop', { db: 'shop' })).rejects.toThrow('The app has shop open');
    held.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await indexedDB.databases()).map((db) => db.name)).toEqual([]);

    (await openShop()).close();
    await idb('drop', { db: 'shop' });
    expect(await indexedDB.databases()).toEqual([]);
  });

  it('closes its connection after each call, so the app upgrades at once', async () => {
    (await openShop()).close();
    await idb('entries', { db: 'shop', store: 'events', limit: 10 });
    let blocked = false;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('shop', 4);
      request.onblocked = () => {
        blocked = true;
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    expect(blocked).toBe(false);
  });

  it('gives up after 2 s on a database the app is upgrading', async () => {
    await put('events', [['a', 1]]);
    const upgrading = openShop(4, (_db, tx) => {
      // The app's upgrade keeps its transaction busy for 2.5 s.
      const until = Date.now() + 2_500;
      const keepBusy = () => {
        if (Date.now() < until) tx.objectStore('events').get(1).onsuccess = keepBusy;
      };
      keepBusy();
    });
    const started = Date.now();
    await expect(idb('entries', { db: 'shop', store: 'events', limit: 10 })).rejects.toThrow('shop did not open within 2 s: the app may be upgrading it');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    (await upgrading).close();
  }, 8_000);
});

/** A Cache Storage as far as the reader uses it. */
function fakeCaches(contents: Record<string, Array<[Request, Response]>>) {
  const stores = new Map(
    Object.entries(contents).map(([name, entries]) => [
      name,
      {
        entries,
        keys: async () => entries.map(([request]) => request),
        match: async (request: Request) => entries.find(([one]) => one.url === request.url && one.method === request.method)?.[1].clone(),
        delete: async (request: Request) => {
          const at = entries.findIndex(([one]) => one === request);
          if (at >= 0) entries.splice(at, 1);
          return at >= 0;
        },
      },
    ]),
  );
  return {
    stores,
    keys: async () => [...stores.keys()],
    has: async (name: string) => stores.has(name),
    open: async (name: string) => stores.get(name),
    delete: async (name: string) => stores.delete(name),
  };
}

describe('inspectCaches', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists a cache a page at a time, keyed by method and URL, with status, type and size', async () => {
    const caches = fakeCaches({
      'app-v1': [
        [new Request('https://shop.test/'), new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })],
        [new Request('https://shop.test/logo.png'), new Response(new Uint8Array(1_234), { headers: { 'content-type': 'image/png', 'content-length': '1234' } })],
        [new Request('https://shop.test/api/me'), new Response('{"name":"Ada"}', { status: 201, headers: { 'content-type': 'application/json' } })],
      ],
    });
    vi.stubGlobal('caches', caches);
    expect(await inspectCaches('caches', { limits })).toEqual(['app-v1']);
    const first = (await inspectCaches('entries', { cache: 'app-v1', limit: 2, limits })) as any;
    expect(first.entries.map((entry: any) => [entry.key, entry.meta, entry.size])).toEqual([
      ['GET https://shop.test/', { status: 200, type: 'text/html' }, 15],
      ['GET https://shop.test/logo.png', { status: 200, type: 'image/png' }, 1_234],
    ]);
    expect([first.total, first.next]).toEqual([3, 'GET https://shop.test/logo.png']);
    const second = (await inspectCaches('entries', { cache: 'app-v1', limit: 2, after: first.next, limits })) as any;
    expect([second.entries.map((entry: any) => entry.key), second.next]).toEqual([['GET https://shop.test/api/me'], undefined]);
  });

  it('reads a text body, says only the type and size of another, and cuts a long one', async () => {
    vi.stubGlobal(
      'caches',
      fakeCaches({
        v: [
          [new Request('https://shop.test/api/me'), new Response('{"name":"Ada"}', { headers: { 'content-type': 'application/json' } })],
          [new Request('https://shop.test/logo.png'), new Response(new Uint8Array(10), { headers: { 'content-type': 'image/png' } })],
          [new Request('https://shop.test/app.js'), new Response('x'.repeat(200_000), { headers: { 'content-type': 'text/javascript' } })],
        ],
      }),
    );
    const json = (await inspectCaches('get', { cache: 'v', key: 'GET https://shop.test/api/me', limits })) as any;
    expect(JSON.parse(json.value)).toEqual({ status: 200, statusText: '', headers: { 'content-type': 'application/json' }, body: { name: 'Ada' } });
    expect(json).toMatchObject({ readOnly: true, size: 14 });
    const image = (await inspectCaches('get', { cache: 'v', key: 'GET https://shop.test/logo.png', limits })) as any;
    expect(JSON.parse(image.value).body).toEqual({ type: 'image/png', size: 10 });
    const script = (await inspectCaches('get', { cache: 'v', key: 'GET https://shop.test/app.js', limits })) as any;
    expect(JSON.parse(script.value).body).toHaveLength(128 * 1024 + 1);
    expect(script.size).toBe(200_000);
  });

  it('removes one response so the page no longer finds it, and deletes a whole cache', async () => {
    const caches = fakeCaches({ v: [[new Request('https://shop.test/a'), new Response('a')]], old: [] });
    vi.stubGlobal('caches', caches);
    await inspectCaches('remove', { cache: 'v', key: 'GET https://shop.test/a', limits });
    expect(await caches.stores.get('v')!.match(new Request('https://shop.test/a'))).toBeUndefined();
    await inspectCaches('drop', { cache: 'old', limits });
    expect(await caches.keys()).toEqual(['v']);
    await expect(inspectCaches('get', { cache: 'gone', key: 'GET x', limits })).rejects.toThrow('There is no cache gone');
  });
});

describe('inspectServiceWorkers', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists registrations by scope with the worker that runs, and unregisters one', async () => {
    const unregister = vi.fn(async () => true);
    const active = { scriptURL: 'https://shop.test/sw.js', state: 'activated' };
    const registration = { scope: 'https://shop.test/', updateViaCache: 'imports', active, waiting: null, installing: null, unregister };
    vi.stubGlobal('navigator', { serviceWorker: { controller: active, getRegistrations: async () => [registration] } });
    const listing = (await inspectServiceWorkers('entries', { limits })) as any;
    expect(listing.total).toBe(1);
    expect(listing.entries[0]).toMatchObject({ key: 'https://shop.test/', meta: { script: 'https://shop.test/sw.js', state: 'activated' }, readOnly: true });
    expect(JSON.parse(listing.entries[0].value)).toMatchObject({ scope: 'https://shop.test/', controlsThisPage: true, waiting: null });
    await inspectServiceWorkers('remove', { key: 'https://shop.test/', limits });
    expect(unregister).toHaveBeenCalled();
    await expect(inspectServiceWorkers('remove', { key: 'https://other.test/', limits })).rejects.toThrow('No service worker is registered for https://other.test/');
  });
});
