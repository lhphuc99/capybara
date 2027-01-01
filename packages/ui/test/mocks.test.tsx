// @vitest-environment happy-dom
import { perfAppKey, ruleFromRequest, type CapybaraEvent, type MockBook, type MockOp, type MockRule, type SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCommand = vi.hoisted(() => vi.fn());
const never = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock('../src/connection', () => ({
  send: vi.fn(() => true),
  stateCommand: vi.fn(never),
  storageCommand: vi.fn(never),
  adapterCommand: vi.fn(never),
  networkCommand: vi.fn(never),
  perfCommand: vi.fn(never),
  appCommand: vi.fn(never),
  locate: vi.fn(async () => []),
  mockCommand,
}));

const { App } = await import('../src/App');
const { draftOf, emptyForm, formOf } = await import('../src/mocks');
const { forgetAll } = await import('../src/keep');
const { receive } = await import('../src/store');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = 'http://localhost:5173/';
const info = { id: 's1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.12.0' }, startedAt: 0, url: PAGE, plugins: ['network', 'mock'] } as SessionMeta['info'];
const meta = (extra: Partial<SessionMeta['info']> = {}): SessionMeta => ({ info: { ...info, ...extra }, connected: true, lastSeen: 0, eventCount: 1 });
const rule = (extra: Partial<MockRule> = {}): MockRule => ({ id: 'm1', enabled: true, match: { kind: 'exact', url: '/api/cart', method: ['GET'] }, action: 'respond', status: 500, by: 'ui', at: 1, ...extra });

let seq = 0;
const event = (kind: string, payload: object) => ({ seq: ++seq, ts: seq, kind, payload }) as CapybaraEvent;
const request = (id: string, path: string, body = '{"items":[1]}') => [
  event('network.request', { id, initiator: 'fetch', method: 'GET', url: `${PAGE}${path}`, headers: {} }),
  event('network.response', { id, status: 200, headers: { 'content-type': 'application/json', 'content-length': '13', date: 'now', 'x-a': '1' }, duration: 4, body: { kind: 'text', text: body, size: body.length } }),
];

let container: HTMLElement;
let root: Root;
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const button = (text: string, within = '') => all(`${within} button`).find((one) => one.textContent!.trim().startsWith(text) || one.getAttribute('aria-label') === text);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
const press = async (text: string, within?: string) => {
  const found = button(text, within);
  if (!found) throw new Error(`No button "${text}" among ${all('button').map((one) => one.textContent).join(' | ')}`);
  await act(async () => found.click());
  await settle();
};
const fill = async (label: string, value: string) => {
  const field = all('.mock-form input, .mock-form textarea, .mock-form select').find((one) => one.getAttribute('aria-label') === label || one.closest('label')?.textContent?.trim().startsWith(label)) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};
const tell = async (book: MockBook) => {
  await act(async () => receive({ t: 'mocks', app: perfAppKey(info), ...book }));
  await settle();
};
const row = async (path: string) => {
  await act(async () => all('.net-row').find((one) => one.title.endsWith(path))!.click());
  await settle();
};

