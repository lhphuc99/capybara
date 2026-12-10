// @vitest-environment happy-dom
import { perfAppKey, type CapybaraEvent, type PerfConditions, type ServerInfo } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestDetail } from '../src/panels/network/RequestDetail';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { ConditionsBar, ConditionsChip, ConditionsToggle, setConditionsBar } from '../src/panels/performance/ChromeControls';
import { receive, type NetworkEntry, type SessionState } from '../src/store';
import { event, pageEvents, perfSession } from './perf-fixture';

const { send, perfCommand, perfAction, appCommand } = vi.hoisted(() => ({
  send: vi.fn(() => true),
  perfCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ until: 1 })),
  perfAction: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ since: 1 })),
  appCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ reloading: true })),
}));
vi.mock('../src/connection', () => ({ send, perfCommand, perfAction, appCommand, locate: vi.fn(async () => []), editSource: vi.fn(), takeBaseline: vi.fn(), diagnose: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const button = (label: string) => all('button').find((element) => element.textContent?.trim() === label);
const click = (element: Element | null | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const deliver = (message: Parameters<typeof receive>[0]) =>
  act(async () => {
    receive(message);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

const SERVER: ServerInfo = { version: 'test', port: 7357, addresses: [], chrome: { state: 'open', browsers: [] } };
const SLOWED: PerfConditions = { cpu: 4, network: 'slow-4g', since: 1_699_999_999_000 };
const CONTROLS = ['cpu', 'network', 'cache', 'overlays', 'monitor'] as const;
const chromeEnv = (conditions?: PerfConditions, extra = {}) =>
  event('perf.env', { source: 'chrome', timeOrigin: 1_700_000_000_000, controls: [...CONTROLS], ...(conditions && { conditions }), ...extra });
/** A page read through Chrome without the SDK. */
const chromePage = (events: CapybaraEvent[], connected = true): SessionState =>
  perfSession(events, { sdk: { name: 'chrome', version: '0.12.0' }, plugins: ['console', 'network', 'performance', 'storage', 'app'] }, connected);

beforeEach(async () => {
  localStorage.clear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await deliver({ t: 'init', server: SERVER, sessions: [] });
  act(() => setConditionsBar(false));
  for (const mock of [send, perfCommand, perfAction, appCommand]) mock.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('a page Capybara slows down', () => {
  it('marks what was measured under the slowdown, and compares only what was measured the same way', async () => {
    const session = perfSession([...pageEvents(), chromeEnv(SLOWED)], { plugins: ['console', 'network', 'performance', 'app'] });
    await deliver({ t: 'baseline', app: perfAppKey(session.meta.info), baseline: { at: 1, session: 'web0', seq: 1, url: 'http://localhost:5173/?perf=lcp', metrics: { LCP: 1_000 }, interactions: [] } });
    await act(async () => root.render(<PerformancePanel session={session} />));
    const cards = all('.pf-vitals .pf-card');
    expect(cards.filter((card) => card.querySelector('.pf-cond')?.textContent === 'CPU 4× · Slow 4G')).toHaveLength(cards.length);
    // The baseline was measured at full speed: no arrow, but why there is none.
    expect(cards[0]!.querySelector('.pf-delta-wait')?.textContent).toBe('baseline at full speed');
    expect(cards[0]!.title).toContain('to compare, measure it as the baseline was, at full speed (now CPU 4× · Slow 4G).');
    // The overview's row has little room: the icon, its label for screen readers.
    expect(all('.pf-p-ix .pf-cond.compact').map((tag) => tag.textContent)).toContain('CPU 4× · Slow 4G');
  });

  it('leaves what was measured before the slowdown unmarked', async () => {
    await act(async () => root.render(<PerformancePanel session={perfSession([...pageEvents(), chromeEnv({ cpu: 6, since: 1_700_000_005_000 })])} />));
    // The load came before; the keydown at 7.1 s and the largest shift at 7.3 s after.
    expect(all('.pf-vitals .pf-card').filter((card) => card.querySelector('.pf-cond')).map((card) => card.querySelector('.pf-card-name')?.textContent)).toEqual(['CLS']);
    expect(all('.pf-p-ix .pf-cond').map((tag) => tag.textContent)).toEqual(['CPU 6×', 'CPU 6×']);
  });

  it('watches Chrome’s monitor of a page read through it, with the CPU', async () => {
    vi.useFakeTimers();
    // In seq order: the model skips what it has seen.
    const events = [
      chromeEnv(),
      event('perf.navigation', { id: 1, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      event('perf.samples', { source: 'chrome', samples: [{ t: 1_700_000_010_000, values: { cpu: 38.4, jsHeap: 52_400_000, domNodes: 9_640, layouts: 3 } }] }),
    ];
    await act(async () => root.render(<PerformancePanel session={chromePage(events)} />));
    expect(perfAction.mock.calls).toEqual([['web1', { kind: 'monitor', ttl: 15_000 }]]);
    expect(perfCommand).not.toHaveBeenCalled();
    expect(all('.pf-mon-tile .pf-mon-head').map((head) => head.textContent)).toEqual(['CPU38%', 'JS heap50.0 MB', 'DOM nodes9,640', 'Layouts3 /s']);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(perfAction).toHaveBeenCalledTimes(2);
  });

  it('asks both the SDK and Chrome to sample a page of the SDK that Chrome reads', async () => {
    await act(async () => root.render(<PerformancePanel session={perfSession([...pageEvents(), chromeEnv()])} />));
    expect(perfCommand.mock.calls).toEqual([['web1', 'monitor', { ttl: 15_000 }]]);
    expect(perfAction.mock.calls).toEqual([['web1', { kind: 'monitor', ttl: 15_000 }]]);
    expect(all('.pf-mon-tile .pf-mon-head span').map((name) => name.textContent)).toEqual(['CPU', 'JS heap', 'DOM nodes', 'Frame rate']);
  });

  it('keeps the bar out of the way until asked for, and remembers it', async () => {
    const Controls = ({ session }: { session: SessionState }) => (
      <>
        <ConditionsToggle session={session} />
        <ConditionsBar session={session} />
      </>
    );
    await act(async () => root.render(<Controls session={chromePage([chromeEnv()])} />));
    expect(container.querySelector('.pf-cbar')).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>('.pf-ctoggle')!;
    expect(toggle.textContent).toBe('Slow down');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await click(toggle);
    expect(container.querySelector('.pf-cbar')).not.toBeNull();
    expect(localStorage.getItem('capybara:perf:conditions')).toBe('shown');
    await click(button('✕'));
    expect(container.querySelector('.pf-cbar')).toBeNull();
    expect(localStorage.getItem('capybara:perf:conditions')).toBeNull();
    // Hidden, the toolbar still says what slows the page down.
    await act(async () => root.render(<Controls session={chromePage([chromeEnv(SLOWED)])} />));
    expect(container.querySelector('.pf-ctoggle.on')?.textContent).toBe('CPU 4× · Slow 4G');
    // Nothing for a page Capybara cannot slow down.
    await act(async () => root.render(<Controls session={perfSession(pageEvents())} />));
    expect(container.querySelector('.pf-ctoggle')).toBeNull();
  });

  it('slows the page down from this computer, one change at a time', async () => {
    act(() => setConditionsBar(true));
    await act(async () => root.render(<ConditionsBar session={chromePage([chromeEnv()])} />));
    expect(button('Reset')).toBeUndefined();
    await click(button('4×'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'conditions', cpu: 4 });
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Network"]')!;
    expect([...select.options].map((option) => option.textContent)).toEqual(['No throttling', 'Fast 4G', 'Slow 4G', '3G', 'Offline']);
    await act(async () => {
      select.value = 'slow-4g';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'conditions', network: 'slow-4g' });
    await click(all('label.pf-check').find((element) => element.textContent?.includes('Disable cache'))!.querySelector('input'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'conditions', cacheDisabled: true });
    await click(button('FPS'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'conditions', overlays: ['fps'] });

    await act(async () => root.render(<ConditionsBar session={chromePage([chromeEnv({ ...SLOWED, cacheDisabled: true, overlays: ['paint'] })])} />));
    expect(button('4×')!.getAttribute('aria-pressed')).toBe('true');
    expect(button('Paint')!.getAttribute('aria-pressed')).toBe('true');
    expect(select.value).toBe('slow-4g');
    expect(container.textContent).toContain('With the cache disabled, each request to another origin sends its CORS preflight again every time.');
    expect(container.querySelector('.pf-cond-note')?.textContent).toMatch(/^since [\d:]+( [AP]M)?$/);
    await click(button('Paint'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'conditions', overlays: [] });
    await click(button('Reset'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'reset' });
  });

  it('leaves out what the browser lacks and says why, and lets other devices only look', async () => {
    act(() => setConditionsBar(true));
    const note = 'WebView 158 cannot slow its CPU down through the DevTools protocol, so Capybara cannot either.';
    await act(async () => root.render(<ConditionsBar session={chromePage([chromeEnv(undefined, { controls: ['network', 'cache', 'monitor'], notes: [note] })])} />));
    expect(button('4×')).toBeUndefined();
    expect(button('FPS')).toBeUndefined();
    expect(all('label.pf-check').map((label) => label.textContent)).toEqual(['Disable cache']);
    expect(container.textContent).toContain(note);
    await deliver({ t: 'server', server: { ...SERVER, chrome: undefined } });
    await act(async () => root.render(<ConditionsBar session={chromePage([chromeEnv()])} />));
    expect(container.textContent).toContain('Only the computer Capybara runs on can change these.');
    expect((button('4×') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a chip while the page is slowed down, and none at full speed or once it is gone', async () => {
    const opened = vi.fn();
    await act(async () => root.render(<ConditionsChip session={chromePage([chromeEnv(SLOWED)])} onOpen={opened} />));
    expect(container.querySelector('.pf-cchip')?.textContent).toBe('CPU 4× · Slow 4G');
    await click(container.querySelector('.pf-cchip'));
    expect(opened).toHaveBeenCalled();
    await act(async () => root.render(<ConditionsChip session={chromePage([chromeEnv({ overlays: ['fps'], since: 1 })])} />));
    expect(container.querySelector('.pf-cchip')).toBeNull();
    await act(async () => root.render(<ConditionsChip session={chromePage([chromeEnv(SLOWED)], false)} />));
    expect(container.querySelector('.pf-cchip')).toBeNull();
  });

  it('says when Capybara’s network throttling slowed a request down', async () => {
    const entry: NetworkEntry = { id: 'r1', seq: 1, ts: 1_700_000_000_000, initiator: 'fetch', method: 'GET', url: 'http://localhost:5173/api', requestHeaders: {}, state: 'done', status: 200, duration: 600, throttled: true };
    await act(async () => root.render(<RequestDetail entry={entry} session={chromePage([])} onClose={() => {}} resize={null} />));
    await click(all('[role=tab]').find((tab) => tab.textContent === 'Headers'));
    expect(container.textContent).toContain('600 ms, slowed down by Capybara’s network throttling');
  });
});
