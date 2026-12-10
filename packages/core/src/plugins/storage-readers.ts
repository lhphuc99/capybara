import type { StorageEntries, StorageEntry } from '@capybara-devtools/protocol';

/*
 * Readers of the page's IndexedDB, Cache Storage and service workers. Each is self-contained: it imports nothing and
 * names nothing outside its own body, so a page without the SDK can be sent its source (`toString()`), as
 * metro-storage.ts does. Limits come in `params`; IndexedDB values go through the caller's `serialize`.
 */

export interface ReaderLimits {
  /** Characters of a value in a listing, and of one read on its own. */
  preview: number;
  value: number;
  /** Characters of a cached response's body. */
  body: number;
}

export interface IdbStoreInfo {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: string[];
}

export interface IdbDatabaseInfo {
  name: string;
  version?: number;
  stores: IdbStoreInfo[];
  /** Why it could not be read. */
  error?: string;
}

export interface IdbParams {
  db?: string;
  store?: string;
  key?: string;
  value?: string;
  after?: string;
  limit?: number;
  /** The databases to read where the browser cannot list them. */
  names?: string[];
  limits: ReaderLimits;
}

/** What an IndexedDB value turns into when JSON would change it: `preview` for a listing, `full` for one read alone. */
export type IdbSerialize = (value: unknown, size: 'preview' | 'full') => unknown;

/**
 * Lists, reads and edits the page's IndexedDB: `databases`, then per object store `entries` (a page of records with the
 * store's `total`), `keys`, `get`, `set` (JSON only), `remove`, `clear`, and `drop` for the whole database. It opens a
 * database for each call and closes it at once, so the app's own upgrades are never held back; it never creates a
 * database or a store, and gives up on one that does not open in 2 s.
 */
