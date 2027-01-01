// @vitest-environment happy-dom
import { applySessionEvents, emptySessionModel, type CapybaraEvent } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkPanel } from '../src/panels/NetworkPanel';
import type { SessionState } from '../src/store';

const { checkUrl } = vi.hoisted(() => ({ checkUrl: vi.fn(() => new Promise(() => {})) }));
vi.mock('../src/connection', async (original) => ({ ...(await original<typeof import('../src/connection')>()), checkUrl }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seq = 0;
const at = (ts: number, kind: CapybaraEvent['kind'], payload: object) => ({ seq: ++seq, ts, kind, payload }) as CapybaraEvent;
const sse = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const delta = (text: string) => sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });

function session(events: CapybaraEvent[], sdkVersion = '0.10.0'): SessionState {
  return {
    meta: { info: { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: sdkVersion }, startedAt: 0 }, connected: true, lastSeen: 0, eventCount: events.length },
    loaded: true,
    ...applySessionEvents(emptySessionModel(), events),
  };
}

const answer = () => [
  at(1_000, 'network.request', { id: 'chat', initiator: 'fetch', method: 'POST', url: 'http://api.test/v1/messages', headers: {} }),
  at(1_200, 'network.response', { id: 'chat', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 200, streaming: true }),
  at(1_300, 'network.chunk', { id: 'chat', text: sse('message_start', { type: 'message_start' }) + delta('Capy'), size: 150 }),
  at(3_400, 'network.chunk', { id: 'chat', text: delta('baras'), size: 90 }),
  at(3_500, 'network.response', { id: 'chat', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 200, body: { kind: 'stream', summary: 'Event stream', size: 240 }, cut: { reason: 'aborted', after: 2_500 } }),
  at(4_000, 'sse.connect', { id: 'feed', url: 'http://api.test/updates' }),
  at(4_050, 'sse.open', { id: 'feed', duration: 50 }),
  at(4_100, 'sse.events', { id: 'feed', events: [{ event: 'price', data: '{"p":1}', lastEventId: '3', at: 4_100 }] }),
  at(5_000, 'network.request', { id: 'b', initiator: 'beacon', method: 'POST', url: 'http://api.test/collect', headers: {}, body: { kind: 'text', text: 'bye' }, oneWay: true, queued: true }),
  at(5_100, 'network.request', { id: 'plain', initiator: 'fetch', method: 'GET', url: 'http://api.test/me', headers: {} }),
  at(5_150, 'network.response', { id: 'plain', status: 200, headers: {}, duration: 50 }),
];

let container: HTMLElement;
let root: Root;
const click = (element: Element | null | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const all = (selector: string) => [...container.querySelectorAll(selector)];
const find = (selector: string, text: string) => all(selector).find((element) => element.textContent?.includes(text));
const tabs = () => all('.detail .tab').map((tab) => tab.textContent);

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('net-body') || this.classList.contains('ws-list') ? 400 : 24;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, width: 900, height: 400, right: 900, bottom: 400, toJSON: () => ({}) }) as DOMRect,
  );
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('Images in the Network tab', () => {
  it("shows a React Native image as loaded or with its error status, says why it has no headers, and checks its URL", async () => {
    const images = [
      at(1_000, 'network.request', { id: 'i1', initiator: 'image', method: 'GET', url: 'https://cdn.test/a.png', headers: {}, observed: 'events' }),
      at(1_040, 'network.response', { id: 'i1', status: 0, headers: {}, duration: 40, loaded: true, body: { kind: 'binary', summary: 'Image 4×4' } }),
      at(1_100, 'network.request', { id: 'i2', initiator: 'image', method: 'GET', url: 'https://cdn.test/b.png', headers: {}, observed: 'events' }),
      at(1_130, 'network.error', { id: 'i2', message: 'Unexpected HTTP code Response{code=403, message=Forbidden}', duration: 30, status: 403 }),
    ];
    const native = session(images);
    native.meta = { ...native.meta, info: { ...native.meta.info, platform: 'ios', sdk: { name: '@capybara-devtools/react-native', version: '0.10.0' } } };
    await act(async () => root.render(<NetworkPanel session={native} />));
    expect(all('.net-row').map((row) => row.querySelector('.net-status')?.textContent)).toEqual(['loaded', '403']);
    await click(find('.net-row', '/b.png'));
    expect(tabs()).toEqual(['Headers', 'Response', 'Around']);
    expect(container.querySelector('.detail .callout strong')?.textContent).toBe('The image did not load: the server answered 403');
    await click(find('.detail button', 'Find out why'));
    expect(checkUrl).toHaveBeenCalledWith('s1', 'https://cdn.test/b.png');
  });
});

