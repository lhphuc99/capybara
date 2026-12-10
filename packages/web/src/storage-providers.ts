import {
  inspectCaches,
  inspectIndexedDb,
  inspectServiceWorkers,
  type IdbDatabaseInfo,
  type IdbSerialize,
  type IdbStoreInfo,
  type ReaderLimits,
  type StorageAdapter,
  type StorageProvider,
} from '@capybara-devtools/core';
import type { StorageEntries, StorageEntry } from '@capybara-devtools/protocol';

/**
 * What the providers take from the SDK's main chunk. This module loads on its own when the Storage tab first lists the
 * stores, and shares no module with the rest, or a bundler would split that module out for every page to load.
 */
export interface ReaderTools {
  limits: ReaderLimits;
  serialize: IdbSerialize;
}

export interface IndexedDbOptions {
  /** Databases to read where the browser cannot list them (`indexedDB.databases()` is missing from older ones). */
  names?: string[];
}

/** The page's IndexedDB: a store for each object store, under its database. */
export function indexedDbProvider(options: IndexedDbOptions, { limits, serialize }: ReaderTools): StorageProvider {
  return {
    name: 'IndexedDB',
    async adapters() {
      if (typeof indexedDB === 'undefined') return [];
      if (typeof indexedDB.databases !== 'function' && !options.names?.length) {
        const note = "This browser does not list its databases: name them, as init({ storage: { indexedDB: { names: ['my-db'] } } }).";
        return [{ id: 'idb:unlisted', label: 'IndexedDB', note, keys: () => [], get: () => null }];
      }
      const databases = (await inspectIndexedDb('databases', { names: options.names, limits })) as IdbDatabaseInfo[];
      return databases.flatMap((db): StorageAdapter[] => {
        const group = `IndexedDB · ${db.name}`;
        if (db.error) return [{ id: `idb:${JSON.stringify([db.name])}`, label: db.name, group, note: db.error, keys: () => [], get: () => null }];
        const drop = {
          label: 'Delete database',
          warning: `Delete the database ${db.name} with every store in it? The app loses what it kept there, until it creates the database again.`,
          run: () => inspectIndexedDb('drop', { db: db.name, limits }),
        };
        return db.stores.map((store): StorageAdapter => {
          const call = (method: string, more: object = {}) => inspectIndexedDb(method, { db: db.name, store: store.name, limits, ...more }, serialize);
          return {
            // Names can hold any character: JSON keeps a database and a store apart.
            id: `idb:${JSON.stringify([db.name, store.name])}`,
            label: store.name,
            group,
            note: storeNote(store, db.version),
            keys: () => call('keys') as Promise<string[]>,
            get: async (key) => ((await call('get', { key })) as StorageEntry | null)?.value,
            page: (after, limit) => call('entries', { after, limit }) as Promise<StorageEntries>,
            entry: (key) => call('get', { key }) as Promise<StorageEntry | null>,
            set: (key, value) => call('set', { key, value }),
            remove: (key) => call('remove', { key }),
            clear: () => call('clear'),
            drop,
            fixedKeys: true,
          };
        });
      });
    },
  };
}

function storeNote(store: IdbStoreInfo, version: number | undefined): string {
  const key = store.keyPath === null ? 'keys kept apart from values' : `key path ${Array.isArray(store.keyPath) ? store.keyPath.join(' + ') : store.keyPath}`;
  return [
    version === undefined ? undefined : `version ${version}`,
    key,
    store.autoIncrement ? 'auto increment' : undefined,
    store.indexes.length > 0 ? `indexes ${store.indexes.join(', ')}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Cache Storage: a store for each cache, whose responses are read, not written; one can be removed, a cache deleted. */
export function cacheStorageProvider({ limits }: ReaderTools): StorageProvider {
  return {
    name: 'Cache Storage',
    async adapters() {
      if (typeof caches === 'undefined') {
        // Only a secure context (https, localhost) has it: say so for a page opened from 10.0.2.2 or a LAN address.
        if (typeof isSecureContext === 'undefined' || isSecureContext) return [];
        const note = 'This page is not a secure context (https, or localhost), so the browser gives it no Cache Storage and no service workers.';
        return [{ id: 'cache:insecure', label: 'Cache Storage', note, keys: () => [], get: () => null }];
      }
      const names = (await inspectCaches('caches', { limits })) as string[];
      return names.map((name): StorageAdapter => {
        const call = (method: string, more: object = {}) => inspectCaches(method, { cache: name, limits, ...more });
        return {
          id: `cache:${name}`,
          label: name,
          group: 'Cache Storage',
          columns: [
            { id: 'status', label: 'Status' },
            { id: 'type', label: 'Type' },
          ],
          keys: () => call('keys') as Promise<string[]>,
          get: async (key) => ((await call('get', { key })) as StorageEntry | null)?.value,
          page: (after, limit) => call('entries', { after, limit }) as Promise<StorageEntries>,
          entry: (key) => call('get', { key }) as Promise<StorageEntry | null>,
          remove: (key) => call('remove', { key }),
          removeAction: { label: 'Remove', warning: 'A service worker that answers from this cache fetches it again, or fails when offline.' },
          drop: {
            label: 'Delete cache',
            warning: `Delete the cache ${name}? A service worker that answers from it fetches everything again, or fails when offline.`,
            run: () => call('drop'),
          },
        };
      });
    },
  };
}

/** The page's service worker registrations, by scope; removing one unregisters it. */
export function serviceWorkerProvider({ limits }: ReaderTools): StorageProvider {
  return {
    name: 'Service workers',
    adapters() {
      if (typeof navigator === 'undefined' || !navigator.serviceWorker) return [];
      const call = (method: string, more: object = {}) => inspectServiceWorkers(method, { limits, ...more });
      const adapter: StorageAdapter = {
        id: 'serviceWorkers',
        label: 'Service workers',
        columns: [
          { id: 'script', label: 'Script' },
          { id: 'state', label: 'State' },
        ],
        keys: async () => ((await call('entries')) as StorageEntries).entries.map((entry) => entry.key),
        get: async (key) => ((await call('entries')) as StorageEntries).entries.find((entry) => entry.key === key)?.value,
        page: () => call('entries') as Promise<StorageEntries>,
        entry: async (key) => ((await call('entries')) as StorageEntries).entries.find((entry) => entry.key === key) ?? null,
        remove: (key) => call('remove', { key }),
        removeAction: { label: 'Unregister', warning: 'The page keeps its worker until it reloads; after that it runs without it, until it registers one again.' },
      };
      return [adapter];
    },
  };
}
