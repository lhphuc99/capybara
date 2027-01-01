// @vitest-environment happy-dom
import type { CapybaraEvent, EventKind, EventPayloads, RowRef, SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const never = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock('../src/connection', () => ({
  send: vi.fn(() => true),
  stateCommand: vi.fn(never),
  storageCommand: vi.fn(never),
  adapterCommand: vi.fn(never),
  command: vi.fn(never),
  networkCommand: vi.fn(never),
  perfCommand: vi.fn(never),
  appCommand: vi.fn(never),
  locate: vi.fn(async () => []),
  editSource: vi.fn(),
  takeBaseline: vi.fn(),
  diagnose: vi.fn(),
  attachFlutter: vi.fn(),
  chromeAction: vi.fn(),
}));

const { App } = await import('../src/App');
const { reveal } = await import('../src/reveal');
const { receive } = await import('../src/store');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const START = 1_800_000_000_000;
const PAGE = 'http://localhost:5173/';

const meta = (id: string): SessionMeta =>
  ({
    info: { id, appName: `Shop ${id}`, platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.12.0' }, startedAt: START, url: PAGE, plugins: ['console', 'errors', 'network', 'state', 'performance'] },
    connected: true,
    lastSeen: START,
    eventCount: 1,
  }) as SessionMeta;

function recorder() {
  const events: CapybaraEvent[] = [];
  const add = <K extends EventKind>(at: number, kind: K, payload: EventPayloads[K]) => events.push({ seq: events.length + 1, ts: START + at, kind, payload } as CapybaraEvent);
  return { events, add };
}

/** 400 logs and requests, two stores and a slow press, in one session. */
function shop() {
  const { events, add } = recorder();
  add(0, 'perf.env', { source: 'sdk', build: 'development', timeOrigin: START, react: { version: '19.2.3', profiling: true } });
  add(0, 'perf.navigation', { id: 0, type: 'navigate', url: PAGE, start: 0, timing: { responseStart: 20, domContentLoaded: 90, load: 120 } } as EventPayloads['perf.navigation']);
  add(0, 'state.store', { store: { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true } });
  add(0, 'state.store', { store: { id: 'zustand:1', library: 'zustand', label: 'ui', via: 'shim', actions: true } });
  for (let i = 0; i < 400; i++) {
    add(i * 10, 'log', { level: i % 2 ? 'log' : 'info', source: 'console', args: [`Line ${i}`, { i }] });
    add(i * 10 + 1, 'network.request', { id: `r${i}`, initiator: 'fetch', method: 'GET', url: `${PAGE}api/${i}`, headers: {} });
    add(i * 10 + 5, 'network.response', { id: `r${i}`, status: i === 390 ? 500 : 200, headers: {}, duration: 4 });
  }
  for (let i = 0; i < 100; i++) add(4_000 + i, 'state.change', { store: i % 2 ? 'zustand:1' : 'redux:1', rev: 1 + (i >> 1), cause: 'action', action: { type: `act/${i}` }, ops: [] });
  add(4_200, 'log', { level: 'error', source: 'browser', args: ['Failed to load resource: the server responded with a status of 500 ()'], request: 'r5' });
  const commit = (start: number, name: string) => ({ start, duration: 20, components: [{ name, self: 20, total: 20, count: 1 }] });
  add(5_000, 'perf.render', { commits: [commit(4_100, 'Cart'), commit(4_300, 'Total')] });
  add(5_000, 'perf.interaction', { id: 7, type: 'click', target: { selector: 'button#pay', text: 'Pay' }, start: 4_090, duration: 48, inputDelay: 1, processing: 30, presentation: 17 });
  return events;
}

let container: HTMLElement;
let root: Root;
const LISTS = ['log-list', 'net-body', 'entry-body', 'pf-body'];
/** The store tells its listeners on the next frame, and a row gets focus on the one after it is scrolled to. */
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const openTab = async (name: string) => {
  await act(async () => all('.topbar .tab').find((tab) => tab.textContent!.startsWith(name))!.click());
  await settle();
};
const shownTab = () => container.querySelector('.topbar .tab[aria-selected=true]')!.textContent!.replace(/[\d ]+$/, '');
const go = async (ref: RowRef, sessionId = 's1') => {
  let found = false;
  await act(async () => {
    found = reveal(sessionId, ref);
  });
  await settle();
  return found;
};
const typeIn = async (value: string) => {
  const input = container.querySelector<HTMLInputElement>('.main .toolbar input.search')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(async () => {
  localStorage.clear();
  // happy-dom lays nothing out: the lists are 400px tall with rows of 25, and scroll as far as they are told.
  const height = function (this: HTMLElement) {
    return LISTS.some((name) => this.classList.contains(name)) ? 400 : 25;
  };
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(height);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height || '0');
  });
  // As browsers do: scrolling stops at the end of the content, and tells on the next frame.
  const tops = new WeakMap<Element, number>();
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) {
    return tops.get(this) ?? 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) {
    const top = Math.min(Math.max(value, 0), Math.max(0, this.scrollHeight - this.clientHeight));
    if (top === (tops.get(this) ?? 0)) return;
    tops.set(this, top);
    setTimeout(() => this.dispatchEvent(new Event('scroll')), 0);
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
    if (typeof options === 'object' && options.top !== undefined) this.scrollTop = options.top;
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  receive({ t: 'init', server: { version: '0.12.0', port: 1, addresses: [] }, sessions: [meta('s1')] } as never);
  receive({ t: 'history', sessionId: 's1', events: shop() });
  await act(async () => root.render(<App />));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('a jump to a row of another tab', () => {
  it('opens the request a browser log is about, and keeps the filter that leaves it out', async () => {
    await openTab('Network');
    await typeIn('api/39');
    await openTab('Logs');
    await act(async () => container.querySelector<HTMLElement>('.log-request')!.click());
    await settle();
    expect(shownTab()).toBe('Network');
    expect(container.querySelector('.detail')).not.toBeNull();
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('api/39');
    expect(container.querySelector('.hidden-notice span')?.textContent).toBe('The request shown here is hidden by the filter “api/39”');

    await act(async () => container.querySelector<HTMLElement>('.hidden-notice button')!.click());
    await settle();
    expect(container.querySelector('.hidden-notice')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('');
    expect(container.querySelector('.net-row.selected .net-path')?.textContent).toBe('/api/5');
    expect(document.activeElement?.getAttribute('data-row')).toBe('r5');
  });

  it('names each thing that hides the row, and lifts only those', async () => {
    await openTab('Network');
    await act(async () => all('.toolbar .chip').find((chip) => chip.textContent === 'Failed')!.click());
    await typeIn('api/');
    await go({ tab: 'network', key: 'r7' });
    expect(container.querySelector('.hidden-notice span')?.textContent).toBe('The request shown here is hidden by the Failed filter');
    await act(async () => container.querySelector<HTMLElement>('.hidden-notice button')!.click());
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('api/');
    // A row the user picks is in the list: the notice is for jumps.
    await typeIn('api/8');
    expect(container.querySelector('.hidden-notice')).not.toBeNull();
    await act(async () => all('.net-row')[0]!.click());
    await typeIn('api/9');
    expect(container.querySelector('.hidden-notice')).toBeNull();
  });

  it('lists a log the filter leaves out, as what there is to see of it is in its row', async () => {
    await typeIn('Line 39');
    await openTab('Network');
    const seq = shop().find((event) => event.kind === 'log' && event.payload.args[0] === 'Line 40')!.seq;
    await go({ tab: 'logs', key: String(seq) });
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('Line 39');
    expect(container.querySelector('.log-row.marked')?.textContent).toContain('Line 40');
    expect(container.querySelector('.hidden-notice span')?.textContent).toBe('The marked entry does not match the filter “Line 39”');
  });

  it('brings a log far up the list into view, opened and marked', async () => {
    await openTab('Network');
    const seq = shop().find((event) => event.kind === 'log' && event.payload.args[0] === 'Line 40')!.seq;
    expect(await go({ tab: 'logs', key: String(seq) })).toBe(true);
    expect(shownTab()).toBe('Logs');
    const row = container.querySelector('.log-row.marked');
    expect(row?.textContent).toContain('Line 40');
    expect(row?.querySelector('[aria-expanded=true]')).toBe(document.activeElement);
    // Opening another one unmarks it.
    await act(async () => all('.log-line.clickable').find((line) => line.textContent!.includes('Line 41'))!.click());
    expect(container.querySelector('.log-row.marked')).toBeNull();
  });

  it('picks the store of a state change', async () => {
    const change = shop().find((event) => event.kind === 'state.change' && event.payload.action?.type === 'act/7')!;
    await go({ tab: 'state', list: 'zustand:1', key: String(change.seq) });
    expect(shownTab()).toBe('State');
    expect(container.querySelector('.state-store[aria-current=true]')?.textContent).toContain('ui');
    expect(container.querySelector('.entry-row.selected')?.textContent).toContain('act/7');
    expect(container.querySelector('.state-title')?.textContent).toBe('act/7');
  });

  it('opens the list a performance entry is in, a commit among them', async () => {
    await go({ tab: 'performance', list: 'interactions', key: '7' });
    expect(container.querySelector('.pf-row.selected')?.textContent).toContain('button#pay');
    const render = shop().find((event) => event.kind === 'perf.render')!;
    await go({ tab: 'performance', list: 'renders', key: `${render.seq}:4300` });
    expect(container.querySelector('.pf-subbar [aria-selected=true]')?.textContent).toContain('Renders');
    expect(container.querySelector('.pf-row.selected')?.textContent).toContain('Total');
    expect(container.querySelector('.pf-detail')).not.toBeNull();
  });

  it('stays where it is, and says so, for a row that is gone', async () => {
    expect(await go({ tab: 'network', key: 'gone' })).toBe(false);
    expect(shownTab()).toBe('Logs');
    expect(container.querySelector('.toast')?.textContent).toBe('No longer recorded');
  });

  it('switches to the session of the row first', async () => {
    const { events, add } = recorder();
    add(0, 'network.request', { id: 'other', initiator: 'fetch', method: 'GET', url: `${PAGE}elsewhere`, headers: {} });
    await act(async () => {
      receive({ t: 'session', session: meta('s2') });
      expect(reveal('s2', { tab: 'network', key: 'other' })).toBe(true);
    });
    await settle();
    await act(async () => receive({ t: 'history', sessionId: 's2', events }));
    await settle();
    expect(container.querySelector('.net-row.selected .net-path')?.textContent).toBe('/elsewhere');
  });
});

describe('going back from a jump', () => {
  const chip = () => container.querySelector<HTMLElement>('.back-chip');
  const fromLog = async () => {
    await typeIn('resource');
    await act(async () => container.querySelector<HTMLElement>('.log-request')!.click());
    await settle();
  };

  it('returns to the row and the filter the jump came from, with the button or Alt+←', async () => {
    expect(chip()).toBeNull();
    await fromLog();
    expect(chip()?.textContent).toBe('←Back to Logs');
    await act(async () => chip()!.click());
    await settle();
    expect(shownTab()).toBe('Logs');
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('resource');
    expect(all('.log-row')).toHaveLength(1);
    expect(document.activeElement?.closest('.log-row')?.textContent).toContain('Failed to load resource');
    expect(chip()).toBeNull();

    await fromLog();
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true })));
    await settle();
    expect(shownTab()).toBe('Logs');
  });

  it('goes back through several jumps, one at a time', async () => {
    await fromLog();
    const change = shop().find((event) => event.kind === 'state.change')!;
    await act(async () => void reveal('s1', { tab: 'state', list: 'redux:1', key: String(change.seq) }, { tab: 'network', key: 'r5' }));
    await settle();
    expect(chip()?.textContent).toBe('←Back to Network');
    await act(async () => chip()!.click());
    await settle();
    expect(container.querySelector('.net-row.selected .net-path')?.textContent).toBe('/api/5');
    expect(chip()?.textContent).toBe('←Back to Logs');
  });

  it('is no longer offered once the user picks another row or opens a tab', async () => {
    await fromLog();
    await act(async () => all('.net-row').find((row) => !row.classList.contains('selected'))!.click());
    expect(chip()).toBeNull();
    await openTab('Logs');
    await fromLog();
    await openTab('State');
    await openTab('Network');
    expect(chip()).toBeNull();
  });
});