describe('Streams in the Network tab', () => {
  it('opens a streamed answer on its events, labels them, and puts the answer together', async () => {
    await act(async () => root.render(<NetworkPanel session={session(answer())} />));
    const statuses = all('.net-row').map((row) => [row.querySelector('.net-path')?.textContent, row.querySelector('.net-status')?.textContent]);
    expect(statuses).toEqual([
      ['/v1/messages', '200'],
      ['/updates', 'open'],
      ['/collect', 'sent'],
      ['/me', '200'],
    ]);

    await click(find('.net-row', '/v1/messages'));
    expect(tabs()).toEqual(['Events', 'Headers', 'Request', 'Response', 'Timing', 'Initiator', 'Around']);
    expect(container.querySelector('.ws-summary')?.textContent).toBe('3 events · 240 B · first after 300 ms · longest wait 2.10 s');
    expect(container.querySelector('.detail .callout')?.textContent).toBe('The app aborted the request after 2.50 s: what came is below.');
    expect(all('.ws-row .ev-label').map((label) => label.textContent)).toEqual(['message_start', 'content_block_delta', 'content_block_delta']);
    expect(all('.ws-row').map((row) => row.lastElementChild?.textContent)).toEqual(['+300 ms', '+300 ms', '+2.40 s']);

    await click(find('.chip', 'content_block_delta'));
    expect(all('.ws-row')).toHaveLength(2);
    await click(all('.ws-row')[1]);
    expect(container.querySelector('.ws-message .note')?.textContent).toBe('content_block_delta at +2.40 s');

    await click(find('.detail .tab', 'Response'));
    expect(container.querySelector('.gql-query')?.textContent).toBe('Capybaras');
    expect(find('.detail .note', 'Put together')?.textContent).toBe("Put together from the stream's text deltas (Anthropic Messages).");
  });

  it('shows an EventSource and a beacon with the tabs they have, and the Streams chip keeps the streams', async () => {
    await act(async () => root.render(<NetworkPanel session={session(answer())} />));
    await click(find('.net-row', '/updates'));
    expect(tabs()).toEqual(['Events', 'Headers', 'Initiator', 'Around']);
    expect(container.querySelector('.ws-summary')?.textContent).toBe('1 event · first after 100 ms · last id 3');
    await click(find('.net-row', '/collect'));
    expect(tabs()).toEqual(['Headers', 'Request', 'Initiator', 'Around']);
    await click(find('.detail .tab', 'Headers'));
    expect(find('.kv-row', 'Status')?.textContent).toBe('StatusQueued by the browser; a beacon gets no response');

    await click(find('.chip', 'Streams'));
    expect(all('.net-row .net-path').map((path) => path.textContent)).toEqual(['/v1/messages', '/updates']);
  });

  it('shows in the Response tab what a text body still arriving has brought so far', async () => {
    const poll = [
      at(1_000, 'network.request', { id: 'p', initiator: 'fetch', method: 'GET', url: 'http://api.test/poll', headers: {} }),
      at(1_500, 'network.response', { id: 'p', status: 200, headers: { 'content-type': 'text/plain' }, duration: 500, streaming: true }),
      at(1_510, 'network.chunk', { id: 'p', text: 'still ', size: 6 }),
      at(2_510, 'network.chunk', { id: 'p', text: 'thinking', size: 8 }),
    ];
    await act(async () => root.render(<NetworkPanel session={session(poll)} />));
    await click(find('.net-row', '/poll'));
    await click(find('.detail .tab', 'Response'));
    expect(container.querySelector('.detail-body pre, .detail-body .code')?.textContent).toBe('still thinking');
  });

  it('says to update an SDK that sends no parts of a stream', async () => {
    const old = [
      at(1_000, 'network.request', { id: 'chat', initiator: 'fetch', method: 'POST', url: 'http://api.test/v1/messages', headers: {} }),
      at(1_200, 'network.response', { id: 'chat', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 200, body: { kind: 'stream', summary: 'Event stream' } }),
    ];
    await act(async () => root.render(<NetworkPanel session={session(old, '0.9.0')} />));
    await click(find('.net-row', '/v1/messages'));
    expect(container.querySelector('.detail .empty')?.textContent).toBe(
      'No events of this stream@capybara-devtools/web 0.9.0 does not send them. Update it to see each event as it comes:npm install @capybara-devtools/web@latest',
    );
  });
});