export async function inspectIndexedDb(method: string, params: IdbParams, serialize?: IdbSerialize): Promise<unknown> {
  const limits = params.limits;
  const fail = (message: string) => {
    throw new Error(message);
  };
  const requested = <T>(request: IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = (event) => {
        // Handled here: unhandled, it would also abort the transaction.
        event.preventDefault();
        reject(request.error ?? new Error('IndexedDB request failed'));
      };
    });
  const open = (name: string): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error(`${name} did not open within 2 s: the app may be upgrading it`));
      }, 2_000);
      const request = indexedDB.open(name);
      // Opening a name that is gone would create an empty database: aborting the upgrade undoes that.
      request.onupgradeneeded = (event) => {
        if (event.oldVersion === 0) request.transaction?.abort();
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        // Let the app upgrade or delete it while this connection is still open.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = (event) => {
        event.preventDefault();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(request.error?.name === 'AbortError' ? `There is no database ${name}` : String(request.error?.message ?? request.error)));
      };
    });
  const withStore = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> => {
    const dbName = params.db ?? fail('No database given');
    const storeName = params.store ?? fail('No store given');
    const db = await open(dbName);
    try {
      if (!db.objectStoreNames.contains(storeName)) fail(`${dbName} has no store ${storeName}`);
      const tx = db.transaction(storeName, mode);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('The transaction was aborted'));
      });
      // Waited for below, unless `run` throws first.
      done.catch(() => {});
      const result = await run(tx.objectStore(storeName));
      await done;
      return result;
    } finally {
      db.close();
    }
  };

  // Keys keep their type in text: n:42 · s:abc · d:2026-12-09T10:00:00.000Z · b:<base64> · a:["n:1","s:x"].
  const encode = (key: IDBValidKey): string => {
    if (typeof key === 'number') return `n:${key}`;
    if (typeof key === 'string') return `s:${key}`;
    if (key instanceof Date) return `d:${key.toISOString()}`;
    if (Array.isArray(key)) return `a:${JSON.stringify(key.map(encode))}`;
    const view = key instanceof ArrayBuffer ? new Uint8Array(key) : new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
    let text = '';
    for (const byte of view) text += String.fromCharCode(byte);
    return `b:${btoa(text)}`;
  };
  const decode = (text: string): IDBValidKey => {
    const rest = text.slice(2);
    switch (text.slice(0, 2)) {
      case 'n:':
        return Number(rest);
      case 's:':
        return rest;
      case 'd:':
        return new Date(rest);
      case 'a:':
        return (JSON.parse(rest) as string[]).map(decode);
      case 'b:': {
        const raw = atob(rest);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return bytes.buffer;
      }
      default:
        return fail(`Not an IndexedDB key: ${text}`);
    }
  };
  const label = (key: IDBValidKey): string => {
    if (typeof key === 'string') return key;
    if (typeof key === 'number') return String(key);
    if (key instanceof Date) return key.toISOString();
    if (Array.isArray(key)) return `[${key.map((item) => (typeof item === 'string' ? JSON.stringify(item) : label(item))).join(', ')}]`;
    return `<${key.byteLength} bytes>`;
  };
  // JSON gives back exactly this: plain objects and arrays of strings, finite numbers, booleans and null.
  const plain = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
    if (typeof value !== 'object' || depth > 50) return false;
    if (Array.isArray(value)) return Object.keys(value).length === value.length && value.every((item) => plain(item, depth + 1));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.getOwnPropertySymbols(value).length === 0 && Object.values(value).every((item) => plain(item, depth + 1));
  };
  // Roughly what a value takes, binary parts included, which its JSON would not say.
  const bytesOf = (value: unknown, budget: { left: number }): number => {
    if (--budget.left < 0) return 0;
    if (typeof value === 'string') return value.length;
    if (typeof value === 'number' || typeof value === 'bigint' || value instanceof Date) return 8;
    if (typeof value === 'boolean') return 4;
    if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (value instanceof Map) return [...value].reduce((sum, [k, v]) => sum + bytesOf(k, budget) + bytesOf(v, budget), 0);
    if (value instanceof Set) return [...value].reduce((sum, v) => sum + bytesOf(v, budget), 0);
    if (value && typeof value === 'object') return Object.entries(value).reduce((sum, [k, v]) => sum + k.length + bytesOf(v, budget), 0);
    return 0;
  };
  const utf8 = (text: string) => new TextEncoder().encode(text).length;
  const entry = (key: IDBValidKey, value: unknown, length: number): StorageEntry => {
    const keyText = encode(key);
    const keyLabel = label(key);
    if (plain(value, 0)) {
      const text = JSON.stringify(value);
      return { key: keyText, keyLabel, value: text.length > length ? text.slice(0, length) : text, size: utf8(text), truncated: text.length > length };
    }
    const text = JSON.stringify(serialize ? serialize(value, length > limits.preview ? 'full' : 'preview') : { $t: 'object', name: 'Unreadable', props: {} });
    return {
      key: keyText,
      keyLabel,
      value: text.length > length ? text.slice(0, length) : text,
      size: bytesOf(value, { left: 10_000 }),
      truncated: text.length > length,
      readOnly: true,
      serialized: true,
    };
  };

  switch (method) {
    case 'databases': {
      const listed = typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map((db) => db.name).filter((name): name is string => !!name) : [];
      const names = [...new Set([...listed, ...(params.names ?? [])])].sort();
      return Promise.all(
        names.map(async (name): Promise<IdbDatabaseInfo> => {
          let db: IDBDatabase | undefined;
          try {
            db = await open(name);
            const storeNames = [...db.objectStoreNames];
            const tx = storeNames.length > 0 ? db.transaction(storeNames, 'readonly') : undefined;
            const stores = storeNames.map((storeName): IdbStoreInfo => {
              const store = (tx as IDBTransaction).objectStore(storeName);
              return { name: storeName, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes: [...store.indexNames] };
            });
            return { name, version: db.version, stores };
          } catch (error) {
            return { name, stores: [], error: error instanceof Error ? error.message : String(error) };
          } finally {
            db?.close();
          }
        }),
      );
    }
    case 'entries':
      return withStore('readonly', async (store): Promise<StorageEntries> => {
        const total = await requested(store.count());
        const limit = Math.max(0, Math.floor(params.limit ?? 0));
        if (limit === 0) return { entries: [], total };
        const range = params.after === undefined ? undefined : IDBKeyRange.lowerBound(decode(params.after), true);
        // One more key than shown says whether there is a next page.
        const [keys, values] = await Promise.all([requested(store.getAllKeys(range, limit + 1)), requested(store.getAll(range, limit))]);
        const shown = keys.slice(0, limit);
        const last = shown[shown.length - 1];
        return {
          entries: shown.map((key, index) => entry(key, values[index], limits.preview)),
          total,
          ...(keys.length > limit && last !== undefined && { next: encode(last) }),
        };
      });
    case 'keys':
      return withStore('readonly', async (store) => (await requested(store.getAllKeys())).map(encode));
    case 'get':
      return withStore('readonly', async (store) => {
        const key = decode(params.key ?? fail('No key given'));
        const value = await requested(store.get(key));
        return value === undefined ? null : entry(key, value, limits.value);
      });
    case 'set':
      return withStore('readwrite', async (store) => {
        const key = decode(params.key ?? fail('No key given'));
        let value: unknown;
        try {
          value = JSON.parse(params.value ?? '');
        } catch {
          fail('IndexedDB values are set as JSON');
        }
        if (store.keyPath === null) {
          await requested(store.put(value, key));
          return null;
        }
        // The key is part of the value: keep it, or the record would move to another key.
        const paths = Array.isArray(store.keyPath) ? store.keyPath : [store.keyPath];
        const read = (path: string) => path.split('.').reduce<unknown>((at, part) => (at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined), value);
        const inValue = Array.isArray(store.keyPath) ? paths.map(read) : read(paths[0] as string);
        let same = false;
        try {
          same = inValue !== undefined && indexedDB.cmp(inValue, key) === 0;
        } catch {
          same = false;
        }
        if (!same) fail(`The key is part of the value (key path ${JSON.stringify(store.keyPath)}): keep it as ${label(key)}`);
        await requested(store.put(value));
        return null;
      });
    case 'remove':
      return withStore('readwrite', async (store) => {
        await requested(store.delete(decode(params.key ?? fail('No key given'))));
        return null;
      });
    case 'clear':
      return withStore('readwrite', async (store) => {
        await requested(store.clear());
        return null;
      });
    case 'drop': {
      const name = params.db ?? fail('No database given');
      return new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve(null);
        request.onerror = (event) => {
          event.preventDefault();
          reject(request.error ?? new Error('Deleting the database failed'));
        };
        // The deletion goes on once the app lets go of the database, as on its next reload.
        request.onblocked = () => reject(new Error(`The app has ${name} open: it is deleted once the app closes it, as when the page reloads`));
      });
    }
    default:
      return fail(`Unknown IndexedDB command "${method}"`);
  }
}