describe('what happened around a row', () => {
  const items = () => all('.around-item').map((item) => `${item.querySelector('.around-when')!.textContent} ${item.querySelector('.around-label')!.textContent} ${item.querySelector('.around-what')!.textContent}`);
  const openAround = async (id: string) => {
    await go({ tab: 'network', key: id });
    await act(async () => all('.detail .subtabs .tab').find((tab) => tab.textContent === 'Around')!.click());
  };

  it('lists the other tabs’ rows in order, and leads to each', async () => {
    await openAround('r398');
    const at = items().indexOf('this request GET /api/398');
    expect(items().slice(at - 2, at + 3)).toEqual(['−10 ms request GET /api/397', '−1 ms info Line 398 {i: 398}', 'this request GET /api/398', '+4 ms response GET /api/398', '+9 ms log Line 399 {i: 399}']);
    expect(container.querySelector('.around-item.anchor')?.getAttribute('tabindex')).toBe('0');
    expect(all('.around-head .chip').map((one) => one.textContent)).toEqual(expect.arrayContaining([expect.stringMatching(/^State \d+$/), expect.stringMatching(/^Performance \d$/)]));

    const press = all('.around-item').find((item) => item.textContent!.includes('click'))!;
    expect(press.querySelector('.around-go')?.textContent).toBe('Performance →');
    await act(async () => press.click());
    await settle();
    expect(shownTab()).toBe('Performance');
    expect(container.querySelector('.pf-row.selected')?.textContent).toContain('button#pay');
    await act(async () => container.querySelector<HTMLElement>('.back-chip')!.click());
    await settle();
    // As it was left: on the request, its Around open.
    expect(container.querySelector('.net-row.selected .net-path')?.textContent).toBe('/api/398');
    expect(items()).toContain('this request GET /api/398');
  });

  it('looks further or less far, and leaves tabs out', async () => {
    await openAround('r398');
    const button = (text: string) => all('.around-head button').find((one) => one.textContent!.startsWith(text))!;
    // More than it lists at once: what it left out counts too.
    const found = () => items().length + all('.around-more').reduce((sum, line) => sum + (/^([\d,]+) (?:earlier|later)/.exec(line.textContent!) ? Number(/^[\d,]+/.exec(line.textContent!)![0].replace(',', '')) : 0), 0);
    const near = found();
    await act(async () => button('±1 s').click());
    expect(found()).toBeLessThan(near);
    await act(async () => button('Network').click());
    expect(items().filter((item) => /request|response/.test(item))).toEqual(['this request GET /api/398']);
    expect(button('Network').getAttribute('aria-pressed')).toBe('false');
  });

  it('moves with the arrow keys and leads with Enter', async () => {
    await openAround('r398');
    const key = async (name: string) => {
      await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));
      await settle();
    };
    await act(async () => container.querySelector<HTMLElement>('.around-item.anchor')!.focus());
    await key('ArrowUp');
    expect(document.activeElement?.textContent).toContain('Line 398');
    await key('Enter');
    expect(shownTab()).toBe('Logs');
    expect(container.querySelector('.log-row.marked')?.textContent).toContain('Line 398');
  });

  it('is reached with the keyboard in a log that has nothing to open', async () => {
    await typeIn('/resource|Line 399/');
    const line = container.querySelector<HTMLElement>('.log-line.clickable')!;
    await act(async () => line.focus());
    await act(async () => void line.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    await settle();
    expect(document.activeElement?.className).toBe('log-around');
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(items()).toContain('this error Failed to load resource: the server responded with a status of 500 ()');
  });

  it('is one line in an open log until it is opened, which the browser remembers', async () => {
    await typeIn('resource');
    await act(async () => container.querySelector<HTMLElement>('.log-around')!.click());
    // Nothing to open in this one, so its row opens on the list itself.
    expect(items()).toContain('this error Failed to load resource: the server responded with a status of 500 ()');

    await typeIn('Line 399');
    await act(async () => container.querySelector<HTMLElement>('.log-line.clickable')!.click());
    const fold = container.querySelector<HTMLElement>('.around-toggle')!;
    expect(fold.textContent).toMatch(/^Around this\d+ more events within 2 s, \d+ failed$/);
    expect(container.querySelector('.log-details .around')).toBeNull();
    await act(async () => fold.click());
    expect(items()).toContain('this log Line 399 {i: 399}');
    expect(localStorage.getItem('capybara:around')).toBe('open');
  });
});

