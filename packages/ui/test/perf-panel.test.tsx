// @vitest-environment happy-dom
import type { CapybaraEvent, SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { RequestDetail } from '../src/panels/network/RequestDetail';
import { receive, type NetworkEntry } from '../src/store';
import { BUNDLE, event, pageEvents, perfSession, productionEvents, safariEvents } from './perf-fixture';

const { send, perfCommand, locate } = vi.hoisted(() => ({
  send: vi.fn(() => true),
  perfCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ found: true })),
  locate: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
}));
vi.mock('../src/connection', () => ({ send, perfCommand, locate, stateCommand: vi.fn(), storageCommand: vi.fn(), diagnose: vi.fn(), attachFlutter: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const box = (height: number) => ({ x: 0, y: 0, top: 0, left: 0, width: 900, height, right: 900, bottom: height, toJSON: () => ({}) }) as DOMRect;

let container: HTMLElement;
let root: Root;
const text = (selector: string) => container.querySelector(selector)?.textContent ?? '';
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const find = (selector: string, label: string) => all(selector).find((element) => element.textContent?.trim().startsWith(label));
const click = (element: Element | null | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const view = (label: string) => click(find('.pf-subbar .tab', label));
const rows = () => all('.pf-body [role=option]').map((row) => row.textContent);
const render = (events: CapybaraEvent[] = pageEvents(), info = {}, connected = true) =>
  act(async () => root.render(<PerformancePanel session={perfSession(events, info, connected)} />));

beforeEach(() => {
  localStorage.clear();
  send.mockClear();
  perfCommand.mockClear();
  locate.mockReset();
  locate.mockResolvedValue([]);
  // happy-dom lays nothing out; the virtualized lists get 400px of height, so all their rows render.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pf-body') ? 400 : 28;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return box(this.classList.contains('pf-body') ? 400 : 28);
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the Performance overview', () => {
  it('shows the Web Vitals of the page load with what each points at, and explains one when clicked', async () => {
    await render();
    const cards = all('.pf-vitals .pf-card');
    expect(cards.map((card) => card.querySelector('.pf-card-name')?.textContent)).toEqual(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']);
    expect(cards[0]!.textContent).toContain('2.88s');
    expect(cards[0]!.textContent).toContain('needs improvement');
    expect(cards[0]!.textContent).toContain('img.perf-hero · loading took 2.83 s');
    expect(cards[1]!.textContent).toContain('poor');

    await click(cards[1]);
    expect(text('.pf-explain')).toContain('Processing took 924 ms of the 968 ms: React rendered for 615 ms, most of it in ProductRow');
    expect(text('.pf-explain')).toContain('onSlowSave and what it called ran for about 309 ms');
    await click(cards[0]);
    expect(text('.pf-explain')).toContain('2.6 s of it waiting for the server to start sending it');
  });

  it('fills its panels with the slowest of each list, and opens an entry in its own list', async () => {
    await render();
    const panel = (title: string) => all('.pf-panel').find((element) => element.querySelector('h4')?.textContent === title)!;
    expect(panel('Slowest interactions').querySelectorAll('.pf-prow')[0]!.textContent).toContain('button#slow-save');
    expect(panel('Slowest interactions').textContent).toContain('INP');
    expect(panel('Slowest resources').querySelector('.note')?.textContent).toBe('2 dev-server modules hidden');
    expect(panel('Layout shifts').textContent).toContain('1 shift right after input, not counted');
    expect(panel('Most render time').querySelector('.pf-prow')?.textContent).toContain('ProductRow×3,000');

    await click(panel('Longest frames').querySelectorAll('.pf-prow')[1]);
    expect(container.querySelector('.pf-subbar .tab[aria-selected=true]')?.textContent).toBe('Frames2');
    expect(text('.pf-dtitle')).toBe('Long frame · 120 ms');
  });

  it('says it was measured on a development build, and how to measure a production one', async () => {
    await render([...pageEvents(), event('perf.resources', { entries: [{ url: 'http://localhost:5173/node_modules/.vite/deps/react.js', type: 'script', start: 25, duration: 3, dev: true }] })]);
    expect(text('.pf-dev-text')).toContain('Measured on a development build (Vite dev server)');
    await click(find('.pf-dev button', 'How?'));
    expect(text('.pf-dev-more')).toContain("init({ appName: 'Example web app', allowProduction: true });");
    expect(text('.pf-dev-more')).toContain('vite build --sourcemap && vite preview');
  });

  it('asks the page to sample numbers while the monitor shows, and stops asking once it is gone', async () => {
    vi.useFakeTimers();
    await render();
    expect(perfCommand.mock.calls).toEqual([['web1', 'monitor', { ttl: 15_000 }]]);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(perfCommand).toHaveBeenCalledTimes(2);
    await view('Interactions');
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(perfCommand).toHaveBeenCalledTimes(2);
  });

  it('clears performance entries without touching logs or requests', async () => {
    await render();
    await click(find('.toolbar button', 'Clear'));
    expect(send).toHaveBeenCalledWith({ t: 'clear', sessionId: 'web1', scope: 'perf' });
  });

  it('highlights the element a metric points at in the page', async () => {
    await render();
    await click(all('.pf-vitals .pf-card')[0]);
    await click(find('.pf-explain button', 'Highlight in page'));
    expect(perfCommand).toHaveBeenCalledWith('web1', 'highlight', { selector: 'div#root > main.page > img.perf-hero' });
  });
});

describe('the Performance lists', () => {
  it('lists interactions slowest first, marks the one INP points at, and shows what ran during one', async () => {
    await render();
    await view('Interactions');
    expect(rows()).toEqual([
      expect.stringMatching(/^4\.24 sclick button#slow-saveINP.*968 ms$/),
      expect.stringMatching(/^7\.10 skeydown input#search.*232 ms$/),
      expect.stringMatching(/^6\.72 sclick button “Insert a banner \(layout shift\)”.*16 ms$/),
    ]);
    expect(all('.pf-head .pf-axis i').map((label) => label.textContent)).toEqual(['200 ms', '500 ms']);
    await click(all('.pf-body [role=option]')[0]);
    expect(text('.pf-dtitle')).toBe('click · button#slow-save');
    expect(all('.pf-lane-label').map((label) => label.textContent)).toEqual(['Interaction', 'Long frame', 'Scripts', 'React']);
    expect(text('.pf-ctable')).toContain('ProductRow');
    expect(text('.pf-scripts')).toContain('React event dispatchreact-dom');
    expect(text('.pf-scripts')).toContain('react-dom_client.js · DIV#root.onclick · runs onSlowSave and the React render');

    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(container.querySelector('.pf-detail')).toBeNull();
  });

  it("maps the app's own scripts to their source files, and names libraries by their file", async () => {
    locate.mockResolvedValue([{ file: 'src/Performance.tsx', line: 93, column: 25 }]);
    // Positions stay mapped for the rest of the visit, per session: a session of its own starts from none.
    await render(pageEvents(), { id: 'web2' });
    await view('Frames');
    expect(rows().map((row) => row?.slice(0, 40))).toEqual([expect.stringContaining('click on button#slow-save'), expect.stringContaining('crunchNumbers · Performance.tsx')]);
    await click(all('.pf-body [role=option]')[1]);
    expect(locate).toHaveBeenCalledWith('web2', [{ url: 'http://localhost:5173/src/Performance.tsx', offset: 2_870 }]);
    expect(text('.pf-loc')).toBe('src/Performance.tsx:93:25');

    await click(all('.pf-body [role=option]')[0]);
    // react-dom is named by its file: its place in node_modules would say no more.
    expect(locate).toHaveBeenCalledTimes(1);
    expect(text('.pf-scripts')).toContain('react-dom_client.js');
  });

  it("hides the dev server's modules until asked, and tags the image that was the largest paint", async () => {
    await render();
    await view('Resources');
    expect(rows()).toEqual([expect.stringContaining('/api/slow-imageLCP'), expect.stringContaining('/api/users')]);
    expect(text('.pf-strip')).toContain('2 resources · 2 dev-server modules hidden');
    await click(find('.toolbar .chip', 'Dev-server modules'));
    expect(rows()).toHaveLength(4);
  });

  it('shows the latest navigation, and what an earlier one did when it is picked', async () => {
    await render([
      ...pageEvents(),
      event('perf.navigation', { id: 2, type: 'soft-navigation', url: 'http://localhost:5173/cart', start: 8_000 }),
      event('perf.metric', { name: 'INP', value: 56, rating: 'good', id: 'v9', navigation: 2 }),
    ]);
    const select = container.querySelector<HTMLSelectElement>('.pf-subbar select')!;
    expect([...select.options].map((option) => option.textContent)).toEqual(['Route /cart (latest)', 'Page load /?perf=lcp']);
    const count = (label: string) => find('.pf-subbar .tab', label)?.querySelector('.count')?.textContent ?? '0';
    expect([count('Interactions'), count('Frames'), count('Timings')]).toEqual(['0', '1', '2']);
    expect(all('.pf-vitals .pf-card')[1]!.textContent).toContain('56ms');

    await act(async () => {
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect([count('Interactions'), count('Frames'), count('Timings')]).toEqual(['3', '1', '0']);
    expect(all('.pf-vitals .pf-card')[1]!.textContent).toContain('968ms');
  });
});

describe('the Performance tab on a production build', () => {
  const openSlowClick = async (id: string) => {
    await render(productionEvents(), { id, url: 'http://localhost:4173/' });
    await view('Interactions');
    await click(all('.pf-body [role=option]')[0]);
    // The answer to `locate` arrives a tick later.
    await act(async () => {});
  };

  it('leaves the names a minifier made out of the explanation, and says how to see source files', async () => {
    locate.mockImplementation(async (_session, positions) => (positions as unknown[]).map(() => null));
    await openSlowClick('prod1');
    expect(container.querySelector('.pf-dev')).toBeNull();
    expect(text('.pf-why p')).toBe(
      'Processing took 607 ms of the 640 ms: the event handlers, and what they made React render. A production build shortens names and gives no render times; the development build tells which handler and components.',
    );
    expect(text('.pf-detail .kv')).not.toMatch(/Component|Handler/);
    // The bundle holds the app and its packages alike, so an unmapped script is neither's.
    expect(all('.pf-script').map((row) => row.querySelector('.pf-fn')?.textContent)).toEqual(['DIV#root.onclick', 'TimerHandler:setTimeout']);
    expect(all('.pf-script .pf-tag').map((tag) => tag.textContent)).toEqual(['bundle', 'bundle']);
    expect(text('.pf-detail')).toContain('Serve source maps with the build');
  });

  it('names packages and source files from the build’s source maps', async () => {
    const mapped: Record<number, object> = {
      311206: { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 15_263, column: 10, name: 'dispatchDiscreteEvent' },
      324016: { file: 'src/Performance.tsx', line: 92, column: 16 },
    };
    locate.mockImplementation(async (_session, positions) => (positions as Array<{ offset: number }>).map((position) => mapped[position.offset] ?? null));
    await openSlowClick('prod2');
    expect(locate).toHaveBeenCalledWith('prod2', [
      { url: BUNDLE, offset: 311_206 },
      { url: BUNDLE, offset: 324_016 },
    ]);
    const scripts = all('.pf-script');
    expect(scripts[0]!.textContent).toBe('React event dispatchreact-dom604 msreact-dom-client.production.js · DIV#root.onclick · runs the event handlers and the React render');
    expect(scripts[1]!.querySelector('.pf-tag')?.textContent).toBe('your code');
    expect(scripts[1]!.querySelector('.pf-loc')?.textContent).toBe('src/Performance.tsx:92:16');
    expect(text('.pf-detail')).not.toContain('Serve source maps');
    expect(all('.pf-lane i').map((box) => box.textContent)).toContain('React event dispatch · 604 ms');
  });
});

describe('the Performance tab for a page in Safari', () => {
  it('says what the browser does not report, rather than that nothing happened', async () => {
    await render(safariEvents(), { id: 'safari1' });
    expect(all('.pf-vitals .pf-card')[2]!.textContent).toBe('CLSmissing—not in this browser');
    const panel = (title: string) => all('.pf-panel').find((element) => element.querySelector('h4')?.textContent === title)!;
    expect(panel('Longest frames').querySelector('.pf-panel-empty')?.textContent).toBe('This browser does not report long frames; Chrome and Edge do.');
    expect(panel('Layout shifts').querySelector('.pf-panel-empty')?.textContent).toBe('This browser does not report layout shifts; Chrome and Edge do.');
    await view('Frames');
    expect(text('.pf-list .empty')).toContain('This browser does not report long animation frames');
  });

  it('explains a slow interaction from React’s render times alone, and keeps the labels of a long scale apart', async () => {
    await render(safariEvents(), { id: 'safari2' });
    await view('Interactions');
    // On six seconds, 200 ms and 500 ms are a few pixels apart.
    expect(all('.pf-head .pf-axis i').map((label) => label.textContent)).toEqual(['500 ms']);
    await click(all('.pf-body [role=option]')[0]);
    expect(text('.pf-why p')).toBe(
      'Processing took 6.32 s of the 6.37 s: React rendered for 6.01 s, most of it in ProductRow (6 s of its own time), and onSlowSave and what it called ran for about 313 ms.',
    );
    expect(all('.pf-lane-label').map((label) => label.textContent)).toEqual(['Interaction', 'React']);
    expect(container.querySelector('.pf-scripts')).toBeNull();
  });
});

describe('the Performance tab without measurements', () => {
  it('says what it needs: a newer SDK, the plugin turned back on, or a page to use', async () => {
    await render([], { sdk: { name: '@capybara-devtools/web', version: '0.8.0' }, plugins: ['console', 'network'] });
    expect(text('.empty strong')).toBe('Update the SDK to measure performance');
    expect(text('.empty .code')).toBe('npm install @capybara-devtools/web@latest');
    await render([], { plugins: ['console', 'network'] });
    expect(text('.empty strong')).toBe('Performance is turned off for this app');
    await render([]);
    expect(text('.empty strong')).toBe('No measurements yet');
  });

  it('says React Native and Flutter apps are not measured yet, and where to look meanwhile', async () => {
    await render([], { platform: 'ios', sdk: { name: 'capybara-metro', version: '0.9.0' }, plugins: undefined });
    expect(text('.empty')).toContain('press j in Metro');
    await render([], { platform: 'android', sdk: { name: 'dart-vm-service', version: '0.6.0' }, plugins: undefined });
    expect(text('.empty')).toContain('flutter run --profile');
  });
});

describe('the Timing of a request', () => {
  const entry = (extra: Partial<NetworkEntry>): NetworkEntry => ({
    id: 'r1',
    seq: 1,
    ts: 1_700_000_000_000,
    initiator: 'fetch',
    method: 'GET',
    url: 'https://api.example.dev/v1/products?category=tea',
    requestHeaders: {},
    state: 'done',
    status: 200,
    ...extra,
  });
  const detail = (value: NetworkEntry) =>
    act(async () => root.render(<RequestDetail entry={value} session={perfSession([])} onClose={() => {}} resize={null} />));

  it('shows each step on the request’s own axis, with what took most of the time', async () => {
    await detail(
      entry({
        responseHeaders: { 'server-timing': 'db;dur=402;desc="products query"' },
        timing: { queued: 3, dns: 18, connect: 67, tls: 36, waiting: 486, download: 74, total: 648, protocol: 'h2' },
      }),
    );
    await click(find('.detail .subtabs .tab', 'Timing'));
    expect(text('.detail-body .note')).toMatch(/^Started \d\d:\d\d:\d\d\.000 · HTTP\/2 · not from the cache$/);
    expect(text('.pf-why strong')).toBe('Waiting for the server: 486 ms of 648 ms');
    expect(text('.pf-why p')).toContain('Its Server-Timing header says products query took 402 ms.');
    expect(all('.pf-trow .pf-tlabel').map((label) => label.textContent)).toEqual([
      'Queueing',
      'DNS lookup',
      'Initial connection',
      'TLS',
      'Waiting for server',
      'Content download',
    ]);
    expect(text('.pf-ttotal')).toBe('Total648 ms');
  });

  it('says why steps are missing: another origin hid them, or the response is still coming', async () => {
    await detail(entry({ timing: { hidden: true, total: 120 } }));
    await click(find('.detail .subtabs .tab', 'Timing'));
    expect(text('.pf-why strong')).toBe('Total 120 ms, steps hidden');
    expect(text('.pf-why p')).toContain('api.example.dev is another origin and does not send Timing-Allow-Origin');
    await detail(entry({ state: 'pending', status: undefined }));
    expect(text('.detail-body')).toBe('The steps come once the whole response is in.');
  });
});

describe('the Performance tab in the app', () => {
  it('opens with 5 and carries a red count of the poor metrics of the page', async () => {
    const meta: SessionMeta = {
      info: perfSession([]).meta.info,
      connected: true,
      lastSeen: 1,
      eventCount: 0,
    };
    await act(async () => {
      receive({ t: 'init', server: { version: '0.9.0', port: 7357, addresses: [] }, sessions: [meta] });
      receive({ t: 'history', sessionId: 'web1', events: pageEvents() });
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await act(async () => root.render(<App />));
    const tab = find('.tabs .tab', 'Performance')!;
    expect(tab.querySelector('.count.alert')?.textContent).toBe('1');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: '5' })));
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.pf-vitals')).not.toBeNull();
    expect(localStorage.getItem('capybara:tab')).toBe('performance');
  });
});
