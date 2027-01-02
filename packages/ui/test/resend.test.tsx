// @vitest-environment happy-dom
import { perfAppKey, type CapybaraEvent, type MockRule, type SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const command = vi.hoisted(() => vi.fn());
const mockCommand = vi.hoisted(() => vi.fn());
const never = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock('../src/connection', () => ({
  send: vi.fn(() => true),
  command,
  mockCommand,
  stateCommand: vi.fn(never),
  storageCommand: vi.fn(never),
  adapterCommand: vi.fn(never),
  networkCommand: vi.fn(never),
  perfCommand: vi.fn(never),
  appCommand: vi.fn(never),
  locate: vi.fn(async () => []),
}));

const { App } = await import('../src/App');
const { forgetAll } = await import('../src/keep');
const { receive } = await import('../src/store');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'http://localhost:5173/';
const info = { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.13.0' }, startedAt: 0, url: PAGE, plugins: ['network', 'mock', 'resend'] } as SessionMeta['info'];
const meta = (extra: Partial<SessionMeta['info']> = {}, connected = true): SessionMeta => ({ info: { ...info, ...extra }, connected, lastSeen: 0, eventCount: 1 });

let seq = 0;
const event = (kind: string, payload: object) => ({ seq: ++seq, ts: seq, kind, payload }) as CapybaraEvent;
const save = (id: string, extra: object = {}) => [
  event('network.request', { id, initiator: 'fetch', method: 'POST', url: `${PAGE}api/cart`, headers: { 'content-type': 'application/json', authorization: '[redacted]' }, body: { kind: 'text', text: '{"id":1}' }, ...extra }),
  event('network.response', { id, status: 200, headers: {}, duration: 4, body: { kind: 'text', text: '{"ok":true}' } }),
];

let container: HTMLElement;
let root: Root;
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const button = (text: string, within = '') => all(`${within} button`).find((one) => one.textContent!.trim().startsWith(text)) as HTMLButtonElement | undefined;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
const press = async (text: string, within?: string) => {
  const found = button(text, within);
  if (!found) throw new Error(`No button "${text}" among ${all('button').map((one) => one.textContent).join(' | ')}`);
  await act(async () => found.click());
  await settle();
};
const field = (label: string) => all('.mock-form input, .mock-form textarea').find((one) => one.getAttribute('aria-label') === label || one.closest('label')?.textContent?.trim().startsWith(label)) as HTMLInputElement | undefined;
const fill = (label: string, value: string) =>
  act(async () => {
    const one = field(label)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(one), 'value')!.set!.call(one, value);
    one.dispatchEvent(new Event('input', { bubbles: true }));
  });
const row = async (index: number) => {
  await act(async () => all('.net-row')[index]!.click());
  await settle();
};

async function open(session: SessionMeta = meta(), { server = {}, events = save('r1') }: { server?: object; events?: CapybaraEvent[] } = {}) {
  receive({ t: 'init', server: { version: '0.13.0', port: 1, addresses: [], mock: true, ...server }, sessions: [session] } as never);
  receive({ t: 'history', sessionId: session.info.id, events });
  await act(async () => root.render(<App />));
  await settle();
  await act(async () => all('.topbar .tab')[1]!.click());
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  forgetAll();
  seq = 0;
  command.mockReset().mockResolvedValue({ id: 'r2' });
  mockCommand.mockReset().mockResolvedValue(undefined);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('sending a request again', () => {
  it('starts as it was, goes as it is edited, and opens once the app has made it', async () => {
    await open();
    await row(0);
    await press('Resend');
    expect([field('Method')!.value, field('Address')!.value, field('Headers')!.value, field('Body')!.value]).toEqual(['POST', `${PAGE}api/cart`, 'content-type: application/json\nauthorization: [redacted]', '{\n  "id": 1\n}']);
    expect(container.querySelector('.mock-form')!.textContent).toContain('puts the values it hides back itself');
    await fill('Body', '{\n  "id": 2\n}');
    await press('Send', '.pane-actions');
    expect(command.mock.calls).toEqual([['s1', 'resend', 'send', { url: `${PAGE}api/cart`, method: 'POST', headers: { 'content-type': 'application/json', authorization: '[redacted]' }, body: '{"id":2}', of: 'r1' }]]);
    // The answer to the command comes before what the app recorded.
    expect(button('Sending…')).toMatchObject({ disabled: true });
    await act(async () => receive({ t: 'events', sessionId: 's1', events: save('r2', { resent: { of: 'r1' } }) }));
    await settle();
    expect(container.querySelector('.mock-form')).toBeNull();
    expect(container.querySelector('.detail')!.textContent).toContain('Sent again from Capybara, after an earlier request.');
    expect(all('.net-row').map((one) => one.textContent!.includes('resent'))).toEqual([false, true]);
    await press('Show that one');
    expect(container.querySelector('.detail')!.textContent).not.toContain('Sent again');
  });

  it('says what is wrong before it goes, and why the app refused it', async () => {
    await open();
    await row(0);
    await press('Resend');
    await fill('Method', 'GET');
    expect(button('Send', '.pane-actions')).toMatchObject({ disabled: true });
    expect(container.querySelector('[role=alert]')!.textContent).toBe('A GET request has no body');
    await fill('Body', '');
    command.mockRejectedValueOnce(new Error('The app did not answer in time'));
    await press('Send', '.pane-actions');
    expect(container.querySelector('[role=alert]')!.textContent).toBe('The app did not answer in time');
    expect(button('Send', '.pane-actions')).toMatchObject({ disabled: false });
    expect(command.mock.calls[0]![3]).not.toHaveProperty('body');
  });

  it('closes, saying so, when the app does not record the address', async () => {
    command.mockResolvedValue({ withheld: ['authorization'] });
    await open();
    await row(0);
    await press('Resend');
    await press('Send', '.pane-actions');
    expect(container.querySelector('.mock-form')).toBeNull();
    expect(document.body.textContent).toContain('does not record requests to this address');
  });

  it('is offered where the app can, to who may', async () => {
    await open(meta({ plugins: ['network', 'mock'] }));
    await row(0);
    expect(button('Resend')).toBeUndefined();
    act(() => root.unmount());
    for (const [session, server, why] of [
      [meta(), { mock: false }, 'Only the computer Capybara runs on'],
      [meta({}, false), {}, 'not connected'],
    ] as const) {
      root = createRoot(container);
      forgetAll();
      await open(session, { server });
      await row(0);
      expect(button('Resend')).toMatchObject({ disabled: true, title: expect.stringContaining(why) });
      if (session.connected) act(() => root.unmount());
    }
  });

  it('keeps a request being edited from going out of another app', async () => {
    await open();
    await row(0);
    await press('Resend');
    act(() => root.unmount());
    root = createRoot(container);
    await open(meta({ id: 's2', appName: 'Admin', url: 'http://localhost:4000/' }));
    expect(container.querySelector('.mock-form')).toBeNull();
  });
});

describe('mocks as a file', () => {
  const rule = (extra: Partial<MockRule> = {}): MockRule => ({ id: 'm1', enabled: true, match: { kind: 'exact', url: '/api/cart' }, action: 'respond', status: 200, body: '{"items":[]}', by: 'ui', at: 1, ...extra });
  const tell = async (rules: MockRule[]) => {
    await act(async () => receive({ t: 'mocks', app: perfAppKey(info), rules }));
    await settle();
  };
  const choose = async (name: string, text: string) => {
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([text], name)] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    await settle();
  };
  const file = (app = 'Shop') => JSON.stringify({ capybaraMocks: 1, app, rules: [{ url: '/a', action: 'fail' }, { url: '/b', json: [] }] });
  const loaded = [{ match: { kind: 'exact', url: '/a' }, action: 'fail' }, { match: { kind: 'exact', url: '/b' }, action: 'respond', status: 200, body: '[]' }];

  it('are saved as they read, under the app’s name', async () => {
    let saved: Blob | undefined;
    let name = '';
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved = blob as Blob;
      return 'blob:x';
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      name = this.download;
    });
    await open();
    await tell([rule()]);
    await press('Mocks', '.toolbar');
    await press('Save to file');
    expect(name).toBe('shop.mocks.json');
    expect(JSON.parse(await saved!.text())).toEqual({ capybaraMocks: 1, app: 'Shop', rules: [{ url: '/api/cart', action: 'respond', status: 200, json: { items: [] } }] });
  });

  it('come back at once where there are none, and ask where there are some', async () => {
    await open();
    await press('Mocks', '.toolbar');
    expect(button('Save to file')).toBeUndefined();
    await choose('shop.mocks.json', file());
    expect(mockCommand.mock.calls.at(-1)![1]).toEqual({ op: 'load', rules: loaded });
    await tell([rule()]);
    await choose('shop.mocks.json', file());
    expect(mockCommand).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.mock-files .callout')!.textContent).toContain('shop.mocks.json has 2 mocks.');
    await press('Replace the one here');
    expect(mockCommand.mock.calls.at(-1)![1]).toEqual({ op: 'load', rules: loaded, replace: true });
    expect(container.querySelector('.mock-files .callout')).toBeNull();
    await choose('other.json', file('Admin'));
    expect(container.querySelector('.mock-files .callout')!.textContent).toContain('saved from Admin');
    await press('Add to them');
    expect(mockCommand.mock.calls.at(-1)![1]).toEqual({ op: 'load', rules: loaded });
  });

  it('say what is wrong with a file, and change nothing', async () => {
    await open();
    await press('Mocks', '.toolbar');
    await choose('tsconfig.json', '{"compilerOptions":{}}');
    expect(container.querySelector('.mock-files [role=alert]')!.textContent).toBe('tsconfig.json: It is not a file of Capybara mocks');
    await choose('mine.json', '{"capybaraMocks":1,"rules":[{"url":"/a","status":1}]}');
    expect(container.querySelector('.mock-files [role=alert]')!.textContent).toContain('mine.json: Rule 1 (/a): The status');
    expect(mockCommand).not.toHaveBeenCalled();
  });
});