describe('a tab come back to', () => {
  it('shows the filter, the row open and the place it was left with', async () => {
    await openTab('Network');
    await typeIn('api/3');
    await act(async () => all('.net-row')[2]!.click());
    const list = container.querySelector<HTMLElement>('.net-body')!;
    await act(async () => {
      list.scrollTop = 1_000;
    });
    await settle();
    const top = all('.net-row').map((row) => row.textContent);
    await openTab('State');
    await openTab('Network');
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('api/3');
    expect(container.querySelector('.detail')).not.toBeNull();
    expect(container.querySelector<HTMLElement>('.net-body')!.scrollTop).toBe(1_000);
    expect(all('.net-row').map((row) => row.textContent)).toEqual(top);
  });

  it('is still on its newest rows when it was following them', async () => {
    await openTab('Network');
    await openTab('Logs');
    await act(async () => receive({ t: 'events', sessionId: 's1', events: [{ seq: 99_999, ts: START + 9_000, kind: 'network.request', payload: { id: 'last', initiator: 'fetch', method: 'GET', url: `${PAGE}newest`, headers: {} } }] }));
    await openTab('Network');
    expect(all('.net-row').at(-1)?.textContent).toContain('/newest');
  });

  it('keeps how each session was left apart, and the filter across them', async () => {
    await openTab('Network');
    await typeIn('api/1');
    await act(async () => all('.net-row')[0]!.click());
    expect(container.querySelector('.detail')).not.toBeNull();
    const { events, add } = recorder();
    add(0, 'network.request', { id: 'r10', initiator: 'fetch', method: 'GET', url: `${PAGE}api/10`, headers: {} });
    // The page reloads: its new session is followed.
    await act(async () => {
      receive({ t: 'session', session: { ...meta('s1'), connected: false } });
      receive({ t: 'session', session: { ...meta('s2'), info: { ...meta('s1').info, id: 's2' } } });
      receive({ t: 'history', sessionId: 's2', events });
    });
    await settle();
    expect(all('.net-row')).toHaveLength(1);
    expect(container.querySelector<HTMLInputElement>('.toolbar input.search')!.value).toBe('api/1');
    expect(container.querySelector('.detail')).toBeNull();
  });
});

