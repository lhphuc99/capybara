// @vitest-environment happy-dom
import { applySessionEvents, emptySessionModel, type CapybaraEvent, type EventPayloads } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogsPanel } from '../src/panels/LogsPanel';
import { NetworkPanel } from '../src/panels/NetworkPanel';
import type { SessionState } from '../src/store';

const { networkCommand } = vi.hoisted(() => ({ networkCommand: vi.fn() }));
vi.mock('../src/connection', () => ({ send: vi.fn(() => true), networkCommand }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seq = 0;
const event = <K extends keyof EventPayloads>(kind: K, payload: EventPayloads[K]): CapybaraEvent => ({ seq: ++seq, ts: 1_000 + seq, kind, payload }) as CapybaraEvent;
const page = 'http://localhost:5173/';
const loaded = (id: string, url: string, resource: EventPayloads['network.request']['resource'], extra: Partial<EventPayloads['network.request']> = {}) => [
  event('network.request', { id, initiator: resource === 'fetch' ? 'fetch' : resource === 'image' ? 'image' : 'other', method: 'GET', url, headers: {}, resource, ...extra }),
  event('network.response', { id, status: 200, headers: {}, duration: 5 }),
];

function session(events: CapybaraEvent[]): SessionState {
  return {
    meta: {
      info: { id: 'c1', appName: 'Yuzu Market', platform: 'web', sdk: { name: 'chrome', version: '0.12.0' }, startedAt: 0, url: page },
      connected: true,
      lastSeen: 0,
      eventCount: events.length,
    },
    loaded: true,
    ...applySessionEvents(emptySessionModel(), events),
  };
}

let container: HTMLElement;
let root: Root;
const click = (element: Element | null | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const rows = () => [...container.querySelectorAll('.net-row')];
const chip = (label: string) => [...container.querySelectorAll('.chip')].find((element) => element.textContent === label);
const tab = (label: string) => [...container.querySelectorAll('.detail .tab')].find((element) => element.textContent === label);
const headings = () => [...container.querySelectorAll('.detail h3')].map((heading) => heading.textContent);

beforeEach(() => {
  // happy-dom lays nothing out; the lists get height so their rows render.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('net-body') || this.classList.contains('log-list') ? 400 : 26;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, width: 900, height: 400, right: 900, bottom: 400, toJSON: () => ({}) }) as DOMRect,
  );
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  networkCommand.mockReset();
});

describe('the Network tab of a page read through Chrome', () => {
  it('narrows the list by kind, and leaves the dev server’s modules out unless asked', async () => {
    const events = [
      ...loaded('doc', page, 'document'),
      ...loaded('client', 'http://localhost:5173/@vite/client', 'script'),
      ...loaded('app', 'http://localhost:5173/src/App.tsx', 'script'),
      ...loaded('css', 'http://localhost:5173/src/index.css', 'stylesheet'),
      ...loaded('api', 'http://localhost:5173/api/cart', 'fetch'),
      ...loaded('img', 'https://images.example.com/tea.webp', 'image'),
    ];
    await act(async () => root.render(<NetworkPanel session={session(events)} />));
    // Streams and Failed stay in the toolbar; the kinds have their row.
    expect([...container.querySelectorAll('.toolbar:not(.net-types) .chip')].map((element) => element.textContent)).toEqual(['Headers & bodies', 'Streams', 'Failed']);
    expect([...container.querySelectorAll('.net-types .chip')].map((element) => element.textContent)).toEqual(['All', 'Fetch/XHR', 'Doc', 'CSS', 'JS', 'Font', 'Img', 'Media', 'WS', 'Other']);
    const toggle = container.querySelector<HTMLInputElement>('.net-dev-toggle input')!;
    expect(container.querySelector('.net-dev-toggle')?.textContent).toBe('Hide the dev server’s modules (3)');
    expect(toggle.checked).toBe(true);
    expect(rows().map((row) => row.children[4]!.textContent)).toEqual(['document', 'fetch', 'image']);

    await click(toggle);
    expect(rows()).toHaveLength(6);
    await click(chip('JS'));
    expect(rows().map((row) => row.querySelector('.net-path')?.textContent)).toEqual(['/@vite/client', '/src/App.tsx']);
    // The choice holds for the next page.
    expect(localStorage.getItem('capybara:network-group')).toBe('js');
  });

  it('shows a request’s redirects, preflight, wire headers and cookies', async () => {
    const events = [
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'PUT', url: 'http://api.localhost/cart', headers: { accept: '*/*' }, resource: 'fetch' }),
      event('network.redirect', {
        id: 'r1',
        hop: { url: 'http://api.localhost/cart', method: 'PUT', status: 307, location: 'http://api.localhost/v2/cart', requestHeaders: { Cookie: 'a=1' }, responseHeaders: { location: '/v2/cart' }, duration: 6 },
      }),
      event('network.preflight', {
        id: 'r1',
        status: 204,
        statusText: 'No Content',
        requestHeaders: { 'Access-Control-Request-Method': 'PUT' },
        responseHeaders: { 'access-control-allow-origin': page.slice(0, -1), 'access-control-allow-methods': 'PUT', 'access-control-max-age': '600' },
        duration: 12,
      }),
      event('network.extra', {
        id: 'r1',
        requestHeaders: { accept: '*/*', Cookie: 'session=s1', Host: 'api.localhost' },
        cookies: [
          { name: 'session', value: 's1', httpOnly: true, sameSite: 'Lax' },
          { name: 'promo', value: 'x', blocked: ['SameSiteStrict'] },
        ],
      }),
      event('network.response', { id: 'r1', status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, duration: 40 }),
      event('network.extra', {
        id: 'r1',
        responseHeaders: { 'content-type': 'application/json', 'set-cookie': 'cart=c_89; Path=/\nbad=1; Domain=example.com' },
        status: 200,
        setCookies: [
          { line: 'cart=c_89; Path=/', name: 'cart' },
          { line: 'bad=1; Domain=example.com', name: 'bad', blocked: ['InvalidDomain'] },
        ],
      }),
    ];
    await act(async () => root.render(<NetworkPanel session={session(events)} />));
    expect(rows()[0]?.querySelector('.net-path')?.textContent).toBe('/cart1 redirectpreflight');
    await click(rows()[0]);
    await click(tab('Headers'));
    expect(headings()).toEqual(['Redirects', 'Preflight', 'Asked for', 'Allowed', 'General', 'Response headersas received by the browser', 'Request headersas sent by the browser']);
    expect([...container.querySelectorAll('.hop')].map((hop) => hop.textContent)).toEqual([
      '1307/cart6 msLocation: /v2/cart · Headers ▸',
      '2200/v2/cart34 msThe headers below are this answer’s',
    ]);
    expect(container.querySelector('.hop-lead')?.textContent).toBe('The browser asked first, with OPTIONS: 204 No Content in 12 ms, before this request.');
    expect(container.textContent).toContain('For the next 10 minutes the browser reuses this answer');

    await click(tab('Cookies'));
    expect(headings()).toEqual(['Sent with the request 1', 'Not sent 1', 'Set by the response 1', 'Refused 1']);
    const cells = [...container.querySelectorAll('.cookie-table tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent));
    expect(cells).toEqual([
      ['session', 's1', 'HttpOnly · Lax'],
      ['promo', 'x', 'SameSite=Strict, and the request comes from another site'],
      ['cart', 'c_89', 'Path=/'],
      ['bad=1; Domain=example.com', 'Its Domain is not this site’s'],
    ]);
  });

  it('says why CORS blocked a request and what the server answered, with nothing left to find out', async () => {
    const events = [
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://api.localhost/cart', headers: {}, resource: 'fetch' }),
      event('network.extra', { id: 'r1', status: 200, responseHeaders: { 'content-type': 'application/json' } }),
      event('network.error', {
        id: 'r1',
        message: 'Blocked by CORS: the answer has no Access-Control-Allow-Origin',
        duration: 9,
        cause: 'cross-origin',
        corsError: 'MissingAllowOriginHeader',
        netError: 'net::ERR_FAILED',
      }),
    ];
    await act(async () => root.render(<NetworkPanel session={session(events)} />));
    await click(rows()[0]);
    await click(tab('Response'));
    expect(container.querySelector('.detail .callout')?.textContent).toBe(
      'Blocked by CORSThe browser kept the answer from the page: the answer has no Access-Control-Allow-Origin. The server did answer, with 200; its headers are in the Headers tab.',
    );
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Find out why')).toBe(false);
    await click(tab('Headers'));
    expect(container.textContent).toContain('Server answered200, which the browser kept from the page');
  });

  it('reads a script’s body when asked', async () => {
    networkCommand.mockResolvedValue({ kind: 'text', text: 'export const a = 1;', size: 19, contentType: 'text/javascript' });
    const events = [
      event('network.request', { id: 's1', initiator: 'other', method: 'GET', url: 'https://cdn.example.com/lib.js', headers: {}, resource: 'script' }),
      event('network.response', { id: 's1', status: 200, headers: {}, duration: 5, body: { kind: 'unknown', summary: 'Not read yet', lazy: true } }),
    ];
    await act(async () => root.render(<NetworkPanel session={session(events)} />));
    await click(rows()[0]);
    await click(tab('Response'));
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Read the body'));
    expect(networkCommand).toHaveBeenCalledWith('c1', 'body', { id: 's1' });
    expect(container.querySelector('.detail pre')?.textContent).toBe('export const a = 1;');
  });

  it('opens the request a browser log is about', async () => {
    const events = [
      ...loaded('a', 'http://localhost:5173/api/a', 'fetch'),
      ...loaded('missing', 'http://localhost:5173/missing', 'fetch'),
      event('log', { level: 'error', source: 'browser', args: ['Failed to load resource: the server responded with a status of 404 (Not Found)', 'http://localhost:5173/missing'], request: 'missing' }),
    ];
    const state = session(events);
    await act(async () =>
      root.render(
        <>
          <LogsPanel session={state} />
          <NetworkPanel session={state} />
        </>,
      ),
    );
    expect(container.querySelector('.log-source')?.textContent).toBe('browser');
    await act(async () => {
      (container.querySelector('.log-request') as HTMLElement).click();
      // The store tells its listeners on the next frame.
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(container.querySelector('.net-row.selected .net-path')?.textContent).toBe('/missing');
  });
});
