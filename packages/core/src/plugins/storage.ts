import {
  MAX_STORAGE_KEYS,
  MAX_STORAGE_PAGE,
  STORAGE_PAGE_SIZE,
  STORAGE_PREVIEW_LENGTH,
  STORAGE_VALUE_LENGTH,
  type StorageAdapterInfo,
  type StorageEntries,
  type StorageEntry,
  type StorageOp,
} from '@capybara-devtools/protocol';
import type { Plugin } from '../client.js';
import { utf8Length } from '../utils.js';

type MaybePromise<T> = T | Promise<T>;

/** A store the Storage tab reads. One too big to list whole also reads a page at a time (`page`) and one entry (`entry`). */
export interface StorageAdapter {
  /** Stable id used in commands, e.g. "localStorage". */
  id: string;
  label: string;
  keys(): MaybePromise<readonly string[]>;
  get(key: string): MaybePromise<string | null | undefined>;
  getMany?(keys: readonly string[]): MaybePromise<ReadonlyArray<readonly [string, string | null | undefined]>>;
  /** Omit to make the storage read-only in the UI. */
  set?(key: string, value: string): MaybePromise<unknown>;
  remove?(key: string): MaybePromise<unknown>;
  clear?(): MaybePromise<unknown>;
  /** Report writes made by the app so the UI can refresh. Returns an unsubscribe function. */
  watch?(onChange: (op: StorageOp, key?: string) => void): () => void;
  /** Shown in the UI, e.g. known limitations. */
  note?: string;
  /** Listed under this heading, with the adapters of the same group. */
  group?: string;
  /** Columns for each entry's `meta`. */
  columns?: Array<{ id: string; label: string }>;
  /** One page of entries, the next starting after the key `after`; `limit` 0 asks only for `total`. */
  page?(after: string | undefined, limit: number): MaybePromise<StorageEntries>;
  /** One entry in full, with what the listing says of it (typed keys, values JSON would change). */
  entry?(key: string): MaybePromise<StorageEntry | null>;
  /** Deletes the whole store, as a database or a cache. */
  drop?: { label: string; warning: string; run(): MaybePromise<unknown> };
  /** Values can be set but no entry added, as in IndexedDB, whose keys have types a viewer cannot write. */
  fixedKeys?: boolean;
  /** What `remove` does where it is more than deleting a key, as unregistering a service worker. */
  removeAction?: { label: string; warning: string };
}

/** Stores that come and go while the app runs (databases, caches), asked for again on each listing. */
export interface StorageProvider {
  /** Names the provider in the list when it cannot read its stores. */
  name: string;
  adapters(): MaybePromise<readonly StorageAdapter[]>;
}


export function storagePlugin(adapters: readonly StorageAdapter[], providers: readonly StorageProvider[] = []): Plugin {
  let found: readonly StorageAdapter[] = [];
  const scan = async (): Promise<readonly StorageAdapter[]> => {
    const lists = await Promise.all(
      providers.map(async (provider): Promise<readonly StorageAdapter[]> => {
        try {
          return await provider.adapters();
        } catch (error) {
          // One provider failing still lists the others, and says why it is missing.
          return [{ id: `${provider.name}:unavailable`, label: provider.name, note: `Could not read ${provider.name}: ${error instanceof Error ? error.message : String(error)}`, keys: () => [], get: () => null }];
        }
      }),
    );
    found = lists.flat();
    return found;
  };
  const find = async (id: string): Promise<StorageAdapter> => {
    const known = (list: readonly StorageAdapter[]) => adapters.find((a) => a.id === id) ?? list.find((a) => a.id === id);
    // A store made since the last listing, or a viewer that has not listed yet.
    const adapter = known(found) ?? (providers.length > 0 ? known(await scan()) : undefined);
    if (!adapter) throw new Error(`Unknown storage "${id}"`);
    return adapter;
  };

  return {
    name: 'storage',
    setup(ctx) {
      const unsubscribes = adapters.map((adapter) => {
        try {
          return adapter.watch?.((op, key) => ctx.emit('storage.change', { adapter: adapter.id, op, key }));
        } catch {
          return undefined;
        }
      });
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe?.();
      };
    },
    commands: {
      list: async (): Promise<StorageAdapterInfo[]> => [...adapters, ...(providers.length > 0 ? await scan() : [])].map(info),

      entries: async ({ adapter, after, limit }: { adapter: string; after?: string; limit?: number }): Promise<StorageEntries> => {
        const a = await find(adapter);
        const size = typeof limit === 'number' && Number.isInteger(limit) && limit >= 0 ? limit : undefined;
        if (a.page) return a.page(typeof after === 'string' ? after : undefined, Math.min(size ?? STORAGE_PAGE_SIZE, MAX_STORAGE_PAGE));
        const keys = [...(await a.keys())].sort();
        // Keeps a listing of a huge storage from becoming one multi-megabyte message.
        const shown = keys.slice(0, Math.min(size ?? MAX_STORAGE_KEYS, MAX_STORAGE_KEYS));
        const pairs = a.getMany
          ? await a.getMany(shown)
          : await Promise.all(shown.map(async (key) => [key, await a.get(key)] as const));
        return { entries: pairs.map(([key, value]) => toEntry(key, value ?? null, STORAGE_PREVIEW_LENGTH)), total: keys.length };
      },

      get: async ({ adapter, key }: { adapter: string; key: string }): Promise<StorageEntry | null> => {
        const a = await find(adapter);
        if (a.entry) return a.entry(String(key));
        const value = await a.get(key);
        return value === undefined || value === null ? null : toEntry(key, value, STORAGE_VALUE_LENGTH);
      },

      set: async ({ adapter, key, value }: { adapter: string; key: string; value: string }) => {
        const a = await find(adapter);
        if (!a.set) throw new Error(`${a.label} is read-only`);
        await a.set(String(key), String(value));
        return null;
      },

      remove: async ({ adapter, key }: { adapter: string; key: string }) => {
        const a = await find(adapter);
        if (!a.remove) throw new Error(`${a.label} is read-only`);
        await a.remove(String(key));
        return null;
      },

      clear: async ({ adapter }: { adapter: string }) => {
        const a = await find(adapter);
        if (!a.clear) throw new Error(`${a.label} cannot be cleared`);
        await a.clear();
        return null;
      },

      drop: async ({ adapter }: { adapter: string }) => {
        const a = await find(adapter);
        if (!a.drop) throw new Error(`${a.label} cannot be deleted`);
        await a.drop.run();
        return null;
      },
    },
  };
}

function info(a: StorageAdapter): StorageAdapterInfo {
  return {
    id: a.id,
    label: a.label,
    readOnly: !a.set,
    canClear: !!a.clear,
    note: a.note,
    ...(a.group && { group: a.group }),
    ...(a.columns && { columns: a.columns }),
    ...(a.drop && { drop: { label: a.drop.label, warning: a.drop.warning } }),
    ...(a.page && { paged: true as const }),
    ...(a.fixedKeys && { canAdd: false }),
    ...(a.remove && !a.set && { removable: true as const }),
    ...(a.removeAction && { removeAction: a.removeAction }),
  };
}

function toEntry(key: string, value: string | null, limit: number): StorageEntry {
  if (value === null) return { key, value: null, size: 0, truncated: false };
  const text = String(value);
  const truncated = text.length > limit;
  return { key, value: truncated ? text.slice(0, limit) : text, size: utf8Length(text), truncated };
}
