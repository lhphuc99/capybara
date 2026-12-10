import { describe, expect, it } from 'vitest';
import { serialize, storagePlugin, type PluginContext, type StorageAdapter, type StorageProvider } from '../src/index.js';

function memoryAdapter(initial: Record<string, string>) {
  const data = new Map(Object.entries(initial));
  const listeners = new Set<(op: any, key?: string) => void>();
  const adapter: StorageAdapter = {
    id: 'memory',
    label: 'Memory',
    keys: () => [...data.keys()],
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value);
      for (const l of listeners) l('set', key);
    },
    remove: (key) => data.delete(key),
    clear: () => data.clear(),
    watch: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
  return { adapter, data };
}

function harness(adapters: StorageAdapter[], providers: StorageProvider[] = []) {
  const events: Array<{ kind: string; payload: any }> = [];
  const ctx: PluginContext = { emit: (kind, payload) => events.push({ kind, payload }), serialize, console };
  const plugin = storagePlugin(adapters, providers);
  const teardown = plugin.setup!(ctx) as () => void;
  return { commands: plugin.commands!, events, teardown };
}

/** What a paged store still has to have: its keys and values read whole, which listings do not use. */
const EMPTY = { keys: () => [], get: () => null };

describe('storagePlugin', () => {
  it('lists adapters with their capabilities', async () => {
    const readOnly: StorageAdapter = { id: 'ro', label: 'Read only', keys: () => [], get: () => null };
    const { commands } = harness([memoryAdapter({}).adapter, readOnly]);
    expect(await commands.list!(undefined)).toEqual([
      { id: 'memory', label: 'Memory', readOnly: false, canClear: true, note: undefined },
      { id: 'ro', label: 'Read only', readOnly: true, canClear: false, note: undefined },
    ]);
  });

  it('returns sorted entries with sizes and truncates long previews', async () => {
    const { adapter } = memoryAdapter({ b: '2', a: 'é', long: 'x'.repeat(2_500) });
    const { commands } = harness([adapter]);
    const result = (await commands.entries!({ adapter: 'memory' })) as any;
    expect(result.total).toBe(3);
    expect(result.entries.map((e: any) => e.key)).toEqual(['a', 'b', 'long']);
    expect(result.entries[0]).toEqual({ key: 'a', value: 'é', size: 2, truncated: false });
    expect(result.entries[2]).toMatchObject({ size: 2_500, truncated: true });
    expect(result.entries[2].value).toHaveLength(2_000);

    const full = (await commands.get!({ adapter: 'memory', key: 'long' })) as any;
    expect(full).toMatchObject({ truncated: false, size: 2_500 });
  });

  it('writes through to the adapter and reports app writes', async () => {
    const { adapter, data } = memoryAdapter({});
    const { commands, events, teardown } = harness([adapter]);
    await commands.set!({ adapter: 'memory', key: 'token', value: 'abc' });
    expect(data.get('token')).toBe('abc');
    expect(events).toEqual([{ kind: 'storage.change', payload: { adapter: 'memory', op: 'set', key: 'token' } }]);
    await commands.remove!({ adapter: 'memory', key: 'token' });
    expect(data.has('token')).toBe(false);
    teardown();
    adapter.set!('after', '1');
    expect(events).toHaveLength(1);
  });

  it('rejects unknown adapters and writes to read-only ones', async () => {
    const readOnly: StorageAdapter = { id: 'ro', label: 'Read only', keys: () => [], get: () => null };
    const { commands } = harness([readOnly]);
    await expect(commands.entries!({ adapter: 'nope' })).rejects.toThrow('Unknown storage "nope"');
    await expect(commands.set!({ adapter: 'ro', key: 'k', value: 'v' })).rejects.toThrow('Read only is read-only');
  });

  it('asks its providers for their stores on each listing, and lists the others when one fails', async () => {
    let databases = ['a'];
    const store = (name: string): StorageAdapter => ({ ...EMPTY, id: `idb:${name}`, label: name, group: 'IndexedDB · shop', page: () => ({ entries: [], total: 0 }) });
    const providers: StorageProvider[] = [
      { name: 'IndexedDB', adapters: () => databases.map(store) },
      {
        name: 'Cache Storage',
        adapters: () => {
          throw new Error('not a secure context');
        },
      },
    ];
    const { commands } = harness([memoryAdapter({}).adapter], providers);
    const first = (await commands.list!(undefined)) as any[];
    expect(first.map((a) => a.id)).toEqual(['memory', 'idb:a', 'Cache Storage:unavailable']);
    expect(first[2]).toMatchObject({ label: 'Cache Storage', readOnly: true, note: 'Could not read Cache Storage: not a secure context' });
    databases = ['a', 'b'];
    // A store made since the last listing is found when a command names it.
    await expect(commands.entries!({ adapter: 'idb:b' })).resolves.toEqual({ entries: [], total: 0 });
    expect(((await commands.list!(undefined)) as any[]).map((a) => a.id)).toContain('idb:b');
  });

  it('says what a store can do: its group, columns, paging, deleting it whole, and entries it cannot add or set', async () => {
    const store: StorageAdapter = {
      ...EMPTY,
      id: 'idb:x',
      label: 'products',
      group: 'IndexedDB · shop',
      columns: [{ id: 'status', label: 'Status' }],
      page: () => ({ entries: [], total: 0 }),
      set: () => {},
      fixedKeys: true,
      drop: { label: 'Delete database', warning: 'The app loses it.', run: () => {} },
    };
    const cache: StorageAdapter = { ...EMPTY, id: 'cache:x', label: 'v1', page: () => ({ entries: [], total: 0 }), remove: () => {} };
    const { commands } = harness([store, cache]);
    expect(await commands.list!(undefined)).toEqual([
      {
        id: 'idb:x',
        label: 'products',
        readOnly: false,
        canClear: false,
        note: undefined,
        group: 'IndexedDB · shop',
        columns: [{ id: 'status', label: 'Status' }],
        drop: { label: 'Delete database', warning: 'The app loses it.' },
        paged: true,
        canAdd: false,
      },
      { id: 'cache:x', label: 'v1', readOnly: true, canClear: false, note: undefined, paged: true, removable: true },
    ]);
  });

  it('pages a store that reads itself a page at a time, and reads one of its entries in full', async () => {
    const pages: Array<[string | undefined, number]> = [];
    const store: StorageAdapter = {
      ...EMPTY,
      id: 'big',
      label: 'Big',
      page: (after, limit) => {
        pages.push([after, limit]);
        return { entries: [], total: 100_000, next: 'n:100' };
      },
      entry: (key) => ({ key, keyLabel: key.slice(2), value: '{}', size: 2, truncated: false }),
    };
    const { commands } = harness([store]);
    await commands.entries!({ adapter: 'big' });
    await commands.entries!({ adapter: 'big', after: 'n:100', limit: 5_000 });
    await commands.entries!({ adapter: 'big', limit: 0 });
    expect(pages).toEqual([
      [undefined, 100],
      ['n:100', 1_000],
      [undefined, 0],
    ]);
    expect(await commands.get!({ adapter: 'big', key: 'n:7' })).toEqual({ key: 'n:7', keyLabel: '7', value: '{}', size: 2, truncated: false });
  });

  it('deletes a whole store only where it can be', async () => {
    let dropped = 0;
    const store: StorageAdapter = { id: 'db', label: 'products', keys: () => [], get: () => null, drop: { label: 'Delete database', warning: '', run: () => dropped++ } };
    const { commands } = harness([store, memoryAdapter({}).adapter]);
    await commands.drop!({ adapter: 'db' });
    expect(dropped).toBe(1);
    await expect(commands.drop!({ adapter: 'memory' })).rejects.toThrow('Memory cannot be deleted');
  });
});