export interface CacheParams {
  cache?: string;
  key?: string;
  after?: string;
  limit?: number;
  limits: ReaderLimits;
}

/**
 * Lists and reads the page's Cache Storage: `caches`, then per cache `entries` (a page of requests, keyed
 * `METHOD url`, with their status and type), `keys`, `get` (one response with its headers and body: text up to the limit, the
 * type and size of anything else), `remove` and `drop`. Responses are not written.
 */
export async function inspectCaches(method: string, params: CacheParams): Promise<unknown> {
  const fail = (message: string) => {
    throw new Error(message);
  };
  const limits = params.limits;
  const keyOf = (request: Request) => `${request.method} ${request.url}`;
  const named = async (): Promise<Cache> => {
    const name = params.cache ?? fail('No cache given');
    if (!(await caches.has(name))) fail(`There is no cache ${name}`);
    return caches.open(name);
  };
  const find = async (cache: Cache): Promise<Request> => {
    const key = params.key ?? fail('No key given');
    return (await cache.keys()).find((request) => keyOf(request) === key) ?? fail(`The cache has no ${key}`);
  };
  const headersOf = (response: Response) => Object.fromEntries([...response.headers]);
  const typeOf = (response: Response) => response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  const textual = (type: string) => /^text\/|json|javascript|xml|svg|x-www-form-urlencoded/.test(type);
  const utf8 = (text: string) => new TextEncoder().encode(text).length;

  switch (method) {
    case 'caches':
      return caches.keys();
    case 'keys':
      return (await (await named()).keys()).map(keyOf);
    case 'entries': {
      const cache = await named();
      const requests = await cache.keys();
      const limit = Math.max(0, Math.floor(params.limit ?? 0));
      const start = params.after === undefined ? 0 : requests.findIndex((request) => keyOf(request) === params.after) + 1;
      const shown = requests.slice(start, start + limit);
      const entries = await Promise.all(
        shown.map(async (request): Promise<StorageEntry> => {
          const response = await cache.match(request);
          const text = response ? JSON.stringify({ status: response.status, statusText: response.statusText, headers: headersOf(response) }) : 'null';
          const length = response?.headers.get('content-length');
          // A cached body is a blob on disk: its size is known without reading it.
          const size = length ? Number(length) : response ? (await response.clone().blob()).size : 0;
          return {
            key: keyOf(request),
            value: text.length > limits.preview ? text.slice(0, limits.preview) : text,
            size,
            truncated: text.length > limits.preview,
            readOnly: true,
            meta: response ? { status: response.status, type: typeOf(response) } : {},
          };
        }),
      );
      const last = shown[shown.length - 1];
      return { entries, total: requests.length, ...(start + limit < requests.length && last && { next: keyOf(last) }) };
    }
    case 'get': {
      const cache = await named();
      const request = await find(cache);
      const response = await cache.match(request);
      if (!response) return null;
      const type = typeOf(response);
      let body: unknown;
      let size: number;
      if (textual(type)) {
        const text = await response.clone().text();
        size = utf8(text);
        body = text.length > limits.body ? `${text.slice(0, limits.body)}…` : text;
        // A JSON body whole reads as a tree, not as one escaped string.
        if (/json/.test(type) && text.length <= limits.body) {
          try {
            body = JSON.parse(text);
          } catch {
            // not JSON after all
          }
        }
      } else {
        const length = response.headers.get('content-length');
        size = length ? Number(length) : (await response.clone().blob()).size;
        body = { type: type || 'unknown', size };
      }
      const text = JSON.stringify({ status: response.status, statusText: response.statusText, headers: headersOf(response), body });
      return { key: keyOf(request), value: text.length > limits.value ? text.slice(0, limits.value) : text, size, truncated: text.length > limits.value, readOnly: true, meta: { status: response.status, type } };
    }
    case 'remove': {
      const cache = await named();
      await cache.delete(await find(cache));
      return null;
    }
    case 'drop':
      await caches.delete(params.cache ?? fail('No cache given'));
      return null;
    default:
      return fail(`Unknown Cache Storage command "${method}"`);
  }
}

