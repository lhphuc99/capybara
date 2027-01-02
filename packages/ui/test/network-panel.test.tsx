// @vitest-environment happy-dom
import { emptyPerfSlice, type SessionInfo } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkPanel } from '../src/panels/NetworkPanel';
import type { NetworkEntry, SessionState } from '../src/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function session(info: Partial<SessionInfo>): SessionState {
  return {
    meta: {
      info: { id: 's1', appName: 'Shop', platform: 'ios', sdk: { name: 'capybara-metro', version: '0.5.0' }, startedAt: 0, ...info },
      connected: true,
      lastSeen: 0,
      eventCount: 0,
    },
    loaded: true,
    lastSeq: 0,
    logs: [],
    network: [],
    storageVersions: {},
    state: {} as SessionState['state'],
    perf: emptyPerfSlice(),
    sites: new Map(), threads: {},
  };
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('NetworkPanel', () => {
  it('says that requests are missing when Capybara started reading the app after it had started', async () => {
    await act(async () => root.render(<NetworkPanel session={session({ attachedLate: true })} />));
    expect(container.querySelector('.callout')?.textContent).toContain('after it had started, so earlier requests are missing');
    await act(async () => root.render(<NetworkPanel session={session({ id: 's2' })} />));
    expect(container.querySelector('.callout')).toBeNull();
  });

  it('says which worker made a request, in its row and its headers, and lists only those when asked', async () => {
    const box = { x: 0, y: 0, top: 0, left: 0, width: 900, height: 400, right: 900, bottom: 400, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box);
    const request = (id: string, seq: number, extra: object = {}) =>
      ({ id, seq, ts: seq, initiator: 'fetch', method: 'GET', url: `http://localhost:5173/api/${id}`, requestHeaders: {}, responseHeaders: {}, status: 200, state: 'done', duration: 5, ...extra }) as unknown as NetworkEntry;
    const base = session({ platform: 'web', url: 'http://localhost:5173/' });
    await act(async () =>
      root.render(
        <NetworkPanel session={{ ...base, network: [request('users', 1), request('index', 2, { thread: 'w1' })], threads: { w1: { id: 'w1', name: 'search', url: 'http://localhost:5173/search.worker.ts', started: 1 } } }} />,
      ),
    );
    const rows = () => [...container.querySelectorAll('[data-row], .net-row')].map((row) => row.textContent ?? '').filter((text) => text.includes('GET'));
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toContain('search');
    const chip = [...container.querySelectorAll<HTMLButtonElement>('.chip')].find((one) => one.textContent === 'Workers')!;
    await act(async () => chip.click());
    expect(rows()).toHaveLength(1);
    await act(async () => (container.querySelector('.net-tag') as HTMLElement).click());
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.detail-tabs button, [role=tab], .tab')].find((tab) => tab.textContent === 'Headers')!.click());
    expect(container.textContent).toContain('In the worker search (http://localhost:5173/search.worker.ts)');
    vi.restoreAllMocks();
  });
});