async function open(session: SessionMeta = meta(), server: object = {}) {
  receive({ t: 'init', server: { version: '0.12.0', port: 1, addresses: [], mock: true, ...server }, sessions: [session] } as never);
  receive({ t: 'history', sessionId: 's1', events: [...request('r1', 'api/cart?page=2'), ...request('r2', 'api/users')] });
  await act(async () => root.render(<App />));
  await settle();
  await act(async () => all('.topbar .tab')[1]!.click());
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  forgetAll();
  seq = 0;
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
const asked = () => mockCommand.mock.calls.map(([, op]) => op as MockOp);

describe('a mock made from a request', () => {
  it('starts as the answer it got, and is kept as it is changed', async () => {
    await open();
    await row('api/cart?page=2');
    await press('Mock', '.pane-actions');
    await press('Mock this answer…');
    expect(all('.mock-form input.mock-wide')[0]).toMatchObject({ value: '/api/cart' });
    await fill('Status', '503');
    await fill('Body', '{\n  "items": []\n}');
    await press('Save');
    expect(asked()).toEqual([{ op: 'set', rule: { match: { kind: 'exact', url: '/api/cart', method: ['GET'] }, action: 'respond', status: 503, headers: { 'content-type': 'application/json', 'x-a': '1' }, body: '{"items":[]}', by: 'ui' } }]);
    // The list of rules, where the new one will be.
    expect(container.querySelector('.mocks .detail-head')?.textContent).toContain('Mocks');
  });

  it('can be one step: fail the next, delay, block', async () => {
    await open();
    for (const [label, expected] of [
      ['Fail the next one', { action: 'fail', times: 1 }],
      ['Delay by 2 s', { action: 'delay', delayMs: 2_000 }],
      ['Block', { action: 'block' }],
    ] as const) {
      if (!container.querySelector('.detail')) await row('api/users');
      await press('Mock', '.pane-actions');
      await press(label);
      expect(asked().at(-1)).toEqual({ op: 'set', rule: { match: { kind: 'exact', url: '/api/users', method: ['GET'] }, by: 'ui', ...expected } });
    }
  });

  it('is not offered where nothing can answer, and says who may where this computer is another', async () => {
    await open(meta({ plugins: ['network'] }));
    await row('api/users');
    expect(button('Mock', '.pane-actions')).toBeUndefined();
    await press('Mocks');
    expect(container.querySelector('.mocks .callout')?.textContent).toContain('@capybara-devtools/web 0.12');
    act(() => root.unmount());
    root = createRoot(container);
    forgetAll();
    await open(meta(), { mock: false });
    await tell({ rules: [rule()] });
    await row('api/users');
    expect((button('Mock', '.pane-actions') as HTMLButtonElement).disabled).toBe(true);
    await press('Mocks');
    expect(all('.mock-rule button, .mock-rule input, .mock-switch input').every((one) => (one as HTMLButtonElement).disabled)).toBe(true);
    expect(container.querySelector('.mock-line')?.textContent).toBe('GET/api/cart→ 500');
  });
});

describe('the editor', () => {
  it('says what is wrong with a rule and does not save it', async () => {
    await open();
    await press('Mocks');
    await press('New mock');
    expect(button('Save')).toMatchObject({ disabled: true });
    await fill('Address', '/');
    expect(container.querySelector('.mock-form .callout')?.textContent).toContain('every request');
    await fill('Status', '99');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('200 to 599');
    await press('Delay');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('how long');
    await fill('Wait', '1500');
    await press('Save');
    expect(asked()).toEqual([{ op: 'set', rule: { match: { kind: 'contains', url: '/' }, action: 'delay', delayMs: 1_500, by: 'ui' } }]);
  });

  it('keeps what was typed when the server refuses it, or another tab is looked at', async () => {
    await open();
    await press('Mocks');
    await press('New mock');
    await fill('Address', '/api/x');
    mockCommand.mockRejectedValueOnce(new Error('An app has at most 50 rules: remove one first'));
    await press('Save');
    await act(async () => all('.topbar .tab')[0]!.click());
    await act(async () => all('.topbar .tab')[1]!.click());
    await settle();
    expect(all('.mock-form input.mock-wide')[0]).toMatchObject({ value: '/api/x' });
  });
});

describe('the rules of an app', () => {
  it('are listed with what they do and the requests they were for, and told of at the top of every tab', async () => {
    await open();
    await tell({ rules: [rule({ times: 3, used: 1 }), rule({ id: 'm2', enabled: false, action: 'delay', delayMs: 2_000, by: 'mcp', note: 'A slow cart' })] });
    expect(container.querySelector('.mocks-chip')?.textContent).toBe('Mocks on 1');
    await act(async () => receive({ t: 'events', sessionId: 's1', events: [event('network.mock', { id: 'r1', rule: 'm1', action: 'respond', label: 'GET /api/cart → 500' }), event('network.mock', { id: 'r2', rule: 'm2', action: 'skipped', label: 'x', why: 'An event stream cannot be given another body.' })] }));
    await settle();
    expect(all('.net-tag.mocked').map((one) => one.textContent)).toEqual(['mocked', 'not mocked']);

    await act(async () => all('.topbar .tab')[0]!.click());
    await act(async () => container.querySelector<HTMLElement>('.mocks-chip')!.click());
    await settle();
    expect(all('.mock-rule').map((one) => one.querySelector('.mock-what')!.textContent)).toEqual(['GET/api/cart→ 500this address · for 2 more requests · 1 request', 'GET/api/cart+2 sthis address · set by an assistantA slow cart']);
    // Only the requests of that rule.
    await press('1 request');
    expect(all('.net-row').map((one) => one.title)).toEqual([`${PAGE}api/cart?page=2`]);
    await press('Mocked');
    expect(all('.net-row')).toHaveLength(2);

    await act(async () => all('.mock-rule input')[0]!.click());
    await act(async () => container.querySelector<HTMLElement>('.mock-switch input')!.click());
    await act(async () => all('.mock-rule button[aria-label^=Remove]')[1]!.click());
    await press('Remove all');
    expect(asked()).toEqual([{ op: 'disable', ruleId: 'm1' }, { op: 'off' }, { op: 'remove', ruleId: 'm2' }, { op: 'clear' }]);
    await tell({ rules: [rule()], off: true });
    expect(container.querySelector('.mocks-chip')).toBeNull();
  });

  it('are a press away from a request they were for', async () => {
    await open();
    await tell({ rules: [rule({ note: 'kept' })] });
    await act(async () => receive({ t: 'events', sessionId: 's1', events: [event('network.mock', { id: 'r1', rule: 'm1', action: 'respond', label: 'GET /api/cart → 500' })] }));
    await settle();
    await row('api/cart?page=2');
    expect(container.querySelector('.mock-said')?.textContent).toContain('Answered by a mock: GET /api/cart → 500');
    await press('Edit it');
    await fill('Status', '404');
    await press('Save');
    expect(asked()).toEqual([{ op: 'set', rule: expect.objectContaining({ id: 'm1', status: 404, note: 'kept' }) }]);
    // The request behind the pane, and another: their details take it back.
    await row('api/cart?page=2');
    expect(container.querySelector('.detail:not(.mocks)')).not.toBeNull();
    await press('Mocks');
    await row('api/users');
    expect(container.querySelector('.detail.mocks')).toBeNull();
  });
});

describe('a rule as fields', () => {
  it('comes back as it was', () => {
    const whole = rule({ match: { kind: 'glob', url: '*.json', method: ['PUT', 'POST'] }, action: 'modify', headers: { 'X-A': 'a: b' }, body: '[1,2]', delayMs: 5, times: 2 });
    const { enabled, at, ...same } = whole;
    expect(draftOf(formOf(whole, { ruleId: 'm1' }), whole)).toEqual({ ...same, enabled: true });
    expect(draftOf({ ...emptyForm, url: '/a', status: 'x' }).status).toBeNaN();
  });

  it('starts from a request without what only its sending had', () => {
    const entry = { method: 'GET', url: 'https://api.test/cart?x=1', status: 304, responseHeaders: { ETag: 'x', 'X-A': '1' }, responseBody: { kind: 'text' as const, text: 'abc', truncated: true } };
    expect(ruleFromRequest(entry, PAGE)).toEqual({ draft: { match: { kind: 'exact', url: 'https://api.test/cart', method: ['GET'] }, action: 'respond', status: 304, headers: { 'X-A': '1' } }, partial: true });
  });
});
