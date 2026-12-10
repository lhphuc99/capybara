// @vitest-environment happy-dom
import { applySessionEvents, emptySessionModel, type CapybaraEvent } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkPanel } from '../src/panels/NetworkPanel';
import type { SessionState } from '../src/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const text = (body: unknown) => ({ kind: 'text' as const, text: JSON.stringify(body), contentType: 'application/json' });
const events: CapybaraEvent[] = [
  {
    seq: 1,
    ts: 1,
    kind: 'network.request',
    payload: {
      id: 'g1',
      initiator: 'fetch',
      method: 'POST',
      url: 'http://api.test/graphql',
      headers: {},
      body: text({ operationName: 'GetUser', query: 'query GetUser($id: ID!) { user(id: $id) { email } }', variables: { id: 7 } }),
    },
  },
  { seq: 2, ts: 2, kind: 'network.response', payload: { id: 'g1', status: 200, headers: {}, duration: 9, body: text({ data: { user: null }, errors: [{ message: 'Forbidden', path: ['user', 'email'] }] }) } },
  { seq: 3, ts: 3, kind: 'network.request', payload: { id: 'r2', initiator: 'fetch', method: 'GET', url: 'http://api.test/users?page=2&q=ada%20l', headers: {} } },
  { seq: 4, ts: 4, kind: 'network.response', payload: { id: 'r2', status: 200, headers: {}, duration: 3 } },
];

function session(): SessionState {
  return {
    meta: { info: { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 0 }, connected: true, lastSeen: 0, eventCount: 4 },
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
const tab = (label: string) => [...container.querySelectorAll('.detail .tab')].find((element) => element.textContent === label);

beforeEach(() => {
  // happy-dom lays nothing out; the list gets height so its rows render.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('net-body') ? 400 : 26;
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

describe('GraphQL in the Network tab', () => {
  it('names the operation, warns about errors under a 200, and shows the query and variables apart', async () => {
    await act(async () => root.render(<NetworkPanel session={session()} />));
    const rows = [...container.querySelectorAll('.net-row')];
    expect(rows[0]?.querySelector('.net-path')?.textContent).toBe('/graphqlquery GetUser1 error');
    expect(rows[0]?.classList.contains('tone-warn')).toBe(true);
    expect(rows[1]?.classList.contains('tone-ok')).toBe(true);

    await click(rows[0]);
    expect(container.querySelector('.detail .callout')?.textContent).toBe(
      'The answer holds an error under status 200 (GraphQL errors):Forbidden (at user.email)',
    );
    await click(tab('Request'));
    expect(container.querySelector('.gql-query')?.textContent).toBe('query GetUser($id: ID!) { user(id: $id) { email } }');
    expect([...container.querySelectorAll('.detail h3')].map((heading) => heading.textContent)).toEqual(['Operation', 'Query', 'Variables', 'Body as sent']);

    await click(container.querySelectorAll('.net-row')[1]);
    await click(tab('Headers'));
    const section = [...container.querySelectorAll('.detail .section')].find((element) => element.querySelector('h3')?.textContent === 'Query parameters');
    expect([...(section?.querySelectorAll('.kv-row') ?? [])].map((row) => row.textContent)).toEqual(['page2', 'qada l']);

    await click([...container.querySelectorAll('.chip')].find((chip) => chip.textContent === 'Failed'));
    expect([...container.querySelectorAll('.net-row .net-path')].map((path) => path.textContent)).toEqual(['/graphqlquery GetUser1 error']);
  });
});
