// @vitest-environment happy-dom
import { emptyPerfSlice, type StorageAdapterInfo, type StorageEntries } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoragePanel } from '../src/panels/StoragePanel';
import type { SessionState } from '../src/store';

const { storageCommand } = vi.hoisted(() => ({ storageCommand: vi.fn() }));
vi.mock('../src/connection', () => ({ storageCommand }));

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
    sites: new Map(),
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
