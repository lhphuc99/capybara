// @vitest-environment happy-dom
import type { CapybaraEvent, SessionInfo, SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { receive, selectSession } from '../src/store';

const { send } = vi.hoisted(() => ({ send: vi.fn((_message: { t: string; sessionId?: string }) => true) }));
vi.mock('../src/connection', () => ({ send, command: () => Promise.reject(new Error('not connected')), editSource: async () => {} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const START = 1_800_000_000_000;
const APP = 'http://localhost:3000';
const meta = (id: string, info: Partial<SessionInfo>, more: Partial<SessionMeta> = {}): SessionMeta => ({
  info: { id, appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: START, ...info },
  connected: true,
  lastSeen: START,
  eventCount: 1,
  ...more,
});
const NODE = meta('node', { platform: 'node', serves: [APP], startedAt: START + 5, runtime: 'Node 22.13.0' });
const PAGE = meta('page', { url: `${APP}/shop` });
const event = (seq: number, at: number, kind: string, payload: object) => ({ seq, ts: START + at, kind, payload }) as unknown as CapybaraEvent;

const SERVER_EVENTS = [
  event(1, 3, 'network.request', { id: 's1', initiator: 'other', method: 'POST', url: `${APP}/shop`, headers: {}, incoming: true }),
  event(2, 3, 'network.server', { id: 's1', handler: { kind: 'action', name: 'reserve', route: '/shop', file: 'app/actions.ts' } }),
  event(3, 4, 'log', { level: 'log', source: 'console', args: ['Reserving'], during: 's1' }),
  event(4, 4, 'network.request', { id: 'other', initiator: 'other', method: 'GET', url: `${APP}/api/stock`, headers: {}, incoming: true }),
  event(5, 5, 'network.request', { id: 's2', initiator: 'fetch', method: 'GET', url: 'http://stock.test/tea', headers: {}, during: 's1' }),
  event(6, 45, 'network.response', { id: 's2', status: 200, headers: {}, duration: 40 }),
  event(7, 45, 'network.server', { id: 's2', cache: { status: 'hit' } }),
  event(8, 52, 'network.response', { id: 's1', status: 200, headers: {}, duration: 49 }),
];
const PAGE_EVENTS = [
  event(1, 0, 'network.request', { id: 'p1', initiator: 'fetch', method: 'POST', url: `${APP}/shop`, headers: {} }),
  event(2, 55, 'network.response', { id: 'p1', status: 200, headers: { 'server-timing': 'capy;desc="s1"' }, duration: 55 }),
  event(3, 60, 'network.request', { id: 'p2', initiator: 'fetch', method: 'GET', url: 'https://elsewhere.test/', headers: {} }),
  event(4, 70, 'log', { level: 'log', source: 'console', args: ['Reserving'], env: 'Server' }),
  event(5, 71, 'log', { level: 'log', source: 'console', args: ['mine'] }),
];

let container: HTMLElement;
let root: Root;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
const deliver = async (...messages: Array<Parameters<typeof receive>[0]>) => {
  act(() => {
    for (const message of messages) receive(message);
  });
  await settle();
};
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const texts = (selector: string) => all(selector).map((element) => element.textContent?.replace(/\s+/g, ' ').trim());
const click = async (selector: string, text = '') => {
  const element = all(selector).find((one) => one.textContent?.includes(text));
  if (!element) throw new Error(`No ${selector} with "${text}" among ${texts(selector).join(' | ')}`);
  act(() => element.click());
  await settle();
};
const server = { version: 'test', port: 7357, addresses: [] };

beforeEach(async () => {
  localStorage.clear();
  send.mockClear();
  // Lists measure what they scroll in, which this DOM lays out as nothing.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<App />));
  // The store outlives a test: as a server with nothing in it yet.
  await deliver({ t: 'init', server, sessions: [] });
  send.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const both = async () => {
  await deliver({ t: 'init', server, sessions: [PAGE, NODE] });
  await deliver({ t: 'history', sessionId: 'page', events: PAGE_EVENTS });
};

describe('which session is shown', () => {
  it('is the page’s once it connects, though its server came first, unless the user picked the server', async () => {
    await deliver({ t: 'init', server, sessions: [NODE] });
    expect(texts('.picker-button')[0]).toContain('Server');
    await deliver({ t: 'session', session: meta('elsewhere', { url: 'http://localhost:9999/' }) });
    expect(texts('.picker-button')[0]).toContain('Server');
    await deliver({ t: 'session', session: PAGE });
    expect(texts('.picker-button')[0]).toContain('Web');

    act(() => selectSession('node'));
    await deliver({ t: 'session', session: meta('page-2', { url: `${APP}/shop`, startedAt: START + 9 }) });
    expect(texts('.picker-button')[0]).toContain('Server');
  });

  it('puts the server under its page in the list, and shows the tabs a server has', async () => {
    await both();
    await click('.picker-button');
    expect(all('.picker-item').map((item) => [item.dataset.row, item.classList.contains('under')])).toEqual([
      ['page', false],
      ['node', true],
    ]);
    expect(texts('.picker-item small')[1]).toContain('Node 22.13.0 · localhost:3000');
    expect(texts('.tabs .tab')).toHaveLength(5);
    await click('.picker-item.under');
    expect(texts('.tabs .tab').map((text) => text?.split(' ')[0])).toEqual(['Logs', 'Network']);
  });
});

describe('a request of a page', () => {
  it('has a Server tab once the server’s part is known, which was asked for by itself', async () => {
    await both();
    await click('.tabs .tab', 'Network');
    await click('.net-row', '/shop');
    expect(send).toHaveBeenCalledWith({ t: 'history', sessionId: 'node', parts: true });
    expect(send.mock.calls.filter(([message]) => message.sessionId === 'node')).toHaveLength(1);
    expect(texts('.subtabs .tab')).not.toContain('Server');
    await deliver({ t: 'history', sessionId: 'node', events: SERVER_EVENTS });
    await click('.subtabs .tab', 'Server');
    expect(texts('.server-head')[0]).toContain('Server action reserveon /shopapp/actions.ts');
    expect(texts('.server-time')[0]).toContain('The server answered after 49 ms of the 55 ms the page waited; the other 6 ms');
    expect(texts('.server-side .around-item')).toEqual(['+1 mslogReserving→', '+2 msrequestGET stock.test/tea200 after 40 ms, cache hit→']);

    await click('.net-row', 'elsewhere');
    expect(texts('.subtabs .tab')).not.toContain('Server');
  });

  it('leads to the server’s rows and back', async () => {
    await both();
    await deliver({ t: 'history', sessionId: 'node', events: SERVER_EVENTS });
    await click('.tabs .tab', 'Network');
    await click('.net-row', '/shop');
    await click('.subtabs .tab', 'Server');
    await click('.server-head button', 'Show in the server');
    expect(texts('.picker-button')[0]).toContain('Server');
    expect(all('.net-row').map((row) => [row.dataset.row, row.classList.contains('under')])).toEqual([
      ['s1', false],
      ['s2', true],
      ['other', false],
    ]);
    expect(texts('.subtabs .tab')).toEqual(['Work', 'Headers', 'Around']);
    await click('.back-chip');
    expect(texts('.picker-button')[0]).toContain('Web');
    expect(texts('.server-head')[0]).toContain('Server action reserve');
  });
});

describe('a server’s own session', () => {
  it('narrows its requests by what they are', async () => {
    await deliver({ t: 'init', server, sessions: [NODE] });
    await deliver({ t: 'history', sessionId: 'node', events: SERVER_EVENTS });
    await click('.tabs .tab', 'Network');
    const shown = () => all('.net-row').map((row) => row.dataset.row);
    for (const [filter, rows] of [['Incoming', ['s1', 'other']], ['Outgoing', ['s2']], ['Actions', ['s1']], ['Pages', []], ['All', ['s1', 's2', 'other']]] as const) {
      await click('.chips .chip', filter);
      expect(shown()).toEqual(rows);
    }
    expect(texts('.net-row.under')[0]).toContain('cache hit');
    expect(container.textContent).not.toContain('Mocks');
  });
});

describe('logs', () => {
  it('of the server that React repeats are marked, lead to the original, and can be left out', async () => {
    await both();
    await deliver({ t: 'history', sessionId: 'node', events: SERVER_EVENTS });
    await click('.tabs .tab', 'Logs');
    expect(texts('.log-message')).toEqual(['Reserving', 'mine']);
    expect(texts('.log-source.env')).toEqual(['Server']);
    await click('.chip', 'From the server');
    expect(texts('.log-message')).toEqual(['mine']);
    await click('.chip', 'From the server');
    await click('.log-row .log-line', 'Reserving');
    await click('.log-link button');
    expect(texts('.picker-button')[0]).toContain('Server');
    expect(texts('.log-row.marked .log-link')[0]).toContain('While answering POST /shop · server action reserve');
  });
});