export interface WorkerParams {
  key?: string;
  limits: ReaderLimits;
}

/**
 * Lists the page's service worker registrations, keyed by scope, with the script and state of the worker that runs (or
 * waits, or installs); `remove` unregisters one.
 */
export async function inspectServiceWorkers(method: string, params: WorkerParams): Promise<unknown> {
  const registrations = await navigator.serviceWorker.getRegistrations();
  const workerOf = (registration: ServiceWorkerRegistration) => registration.active ?? registration.waiting ?? registration.installing;
  switch (method) {
    case 'entries':
      return {
        entries: registrations.map((registration): StorageEntry => {
          const describe = (worker: ServiceWorker | null) => (worker ? { scriptURL: worker.scriptURL, state: worker.state } : null);
          const text = JSON.stringify({
            scope: registration.scope,
            updateViaCache: registration.updateViaCache,
            active: describe(registration.active),
            waiting: describe(registration.waiting),
            installing: describe(registration.installing),
            controlsThisPage: !!registration.active && navigator.serviceWorker.controller?.scriptURL === registration.active.scriptURL,
          });
          const worker = workerOf(registration);
          return {
            key: registration.scope,
            value: text,
            size: text.length,
            truncated: false,
            readOnly: true,
            meta: { script: worker?.scriptURL ?? '', state: worker?.state ?? '' },
          };
        }),
        total: registrations.length,
      };
    case 'remove': {
      const registration = registrations.find((one) => one.scope === params.key);
      if (!registration) throw new Error(`No service worker is registered for ${params.key}`);
      await registration.unregister();
      return null;
    }
    default:
      throw new Error(`Unknown service worker command "${method}"`);
  }
}
