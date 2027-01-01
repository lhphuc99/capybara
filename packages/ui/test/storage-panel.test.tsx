// @vitest-environment happy-dom
import { emptyPerfSlice, type StorageAdapterInfo, type StorageEntries } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoragePanel } from '../src/panels/StoragePanel';
import type { SessionState } from '../src/store';

const { storageCommand, command } = vi.hoisted(() => ({ storageCommand: vi.fn(), command: vi.fn() }));
vi.mock('../src/connection', () => ({
  storageCommand,
  command,
  // As the real one: a store of Chrome's beside the SDK goes to the `browser` plugin.
  adapterCommand: (sessionId: string, adapter: { plugin?: string } | undefined, method: string, params: unknown) =>
    adapter?.plugin === 'browser' ? command(sessionId, 'browser', method, params) : storageCommand(sessionId, method, params),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADAPTERS: StorageAdapterInfo[] = [{ id: 'local', label: 'Local Storage', readOnly: false, canClear: true }];

function session(writes: number): SessionState {
  return {
    meta: {
      info: { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.5.0' }, startedAt: 0 },
      connected: true,
      lastSeen: 0,
      eventCount: 0,
    },
    loaded: true,
    lastSeq: 0,
    logs: [],
    network: [],
    storageVersions: { local: writes },
    state: {} as SessionState['state'],
    perf: emptyPerfSlice(),
    sites: new Map(), threads: {},
  };
}

const listing = (value: string): StorageEntries => ({ entries: [{ key: 'draft', value, size: value.length, truncated: false }], total: 1 });

let container: HTMLElement;
let root: Root;
const render = (writes: number) => act(async () => root.render(<StoragePanel session={session(writes)} />));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const reads = () => storageCommand.mock.calls.filter(([, method]) => method === 'entries').length;
const shown = () => container.querySelector('.entry-value')?.textContent;
const refreshButton = () => [...container.querySelectorAll('button')].find((button) => /Refresh|Loading/.test(button.textContent ?? ''));

beforeEach(() => {
  vi.useFakeTimers();
  storageCommand.mockReset();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('StoragePanel', () => {
  it('says that a Flutter app read through the Dart VM service needs the package for storage', async () => {
    storageCommand.mockResolvedValue([]);
    const flutter = session(0);
    flutter.meta.info = { ...flutter.meta.info, platform: 'android', sdk: { name: 'dart-vm-service', version: '0.6.0' } };
    await act(async () => root.render(<StoragePanel session={flutter} />));
    await wait(0);
    expect(container.textContent).toContain('Storage needs the Capybara package for Flutter');
    expect(container.textContent).not.toContain('init(');
  });

  it('marks a store whose values are all secrets', async () => {
    storageCommand.mockImplementation(async (_session: string, method: string) =>
      method === 'list'
        ? [{ id: 'secure_storage', label: 'Secure storage', readOnly: true, canClear: false, secret: true }]
        : { entries: [], total: 0 },
    );
    await render(0);
    await wait(0);
    expect([...container.querySelectorAll('.tag')].map((tag) => tag.textContent)).toEqual(['read-only', 'secret']);
  });

  it('shows a Flutter app with the package how to add its stores', async () => {
    storageCommand.mockResolvedValue([]);
    const flutter = session(0);
    flutter.meta.info = { ...flutter.meta.info, platform: 'ios', sdk: { name: 'capybara_devtools', version: '0.1.0' } };
    await act(async () => root.render(<StoragePanel session={flutter} />));
    await wait(0);
    expect(container.textContent).toContain('Capybara.addStorage(CapybaraSharedPreferences.legacy(prefs))');
    expect(container.textContent).not.toContain('init(');
  });

  it('reads a store the app writes all the time every 250 ms, not only once the writes stop', async () => {
    let count = 0;
    storageCommand.mockImplementation(async (_session: string, method: string) =>
      method === 'list' ? ADAPTERS : listing(`v${++count}`),
    );
    await render(0);
    await wait(0);
    expect(reads()).toBe(1);

    // A write every 100 ms for a second.
    for (let writes = 1; writes <= 10; writes++) {
      await render(writes);
      await wait(100);
    }
    expect(reads()).toBe(4);
    expect(shown()).toBe('v4');
    // Reads the app asked for, not the user, leave the button alone.
    expect(refreshButton()?.textContent).toBe('Refresh');

    await wait(300);
    expect(reads()).toBe(5);
    expect(shown()).toBe('v5');
  });

  it('shows replies slower than the writes, but never an older one over a newer one', async () => {
    const replies: Array<(value: StorageEntries) => void> = [];
    storageCommand.mockImplementation((_session: string, method: string) =>
      method === 'list' ? Promise.resolve(ADAPTERS) : new Promise((resolve) => replies.push(resolve)),
    );
    await render(0);
    await wait(0);
    await act(async () => replies[0]!(listing('first')));

    // Each read takes longer than the 250 ms between them.
    for (let writes = 1; writes <= 3; writes++) {
      await render(writes);
      await wait(300);
    }
    expect(replies).toHaveLength(4);

    await act(async () => replies[2]!(listing('third')));
    expect(shown()).toBe('third');
    await act(async () => replies[1]!(listing('second')));
    expect(shown()).toBe('third');
    await act(async () => replies[3]!(listing('fourth')));
    expect(shown()).toBe('fourth');
  });

  it('reads again at once when the user refreshes', async () => {
    let count = 0;
    storageCommand.mockImplementation(async (_session: string, method: string) =>
      method === 'list' ? ADAPTERS : listing(`v${++count}`),
    );
    await render(0);
    await wait(0);
    await act(async () => refreshButton()!.click());
    expect(reads()).toBe(2);
    expect(shown()).toBe('v2');
  });

  it('moves through the keys with the arrow keys, selecting each one', async () => {
    const entries: StorageEntries = {
      entries: ['a', 'b', 'c'].map((key) => ({ key, value: `value of ${key}`, size: 10, truncated: false })),
      total: 3,
    };
    storageCommand.mockImplementation(async (_session: string, method: string) => (method === 'list' ? ADAPTERS : entries));
    await render(0);
    await wait(0);
    const rows = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(rows().map((row) => row.tabIndex)).toEqual([0, -1, -1]);
    const press = (key: string) => act(() => void rows().find((row) => row.tabIndex === 0)!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    await press('ArrowDown');
    expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    await press('End');
    expect(rows()[2]!.getAttribute('aria-selected')).toBe('true');
    expect(rows().map((row) => row.tabIndex)).toEqual([-1, -1, 0]);
  });
});

describe('StoragePanel with the page’s databases, caches and service workers', () => {
  afterEach(() => vi.unstubAllGlobals());
  const IDB = { readOnly: false, canClear: true, paged: true as const, canAdd: false, group: 'IndexedDB · shop' };
  const STORES: StorageAdapterInfo[] = [
    { id: 'local', label: 'Local Storage', readOnly: false, canClear: true },
    { id: 'idb:products', label: 'products', ...IDB, drop: { label: 'Delete database', warning: 'Delete the database shop?' } },
    { id: 'idb:events', label: 'events', ...IDB },
    {
      id: 'cache:v1',
      label: 'app-v1',
      readOnly: true,
      canClear: false,
      paged: true,
      removable: true,
      group: 'Cache Storage',
      columns: [
        { id: 'status', label: 'Status' },
        { id: 'type', label: 'Type' },
      ],
    },
    {
      id: 'serviceWorkers',
      label: 'Service workers',
      readOnly: true,
      canClear: false,
      paged: true,
      removable: true,
      removeAction: { label: 'Unregister', warning: 'The page keeps its worker until it reloads.' },
    },
  ];
  const SERIALIZED = JSON.stringify({ id: 2, made: { $t: 'date', v: '2026-01-02T00:00:00.000Z' } });
  const pages: Record<string, StorageEntries> = {
    'idb:products': {
      entries: [
        { key: 'n:1', keyLabel: '1', value: '{"id":1,"name":"Tea"}', size: 21, truncated: false },
        { key: 'n:2', keyLabel: '2', value: SERIALIZED, size: 30, truncated: false, readOnly: true, serialized: true },
      ],
      total: 3,
      next: 'n:2',
    },
    'cache:v1': { entries: [{ key: 'GET https://shop.test/logo.png', value: '{}', size: 1_234, truncated: false, readOnly: true, meta: { status: 200, type: 'image/png' } }], total: 1 },
    serviceWorkers: { entries: [{ key: 'https://shop.test/', value: '{"scope":"https://shop.test/"}', size: 30, truncated: false, readOnly: true }], total: 1 },
  };
  const answer = async (_session: string, method: string, params: any) => {
    if (method === 'list') return STORES;
    if (method === 'entries') {
      if (params.after === 'n:2') return { entries: [{ key: 'n:3', keyLabel: '3', value: '{"id":3}', size: 8, truncated: false }], total: 3 };
      return pages[params.adapter] ?? { entries: [], total: 0 };
    }
    if (method === 'get') return pages[params.adapter]!.entries.find((entry) => entry.key === params.key) ?? null;
    return null;
  };
  const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());
  const button = (text: string) => [...container.querySelectorAll('button')].find((one) => one.textContent === text);
  const pick = async (label: string) => {
    await click([...container.querySelectorAll('.adapter')].find((one) => one.firstElementChild?.textContent === label));
    await wait(0);
  };

  it('lists the stores of a group under its heading, which folds them away', async () => {
    storageCommand.mockImplementation(answer);
    await render(0);
    await wait(0);
    expect([...container.querySelectorAll('.adapter-group-head')].map((head) => head.textContent)).toEqual(['IndexedDB · shop', 'Cache Storage']);
    expect([...container.querySelectorAll('.adapters > .adapter')].map((one) => one.firstElementChild?.textContent)).toEqual(['Local Storage', 'Service workers']);
    await click(container.querySelector('.adapter-group-head'));
    expect(container.querySelector('.adapter-group')?.textContent).toBe('IndexedDB · shop');
    expect(container.querySelector('.adapter-group-head')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('reads a store a page at a time, with its total, keys by how they read, and loads the next page', async () => {
    storageCommand.mockImplementation(answer);
    await render(0);
    await wait(0);
    await pick('products');
    expect([...container.querySelectorAll('.entry-key')].map((key) => key.textContent)).toEqual(['1', '2']);
    expect(container.querySelector('.toolbar .note')?.textContent).toBe('2 of 3 keys');
    // Keys of IndexedDB have types: values can be edited, no key added.
    expect(button('Add key')).toBeUndefined();
    await click(button('Load more'));
    await wait(0);
    expect(storageCommand).toHaveBeenCalledWith('s1', 'entries', { adapter: 'idb:products', after: 'n:2' });
    expect([...container.querySelectorAll('.entry-key')].map((key) => key.textContent)).toEqual(['1', '2', '3']);
    expect(button('Load more')).toBeUndefined();
  });

  it('shows a value JSON would change by what it holds, and does not offer to edit it', async () => {
    storageCommand.mockImplementation(answer);
    await render(0);
    await wait(0);
    await pick('products');
    expect([...container.querySelectorAll('.entry-value')].map((value) => value.textContent)).toEqual(['{"id":1,"name":"Tea"}', '{id: 2, made: 2026-01-02T00:00:00.000Z}']);
    await click(container.querySelectorAll('.entry-row')[1]);
    await wait(0);
    expect(container.querySelector('.editor-note')?.textContent).toContain('shown, not edited');
    expect(button('Edit')).toBeUndefined();
    expect(button('Raw')).toBeUndefined();
    expect(button('Delete')).toBeDefined();
    await click(container.querySelectorAll('.entry-row')[0]);
    await wait(0);
    expect(button('Edit')).toBeDefined();
  });

  it('shows a store’s own columns in place of the value', async () => {
    storageCommand.mockImplementation(answer);
    await render(0);
    await wait(0);
    await pick('app-v1');
    expect([...container.querySelectorAll('.entry-head > span')].map((head) => head.textContent)).toEqual(['Key', 'Status', 'Type', 'Size']);
    expect([...container.querySelectorAll('.entry-row > span')].map((cell) => cell.textContent)).toEqual(['GET https://shop.test/logo.png', '200', 'image/png', '1.2 KB']);
  });

  it('deletes a whole database after asking, then lists the stores again', async () => {
    storageCommand.mockImplementation(answer);
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    await render(0);
    await wait(0);
    await pick('products');
    await click(button('Delete database'));
    await wait(0);
    expect(confirm).toHaveBeenCalledWith('Delete the database shop?');
    expect(storageCommand).toHaveBeenCalledWith('s1', 'drop', { adapter: 'idb:products' });
    expect(storageCommand.mock.calls.filter(([, method]) => method === 'list')).toHaveLength(2);
    // Only a store that says it can be deleted whole has the button.
    await pick('events');
    expect(button('Delete database')).toBeUndefined();
  });

  it('unregisters a service worker after saying what that does', async () => {
    storageCommand.mockImplementation(answer);
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    await render(0);
    await wait(0);
    await pick('Service workers');
    await click(container.querySelector('.entry-row'));
    await wait(0);
    await click(button('Unregister'));
    await wait(0);
    expect(confirm).toHaveBeenCalledWith('Unregister https://shop.test/? The page keeps its worker until it reloads.');
    expect(storageCommand).toHaveBeenCalledWith('s1', 'remove', { adapter: 'serviceWorkers', key: 'https://shop.test/' });
  });
});

describe('StoragePanel beside Capybara’s Chrome', () => {
  const pick = (label: string) => act(async () => [...container.querySelectorAll<HTMLButtonElement>('.adapter')].find((item) => item.textContent?.startsWith(label))!.click());
  const COOKIES: StorageAdapterInfo = {
    id: 'cookies',
    label: 'Cookies',
    readOnly: false,
    canClear: true,
    note: 'Cookies through Chrome: HttpOnly ones too.',
    valueColumn: true,
    columns: [
      { id: 'domain', label: 'Domain' },
      { id: 'expiresIn', label: 'Expires' },
      { id: 'flags', label: 'Flags' },
    ],
    fields: [
      { id: 'domain', label: 'Domain', type: 'text' },
      { id: 'httpOnly', label: 'HttpOnly', type: 'boolean', hint: "The page's scripts cannot read it" },
      { id: 'sameSite', label: 'SameSite', type: 'choice', choices: ['', 'Strict', 'Lax', 'None'] },
      { id: 'partition', label: 'Partition', type: 'text', readOnly: true },
    ],
    refresh: 2_000,
  };
  const key = JSON.stringify(['session', 'localhost', '/', '']);
  const entry = { key, keyLabel: 'session', value: 's%3Ak7', size: 13, truncated: false, secret: true as const, meta: { domain: 'localhost', expiresIn: 'Session', flags: 'HttpOnly · Lax', httpOnly: true, sameSite: 'Lax', partition: '' } };

  it('shows the page’s cookies Chrome reads, HttpOnly ones too, in place of the SDK’s, and sets their attributes', async () => {
    const withChrome = session(0);
    withChrome.meta.info = { ...withChrome.meta.info, plugins: ['console', 'storage', 'browser'] };
    storageCommand.mockImplementation(async (_session: string, method: string) =>
      method === 'list'
        ? [ADAPTERS[0], { id: 'cookies', label: 'Cookies', readOnly: false, canClear: true, note: 'HttpOnly cookies are invisible to JavaScript.' }]
        : { entries: [], total: 0 },
    );
    command.mockImplementation(async (_session: string, _plugin: string, method: string) => {
      if (method === 'list') return [COOKIES];
      if (method === 'entries') return { entries: [entry], total: 1 };
      if (method === 'get') return entry;
      return { key: JSON.stringify(['session', 'localhost', '/', '']) };
    });
    vi.stubGlobal('confirm', vi.fn(() => true));
    await act(async () => root.render(<StoragePanel session={withChrome} />));
    await wait(0);
    expect([...container.querySelectorAll('.adapter')].map((item) => item.textContent)).toEqual(['Local Storage', 'Cookies']);
    await pick('Cookies');
    await wait(0);
    expect(command).toHaveBeenCalledWith('s1', 'browser', 'entries', { adapter: 'cookies' });
    expect(container.querySelector('.adapter-note')?.textContent).toBe('Cookies through Chrome: HttpOnly ones too.');
    expect([...container.querySelectorAll('.entry-head > span')].map((head) => head.textContent)).toEqual(['Key', 'Value', 'Domain', 'Expires', 'Flags', 'Size']);
    expect([...container.querySelectorAll('.entry-row > span')].map((cell) => cell.textContent)).toEqual(['session', 's%3Ak7', 'localhost', 'Session', 'HttpOnly · Lax', '13 B']);

    await act(async () => container.querySelector<HTMLElement>('.entry-row')!.click());
    await wait(0);
    const httpOnly = container.querySelector<HTMLInputElement>('#field-httpOnly')!;
    expect(httpOnly.checked).toBe(true);
    expect(container.querySelector('.entry-fields')?.textContent).toContain('PartitionNone');
    await act(async () => httpOnly.click());
    const sameSite = container.querySelector<HTMLSelectElement>('#field-sameSite')!;
    await act(async () => {
      sameSite.value = 'Strict';
      sameSite.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => [...container.querySelectorAll('button')].find((one) => one.textContent === 'Apply')!.click());
    await wait(0);
    expect(command).toHaveBeenCalledWith('s1', 'browser', 'set', { adapter: 'cookies', key, value: 's%3Ak7', meta: { httpOnly: false, sameSite: 'Strict' } });

    // Cookies the page's scripts write are told of nowhere: read again while shown.
    const before = command.mock.calls.filter(([, , method]) => method === 'entries').length;
    await wait(2_000);
    // React runs the effect the tick sets off once `act` is done; the read waits 250 ms as any other.
    await wait(300);
    expect(command.mock.calls.filter(([, , method]) => method === 'entries').length).toBeGreaterThan(before);
  });
});
