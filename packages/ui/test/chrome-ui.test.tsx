// @vitest-environment happy-dom
import type { ChromeStatus, ServerInfo, SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChromeButton } from '../src/components/Chrome';
import { SessionPicker } from '../src/components/SessionPicker';
import { receive, useStore } from '../src/store';

const { send, attachFlutter, chromeAction } = vi.hoisted(() => ({ send: vi.fn(() => true), attachFlutter: vi.fn(), chromeAction: vi.fn() }));
vi.mock('../src/connection', () => ({ send, attachFlutter, chromeAction }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = (chrome?: ChromeStatus): ServerInfo => ({ version: 'test', port: 7357, addresses: [], ...(chrome && { chrome }) });
const OPEN: ChromeStatus = { state: 'open', browsers: [{ id: 'b1', kind: 'own', name: 'Chrome 158', tabs: 1 }] };
const page: SessionMeta = {
  info: { id: 'c1', appName: 'Yuzu Market', platform: 'web', sdk: { name: 'chrome', version: '0.12.0' }, startedAt: 1, url: 'http://localhost:5173/' },
  connected: true,
  lastSeen: 1,
  eventCount: 0,
};

let container: HTMLElement;
let root: Root;
const text = () => container.textContent ?? '';
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());
const buttons = (label: string) => [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes(label));
const deliver = (message: Parameters<typeof receive>[0]) =>
  act(async () => {
    receive(message);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = (form: Element | null) => act(async () => {
  form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
});

function Picker() {
  return <SessionPicker sessions={useStore((s) => s.sessions)} selectedId="c1" />;
}

beforeEach(() => {
  localStorage.clear();
  chromeAction.mockReset();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('opening a page in Chrome', () => {
  it('shows nothing to a viewer the server does not tell about its Chrome', async () => {
    await deliver({ t: 'init', server: server(), sessions: [] });
    await act(() => root.render(<ChromeButton />));
    expect(text()).toBe('');
  });

  it('opens what is typed, as the address bar would take it, and remembers it', async () => {
    await deliver({ t: 'init', server: server({ state: 'idle', browsers: [] }), sessions: [page] });
    await act(() => root.render(<ChromeButton />));
    await click(buttons('Open in Chrome…')[0]);
    expect(text()).toContain('Open a page in Chrome');
    expect(text()).toContain('some sign-in pages may refuse it');
    // The sessions' pages are offered.
    expect([...container.querySelectorAll('datalist option')].map((option) => (option as HTMLOptionElement).value)).toEqual(['http://localhost:5173']);
    chromeAction.mockResolvedValueOnce({ targetId: 'T1' });
    await type(container.querySelector('input[aria-label="Page address"]')!, 'localhost:5173/cart');
    await submit(container.querySelector('form'));
    expect(chromeAction).toHaveBeenCalledWith({ kind: 'open', url: 'http://localhost:5173/cart' });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(localStorage.getItem('capybara:chrome-url')).toBe('http://localhost:5173/cart');
  });

  it('says why a page did not open', async () => {
    await deliver({ t: 'init', server: server({ state: 'idle', browsers: [] }), sessions: [] });
    await act(() => root.render(<ChromeButton />));
    await click(buttons('Open in Chrome…')[0]);
    chromeAction.mockRejectedValueOnce(new Error('No Chrome, Edge, Brave or Chromium is installed here.'));
    await type(container.querySelector('input[aria-label="Page address"]')!, 'http://localhost:3000');
    await submit(container.querySelector('form'));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('No Chrome, Edge, Brave or Chromium is installed here.');
  });
});

describe('Chrome in the app menu', () => {
  it('names pages read without the SDK, tells what Chrome reads, and reads another tab', async () => {
    await deliver({ t: 'init', server: server(OPEN), sessions: [page] });
    await act(() => root.render(<Picker />));
    await click(container.querySelector('.picker-button'));
    expect(container.querySelector('.picker-title')?.textContent).toContain('no SDK');
    expect(container.querySelector('.chrome-state')?.textContent).toBe('Chrome 158 · reading 1 tab');

    chromeAction.mockResolvedValueOnce([
      { browser: 'b1', targetId: 'T1', url: 'http://localhost:5173/', title: 'Yuzu Market', watched: true },
      { browser: 'b1', targetId: 'T2', url: 'https://docs.example.com/', title: 'Docs', watched: false },
    ]);
    await act(async () => {
      buttons('Read another of its tabs…')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(chromeAction).toHaveBeenLastCalledWith({ kind: 'tabs' });
    expect([...container.querySelectorAll('.chrome-tab-title')].map((e) => e.textContent)).toEqual(['Docs']);
    chromeAction.mockResolvedValueOnce({ watching: true });
    await act(async () => {
      (container.querySelector('.chrome-tab') as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(chromeAction).toHaveBeenLastCalledWith({ kind: 'watch', browser: 'b1', targetId: 'T2' });
  });

  it('closes Capybara’s Chrome, and offers to open one when none runs', async () => {
    await deliver({ t: 'init', server: server(OPEN), sessions: [page] });
    await act(() => root.render(<Picker />));
    await click(container.querySelector('.picker-button'));
    chromeAction.mockResolvedValueOnce({ closed: true });
    await act(async () => {
      buttons('Close Chrome')[0]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(chromeAction).toHaveBeenLastCalledWith({ kind: 'close' });

    await deliver({ t: 'server', server: server({ state: 'idle', browsers: [] }) });
    if (!container.querySelector('.chrome-menu')) await click(container.querySelector('.picker-button'));
    expect(container.querySelector('.chrome-state')?.textContent).toBe('Not open');
    expect(buttons('Open a page in Chrome…')).toHaveLength(1);
    expect(buttons('Close Chrome')).toHaveLength(0);
  });
});
