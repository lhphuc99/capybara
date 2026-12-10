import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serialize } from '@capybara-devtools/core';
import { cacheStorageProvider, indexedDbProvider, serviceWorkerProvider, type ReaderTools } from '../src/storage-providers.js';

const tools: ReaderTools = { limits: { preview: 2_000, value: 1_000_000, body: 131_072 }, serialize: (value) => serialize(value) };

function createShop(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('shop', 2);
    request.onupgradeneeded = () => {
      const products = request.result.createObjectStore('products', { keyPath: 'id', autoIncrement: true });
      products.createIndex('byName', 'name');
      products.put({ id: 1, name: 'Tea' });
      request.result.createObjectStore('settings').put({ dark: true }, 'theme');
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});
afterEach(() => vi.unstubAllGlobals());

describe('indexedDbProvider', () => {
  it('lists each object store under its database, with how it is keyed', async () => {
    await createShop();
    const adapters = await indexedDbProvider({}, tools).adapters();
    expect(adapters.map((a) => [a.id, a.label, a.group, a.note])).toEqual([
      ['idb:["shop","products"]', 'products', 'IndexedDB · shop', 'version 2 · key path id · auto increment · indexes byName'],
      ['idb:["shop","settings"]', 'settings', 'IndexedDB · shop', 'version 2 · keys kept apart from values'],
    ]);
    expect(adapters[0]).toMatchObject({ fixedKeys: true, drop: { label: 'Delete database' } });
  });

  it('reads, sets and removes records through a store, and deletes its database', async () => {
    await createShop();
    const [products, settings] = await indexedDbProvider({}, tools).adapters();
    expect(await products!.page!(undefined, 10)).toMatchObject({ total: 1, entries: [{ key: 'n:1', keyLabel: '1', value: '{"id":1,"name":"Tea"}' }] });
    await settings!.set!('s:theme', '{"dark":false}');
    expect(await settings!.get('s:theme')).toBe('{"dark":false}');
    expect(await settings!.keys()).toEqual(['s:theme']);
    await settings!.remove!('s:theme');
    expect(await settings!.entry!('s:theme')).toBeNull();
    await products!.drop!.run();
    expect(await indexedDbProvider({}, tools).adapters()).toEqual([]);
  });

  it('reads the databases it is told of where the browser cannot list them, and says to name them otherwise', async () => {
    await createShop();
    Object.defineProperty(indexedDB, 'databases', { value: undefined });
    expect((await indexedDbProvider({}, tools).adapters()).map((a) => [a.label, a.note])).toEqual([
      ['IndexedDB', "This browser does not list its databases: name them, as init({ storage: { indexedDB: { names: ['my-db'] } } })."],
    ]);
    expect((await indexedDbProvider({ names: ['shop', 'gone'] }, tools).adapters()).map((a) => [a.label, a.group, a.note])).toEqual([
      ['gone', 'IndexedDB · gone', 'There is no database gone'],
      ['products', 'IndexedDB · shop', 'version 2 · key path id · auto increment · indexes byName'],
      ['settings', 'IndexedDB · shop', 'version 2 · keys kept apart from values'],
    ]);
  });
});

describe('cacheStorageProvider and serviceWorkerProvider', () => {
  it('list nothing where the page has no Cache Storage or service workers, and say why outside a secure context', async () => {
    vi.stubGlobal('caches', undefined);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('isSecureContext', true);
    expect(await cacheStorageProvider(tools).adapters()).toEqual([]);
    expect(await serviceWorkerProvider(tools).adapters()).toEqual([]);
    vi.stubGlobal('isSecureContext', false);
    expect((await cacheStorageProvider(tools).adapters()).map((a) => [a.label, a.note])).toEqual([
      ['Cache Storage', 'This page is not a secure context (https, or localhost), so the browser gives it no Cache Storage and no service workers.'],
    ]);
  });

  it('list each cache under Cache Storage, and the service workers as one store, with their columns and what removing does', async () => {
    const cache = { keys: async () => [new Request('https://shop.test/')], match: async () => new Response('ok'), delete: async () => true };
    vi.stubGlobal('caches', { keys: async () => ['app-v1'], has: async () => true, open: async () => cache, delete: async () => true });
    const registration = { scope: 'https://shop.test/', updateViaCache: 'imports', active: { scriptURL: 'https://shop.test/sw.js', state: 'activated' }, waiting: null, installing: null };
    vi.stubGlobal('navigator', { serviceWorker: { controller: null, getRegistrations: async () => [registration] } });
    const [caches] = await cacheStorageProvider(tools).adapters();
    expect(caches).toMatchObject({ id: 'cache:app-v1', label: 'app-v1', group: 'Cache Storage', removeAction: { label: 'Remove' }, drop: { label: 'Delete cache' } });
    expect(caches!.columns!.map((c) => c.id)).toEqual(['status', 'type']);
    expect(await caches!.keys()).toEqual(['GET https://shop.test/']);
    expect(caches!.set).toBeUndefined();
    const [workers] = await serviceWorkerProvider(tools).adapters();
    expect(workers).toMatchObject({ id: 'serviceWorkers', label: 'Service workers', removeAction: { label: 'Unregister' } });
    expect(await workers!.keys()).toEqual(['https://shop.test/']);
    expect(JSON.parse((await workers!.get('https://shop.test/')) as string)).toMatchObject({ scope: 'https://shop.test/', controlsThisPage: false });
  });
});
