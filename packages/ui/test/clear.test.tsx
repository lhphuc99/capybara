// @vitest-environment happy-dom
import { emptyPerfSlice, type CapybaraEvent, type SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionPicker } from '../src/components/SessionPicker';
import { LogsPanel } from '../src/panels/LogsPanel';
import { NetworkPanel } from '../src/panels/NetworkPanel';
import { receive, useStore, type SessionState } from '../src/store';

const { send } = vi.hoisted(() => ({ send: vi.fn(() => true) }));
vi.mock('../src/connection', () => ({ send }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const meta: SessionMeta = {
  info: { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1 },
  connected: true,
  lastSeen: 1,
  eventCount: 6,
};
const log = (seq: number): CapybaraEvent => ({ seq, ts: seq, kind: 'log', payload: { level: 'log', source: 'console', args: [`#${seq}`] } });
const request = (seq: number): CapybaraEvent => ({
  seq,
  ts: seq,
  kind: 'network.request',
  payload: { id: `r${seq}`, initiator: 'fetch', method: 'GET', url: `http://api.test/${seq}`, headers: {} },
});
const socket = (seq: number, kind: 'ws.connect' | 'ws.open' | 'ws.message', extra: object = {}) =>
  ({ seq, ts: seq, kind, payload: { id: 'ws1', url: 'ws://api.test/live', ...extra } }) as CapybaraEvent;

function Probe() {
  const session = useStore((s) => s.sessions.s1);
  if (!session) return <p>none</p>;
  const sockets = session.network.filter((entry) => entry.socket);
  return (
    <p>
      logs {session.logs.length}, requests {session.network.length - sockets.length}, sockets {sockets.length} with{' '}
      {sockets.reduce((sum, entry) => sum + entry.socket!.messages.length, 0)} messages
    </p>
  );
}

let container: HTMLElement;
let root: Root;
const text = () => container.textContent;
// The store tells React at most once per 16 ms.
const deliver = (message: Parameters<typeof receive>[0]) =>
  act(async () => {
    receive(message);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
const button = (label: string) => [...container.querySelectorAll('button')].find((element) => element.textContent?.trim().startsWith(label));
const click = (element: Element | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });

beforeEach(() => {
  send.mockClear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Clear', () => {
  it("clears each tab's part on its own, and keeps sockets still open without their messages", async () => {
    act(() => root.render(<Probe />));
    await deliver({ t: 'init', server: { version: 'test', port: 7357, addresses: [] }, sessions: [meta] });
    const events = [log(1), request(2), socket(3, 'ws.connect'), socket(4, 'ws.open', { duration: 1 }), socket(5, 'ws.message', { direction: 'received', data: { kind: 'text', text: 'hi', size: 2 } })];
    await deliver({ t: 'history', sessionId: 's1', events });
    expect(text()).toBe('logs 1, requests 1, sockets 1 with 1 messages');

    await deliver({ t: 'cleared', sessionId: 's1', scope: 'logs' });
    expect(text()).toBe('logs 0, requests 1, sockets 1 with 1 messages');

    await deliver({ t: 'events', sessionId: 's1', events: [log(6)] });
    await deliver({ t: 'cleared', sessionId: 's1', scope: 'network' });
    expect(text()).toBe('logs 1, requests 0, sockets 1 with 0 messages');

    await deliver({ t: 'events', sessionId: 's1', events: [request(7)] });
    await deliver({ t: 'cleared', sessionId: 's1' });
    expect(text()).toBe('logs 0, requests 0, sockets 1 with 0 messages');
  });

  it('keeps an EventSource and a response still streaming without what came, and goes on parsing the stream', async () => {
    let seen: SessionState | undefined;
    function Capture() {
      seen = useStore((s) => s.sessions.s1);
      return null;
    }
    act(() => root.render(<Capture />));
    await deliver({ t: 'init', server: { version: 'test', port: 7357, addresses: [] }, sessions: [meta] });
    const at = (seq: number, kind: CapybaraEvent['kind'], payload: object) => ({ seq, ts: seq, kind, payload }) as CapybaraEvent;
    await deliver({
      t: 'history',
      sessionId: 's1',
      events: [
        at(1, 'network.request', { id: 'chat', initiator: 'fetch', method: 'POST', url: 'http://api.test/chat', headers: {} }),
        at(2, 'network.response', { id: 'chat', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 5, streaming: true }),
        // Cut in the middle of the second event.
        at(3, 'network.chunk', { id: 'chat', text: 'data: one\n\ndata: tw', size: 20 }),
        at(4, 'sse.connect', { id: 'feed', url: 'http://api.test/feed' }),
        at(5, 'sse.open', { id: 'feed', duration: 2 }),
        at(6, 'sse.events', { id: 'feed', events: [{ event: 'message', data: 'x', lastEventId: '', at: 6 }] }),
        request(7),
      ],
    });
    await deliver({ t: 'cleared', sessionId: 's1', scope: 'network' });
    await deliver({ t: 'events', sessionId: 's1', events: [at(8, 'network.chunk', { id: 'chat', text: 'o\n\n', size: 3 })] });
    const { network } = seen!;
    expect(network.map((entry) => entry.id)).toEqual(['chat', 'feed']);
    expect(network[0]!.stream).toMatchObject({ received: 1, bytes: 3 });
    expect(network[0]!.stream!.events.map((event) => event.data)).toEqual(['two']);
    expect(network[1]!.stream).toMatchObject({ received: 0, events: [] });
  });

  it('asks for the tab its button is in, and for everything from the app menu', async () => {
    const session = { meta, loaded: true, lastSeq: 2, logs: [], network: [], storageVersions: {}, state: {} as SessionState['state'], perf: emptyPerfSlice(), sites: new Map(), threads: {}, } as SessionState;
    const withLog = { ...session, logs: [{ seq: 1, ts: 1, level: 'log' as const, source: 'console' as const, args: ['#1'] }] };
    await act(async () => root.render(<LogsPanel session={withLog} />));
    await click(button('Clear'));
    expect(send).toHaveBeenLastCalledWith({ t: 'clear', sessionId: 's1', scope: 'logs' });

    const withRequest = {
      ...session,
      network: [{ id: 'r2', seq: 2, ts: 2, initiator: 'fetch' as const, method: 'GET', url: 'http://api.test/2', requestHeaders: {}, state: 'pending' as const }],
    };
    await act(async () => root.render(<NetworkPanel session={withRequest} />));
    await click(button('Clear'));
    expect(send).toHaveBeenLastCalledWith({ t: 'clear', sessionId: 's1', scope: 'network' });

    await act(async () => root.render(<SessionPicker sessions={{ s1: session }} selectedId="s1" />));
    await click(container.querySelector('.picker-button') ?? undefined);
    await click(button('Clear everything recorded for Shop'));
    expect(send).toHaveBeenLastCalledWith({ t: 'clear', sessionId: 's1' });
    expect(container.querySelector('.picker-menu')).toBeNull();
  });
});