describe('the Performance tab', () => {
  it('draws state changes, errors and failed requests on its timeline, and leads to them', async () => {
    const { events, add } = recorder();
    add(0, 'perf.env', { source: 'sdk', build: 'development', timeOrigin: START });
    add(0, 'perf.navigation', { id: 0, type: 'navigate', url: PAGE, start: 0, timing: { responseStart: 20, responseEnd: 30, load: 120 } } as EventPayloads['perf.navigation']);
    add(0, 'state.store', { store: { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true } });
    add(200, 'network.request', { id: 'pay', initiator: 'fetch', method: 'POST', url: `${PAGE}api/pay`, headers: {} });
    add(300, 'network.response', { id: 'pay', status: 401, headers: {}, duration: 100 });
    add(310, 'state.change', { store: 'redux:1', rev: 1, cause: 'action', action: { type: 'pay/rejected' }, ops: [] });
    add(600, 'log', { level: 'error', source: 'console', args: ['Payment refused'] });
    add(900, 'perf.resources', { entries: [{ url: `${PAGE}api/pay`, type: 'fetch', start: 201, duration: 99 }] });
    await act(async () => {
      receive({ t: 'session', session: meta('s3') });
      reveal('s3', { tab: 'performance', list: 'timeline', key: '0' });
    });
    await act(async () => receive({ t: 'history', sessionId: 's3', events }));
    await settle();
    await act(async () => all('.pf-tl-seg button')[1]!.click());
    expect(container.querySelector('.pf-tl-box.failed')?.textContent).toBe('pay 401');
    expect(container.querySelector('.pf-tl-event.of-changes')?.textContent).toBe('pay/rejected');
    await act(async () => container.querySelector<HTMLElement>('.pf-tl-event.of-errors')!.click());
    expect(container.querySelector('.pf-tl-card strong')?.textContent).toBe('Payment refused');
    await act(async () => all('.pf-tl-actions .link-button').find((one) => one.textContent === 'Open in Logs →')!.click());
    await settle();
    expect(shownTab()).toBe('Logs');
    expect(container.querySelector('.log-row.marked')?.textContent).toContain('Payment refused');
    await act(async () => container.querySelector<HTMLElement>('.back-chip')!.click());
    await settle();
    // The box chosen is still the one.
    expect(container.querySelector('.pf-tl-card strong')?.textContent).toBe('Payment refused');
  });

  it('opens a component from the overview in the list of components', async () => {
    await openTab('Performance');
    await act(async () => all('.pf-prow.pf-p-rn').find((row) => row.textContent!.startsWith('Cart'))!.click());
    await settle();
    expect(container.querySelector('.toolbar .chip[aria-pressed=true]')?.textContent).toBe('Components');
    expect(container.querySelector('.pf-row.selected')?.textContent).toContain('Cart');
    expect(container.querySelector('.pf-detail')).not.toBeNull();
  });
});
