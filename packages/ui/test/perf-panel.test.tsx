// @vitest-environment happy-dom
import type { CapybaraEvent, PerfBaseline, PerfProfilePayload, SessionMeta } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { RequestDetail } from '../src/panels/network/RequestDetail';
import { receive, type NetworkEntry } from '../src/store';
import profilesJson from '../../protocol/test/fixtures/perf/profiles.json?raw';
import { BUNDLE, SAVE, event, pageEvents, perfSession, productionEvents, safariEvents } from './perf-fixture';

const { send, perfCommand, locate, editSource, takeBaseline, appCommand } = vi.hoisted(() => ({
  send: vi.fn(() => true),
  appCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ reloading: true })),
  perfCommand: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ found: true })),
  locate: vi.fn(async (..._args: unknown[]): Promise<unknown> => []),
  editSource: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  takeBaseline: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
}));
vi.mock('../src/connection', () => ({ send, perfCommand, locate, editSource, takeBaseline, appCommand, stateCommand: vi.fn(), storageCommand: vi.fn(), diagnose: vi.fn(), attachFlutter: vi.fn() }));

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
  editSource.mockClear();
  takeBaseline.mockClear();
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

describe('a page of another framework', () => {
  const env = (frameworks: object[], build = 'development') => event('perf.env', { source: 'sdk', build, timeOrigin: 1, frameworks } as never);
  const loaded = () => event('perf.navigation', { id: 0, type: 'navigate', url: 'http://localhost:5173/', start: 0 } as never);
  const pressed = () => event('perf.interaction', { id: 5, type: 'click', target: { selector: 'button#save', text: 'Save', component: 'App', handler: 'slowSave', source: { file: '/work/shop/src/App.vue', line: 0, column: 0 } }, start: 2_000, duration: 300, inputDelay: 2, processing: 280, presentation: 18 });

  it('is spoken of by its name, and a place without a line by its file', async () => {
    await render([env([{ name: 'vue', version: '3.5.49', renders: true }]), loaded(), pressed(), event('perf.render', { commits: [{ framework: 'vue', start: 2_010, duration: 120, components: [{ name: 'ListRow', self: 90, total: 90, count: 3_000 }] }] })]);
    expect(container.textContent).toContain('render times are Vue’s');
    await view('Interactions');
    await click(all('.pf-body [role=option]').find((row) => row.textContent?.includes('button#save')));
    expect(text('.pf-why-where')).toBe('slowSave in App · …/shop/src/App.vue');
    expect(text('.pf-detail')).toContain('Vue rendered for 120 ms');
    expect(text('.pf-detail')).toContain('Vue components');
    expect(text('.pf-detail')).not.toContain('React');
  });

  it('says why it has no render times', async () => {
    const note = 'Svelte does not say how long its components take to render.';
    await render([env([{ name: 'svelte', version: '5', renders: false, note }]), loaded(), pressed()]);
    await view('Renders');
    expect(container.textContent).toContain(note);
    expect(container.textContent).not.toContain('React');
  });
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

  it('says what each Web Vital measures from the (i) beside its name, without opening the card', async () => {
    await render();
    const info = (name: string) => container.querySelector<HTMLElement>(`.pf-vitals button[aria-label="What ${name} measures"]`);
    // As a pointer presses: the mousedown is what closes a note open elsewhere.
    const press = (element: Element | null | undefined) =>
      act(async () => {
        element!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        (element as HTMLElement).click();
      });
    expect(['LCP', 'INP', 'CLS', 'FCP', 'TTFB'].map((name) => info(name)?.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false', 'false', 'false']);
    expect(container.querySelector('.pf-info-note')).toBeNull();

    await press(info('LCP'));
    expect(info('LCP')!.getAttribute('aria-expanded')).toBe('true');
    expect(text('.pf-info-note')).toBe(
      'Largest Contentful PaintWhen the largest image or block of text in view finished painting, counted from the start of the page load. It stands for the moment the main content shows.Good: 2.5 s or less · Poor: over 4 s, by Google’s thresholds.',
    );
    // The note is said to a screen reader as it opens, and the card under the (i) was not pressed.
    expect(container.querySelector('.pf-info-note')!.closest('[role=status]')!.id).toBe(info('LCP')!.getAttribute('aria-controls'));
    expect(container.querySelector('.pf-explain')).toBeNull();

    await press(info('CLS'));
    expect(text('.pf-info-note')).toContain('Good: 0.1 or less · Poor: over 0.25');
    await press(info('INP'));
    expect(text('.pf-info-note')).toContain('Good: 200 ms or less · Poor: over 500 ms');

    // Escape closes the note alone: what is selected stays for the next press.
    await press(all('.pf-vitals .pf-card')[0]);
    await press(info('TTFB'));
    expect(all('.pf-info-note')).toHaveLength(1);
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(container.querySelector('.pf-info-note')).toBeNull();
    expect(container.querySelector('.pf-explain')).not.toBeNull();
    // Where a Web Vital is explained, its name has the (i) too.
    await press(container.querySelector('.pf-explain button[aria-label="What LCP measures"]'));
    expect(text('.pf-explain .pf-info-note')).toContain('Largest Contentful Paint');
    await act(async () => void document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(container.querySelector('.pf-info-note')).toBeNull();
  });

  it('says whose measurements these are: under the overview, and where a Web Vital is explained', async () => {
    await render();
    expect(text('.pf-measured')).toBe(
      'Web Vitals are measured in the page by Google’s web-vitals library, the way Chrome measures them, and rated against Google’s thresholds. Interactions, frames, layout shifts and resources are the browser’s own timings; render times are React’s.',
    );
    for (const card of [0, 1, 2]) {
      await click(all('.pf-vitals .pf-card')[card]);
      expect(text('.pf-explain-source')).toBe('Measured by Google’s web-vitals library, the way Chrome measures it.');
    }
  });

  it('fills its panels with the slowest of each list, and opens an entry in its own list', async () => {
    await render();
    const panel = (title: string) => all('.pf-panel').find((element) => element.querySelector('h4')?.textContent === title)!;
    expect(panel('Slowest interactions').querySelectorAll('.pf-prow')[0]!.textContent).toContain('button#slow-save');
    expect(panel('Slowest interactions').textContent).toContain('INP');
    expect(panel('Slowest resources').querySelector('.note')?.textContent).toBe('2 dev-server modules hidden');
    expect(panel('Layout shifts').textContent).toContain('1 shift right after input, not counted');
    expect(panel('Most render time').querySelector('.pf-prow')?.textContent).toContain('ProductRow×3,000');
    expect(panel('Most render time').querySelector('.note')?.textContent).toBe('1 commit');

    await click(panel('Longest frames').querySelectorAll('.pf-prow')[1]);
    expect(container.querySelector('.pf-subbar .tab[aria-selected=true]')?.textContent).toBe('Frames2');
    expect(text('.pf-dtitle')).toBe('Long frame · 120 ms');
  });

  it('says why a component rendered, beside its name and in its detail', async () => {
    const why = { sampled: 50, parent: 46, props: 4, state: 0, context: 0, changed: [{ name: 'onSelect', kind: 'function' as const, count: 4 }], by: 'ProductList' };
    await render([...pageEvents(), event('perf.render', { commits: [{ start: 9_000, duration: 300, components: [{ name: 'ProductRow', self: 280, total: 280, count: 3_000, why }] }] })]);
    await view('Renders');
    await click(find('.chip', 'Components'));
    const row = all('.pf-body [role=option]').find((element) => element.textContent?.startsWith('ProductRow'));
    expect(row?.querySelector('.pf-why-label')?.textContent).toBe('parent rendered');
    await click(row);
    const section = (title: string) => all('.section').find((element) => element.querySelector('h3')?.textContent?.startsWith(title))!;
    const tableRows = (title: string) => [...section(title).querySelectorAll('.pf-crow:not(.pf-chead)')].map((element) => element.textContent);
    expect(section('Why it rendered').querySelector('h3')?.textContent).toBe('Why it rendered 50 updates looked at');
    expect(tableRows('Why it rendered')).toEqual(['Same props; ProductList rendered92%46', 'Props changed8%4']);
    expect(tableRows('Props that changed')).toEqual(['onSelecta new function4']);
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

  it('reloads the page where its SDK can, to measure it from its start', async () => {
    await render();
    expect(find('.toolbar button', 'Reload page')).toBeUndefined();
    await render(pageEvents(), { plugins: ['performance', 'app'] });
    await click(find('.toolbar button', 'Reload page'));
    expect(appCommand).toHaveBeenCalledWith('web1', 'reload', undefined);
    // Offline, there is nothing to reload.
    await render(pageEvents(), { plugins: ['performance', 'app'] }, false);
    expect(find('.toolbar button', 'Reload page')).toBeUndefined();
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

  it('says when the interaction INP points at is no longer listed, as after Clear', async () => {
    // What is left after Clear: the page load's Web Vitals, and one quick click made since.
    const kept = pageEvents().filter((entry) => ['perf.env', 'perf.navigation', 'perf.metric'].includes(entry.kind));
    await render([...kept, event('perf.interaction', { id: 40, type: 'click', target: SAVE, start: 49_000, duration: 24, inputDelay: 0.1, processing: 23, presentation: 1 })]);
    await view('Interactions');
    expect(text('.pf-strip')).toContain('INP 968 mspoorof an interaction no longer in this list; INP counts the page since it loaded');
    expect(container.querySelector('.pf-body .pf-tag.accent')).toBeNull();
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

  it('shows everything since the page loaded, and one route when it is picked', async () => {
    await render([
      ...pageEvents(),
      event('perf.navigation', { id: 2, type: 'soft-navigation', url: 'http://localhost:5173/cart', start: 8_000 }),
      event('perf.metric', { name: 'INP', value: 56, rating: 'good', id: 'v9', navigation: 2 }),
    ]);
    const select = container.querySelector<HTMLSelectElement>('.pf-subbar select')!;
    expect([...select.options].map((option) => option.textContent)).toEqual(['All routes (2)', 'Route /cart (latest)', 'Page load /?perf=lcp']);
    const count = (label: string) => find('.pf-subbar .tab', label)?.querySelector('.count')?.textContent ?? '0';
    const pick = (value: string) =>
      act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    // A slow click stays in view after the route changed: the page's INP is the worst of any route.
    expect([count('Interactions'), count('Frames'), count('Timings')]).toEqual(['3', '2', '2']);
    expect(all('.pf-vitals .pf-card')[1]!.textContent).toContain('968ms');
    expect(text('.toolbar .note')).toContain('and 1 route change since');

    await pick('2');
    expect([count('Interactions'), count('Frames'), count('Timings')]).toEqual(['0', '1', '2']);
    expect(all('.pf-vitals .pf-card')[1]!.textContent).toContain('56ms');
    await pick('0');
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

  it('names the functions of the build from its source maps: a package’s as the package, and one put into its caller', async () => {
    // react-dom's dispatch runs the handler, and the handler a function the minifier put into it.
    const profile = () =>
      event('perf.profile', {
      start: 4_650,
      end: 5_310,
      interval: 10,
      resources: [BUNDLE],
      frames: [
        { name: 'cp', resource: 0, line: 1, column: 311_200 },
        { name: 'd', resource: 0, line: 1, column: 324_000 },
        { name: '', resource: 0, line: 1, column: 325_000 },
      ],
      stacks: [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 1 }],
      times: Array.from({ length: 60 }, (_, i) => 15 + i * 10),
      stackOf: Array.from({ length: 60 }, (_, i) => (i < 40 ? 2 : i < 55 ? 1 : 0)),
    });
    const mapped: Record<string, object> = {
      '311200': { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 15_263, column: 10, name: 'dispatchDiscreteEvent' },
      '324000': { file: 'src/Performance.tsx', line: 92, column: 16, name: 'onSlowSave' },
      '325000': { file: 'src/Performance.tsx', line: 30, column: 25, name: 'slowFormat', inlined: true },
    };
    locate.mockImplementation(async (_session, positions) => (positions as Array<{ column?: number }>).map((position) => mapped[String(position.column)] ?? null));
    await render([...productionEvents(), profile()], { id: 'prod3', url: 'http://localhost:4173/' });
    await view('Interactions');
    await click(all('.pf-body [role=option]')[0]);
    await act(async () => {});
    expect(all('.pf-fn-row:not(.pf-fn-more)').map((row) => row.querySelector('.pf-fn-name > span')?.textContent)).toEqual(['slowFormatinlined', 'onSlowSave', 'react-dom']);
    expect(text('.pf-fn-row.top .pf-fn-sub')).toBe('src/Performance.tsx:30:25');
    expect(text('.pf-why')).toContain('Slowest function slowFormat (inlined) · 400 ms');
    expect(text('.pf-funcs')).not.toContain('Serve source maps');
  });
});

describe('the Performance tab for a page that loaded out of view', () => {
  it('says that LCP and FCP are not measured, rather than waiting for them', async () => {
    const loaded = (background: boolean) => [
      event('perf.env', { source: 'sdk', build: 'development', entryTypes: ['event', 'largest-contentful-paint', 'layout-shift', 'paint', 'navigation'], ...(background && { background: true as const }) }),
      event('perf.navigation', { id: 0, type: 'reload', url: 'http://localhost:5173/', start: 0 }),
      event('perf.metric', { name: 'TTFB', value: 12, rating: 'good', id: 't', navigation: 0 }),
    ];
    await render(loaded(true), { id: 'hidden1' });
    const cards = all('.pf-vitals .pf-card');
    expect([cards[0]!.textContent, cards[3]!.textContent]).toEqual(['LCPmissing—the page loaded in the background', 'FCPmissing—the page loaded in the background']);
    expect(cards[0]!.title).toBe('Largest Contentful Paint: the page loaded in the background: browsers time no paint for a page that is not in view. Reload it where you can see it');
    // INP and CLS are measured all the same.
    expect(cards[1]!.textContent).toBe('INPwaiting—after a click, tap or key press');
    await render(loaded(false), { id: 'shown1' });
    expect(all('.pf-vitals .pf-card')[0]!.textContent).toBe('LCPwaiting—once the largest element paints');
  });
});

describe('the Performance tab for a page in Safari', () => {
  it('says what the browser does not report, rather than that nothing happened', async () => {
    await render(safariEvents(), { id: 'safari1' });
    expect(all('.pf-vitals .pf-card')[2]!.textContent).toBe('CLSmissing—not in this browser');
    const panel = (title: string) => all('.pf-panel').find((element) => element.querySelector('h4')?.textContent === title)!;
    expect(panel('Longest frames').querySelector('.pf-panel-empty')?.textContent).toBe('This browser does not report long frames; Chrome and Edge do, from version 123.');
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

describe('where an element is in the code', () => {
  const PLACE = { url: 'http://localhost:5173/src/Performance.tsx', line: 137, column: 15 };
  const placed = () =>
    pageEvents().map((entry) =>
      entry.kind === 'perf.interaction' && entry.payload.id === 11 ? ({ ...entry, payload: { ...entry.payload, target: { ...SAVE, source: PLACE } } } as CapybaraEvent) : entry,
    );
  const openSlowClick = async (id: string) => {
    locate.mockImplementation(async (_session, positions) => (positions as object[]).map((position) => ('line' in position ? { file: 'src/Performance.tsx', line: 110, column: 9 } : null)));
    await render(placed(), { id });
    await view('Interactions');
    await click(all('.pf-body [role=option]')[0]);
    // The answer to `locate` arrives a tick later.
    await act(async () => {});
  };

  it('shows the source file and line of an interaction’s handler, once the server mapped it', async () => {
    await openSlowClick('src1');
    expect(locate).toHaveBeenCalledWith('src1', [PLACE]);
    expect(all('.pf-detail .kv-row').map((row) => row.textContent)).toContain('Sourcesrc/Performance.tsx:110:9');
    // And at the top, with what took the time.
    expect(text('.pf-why-where')).toBe('onSlowSave in Performance · src/Performance.tsx:110:9');
    // A viewer on another device sees where, and has no editor to open it in.
    expect(find('.pf-dhead button', 'Open in editor')).toBeUndefined();
    expect(container.querySelector('button.pf-loc')).toBeNull();
  });

  it('says which component renders the element behind LCP, and labels the INP card by the control pressed', async () => {
    locate.mockImplementation(async (_session, positions) => (positions as object[]).map(() => ({ file: 'src/components/hero-section.tsx', line: 42, column: 11 })));
    const events = pageEvents().map((entry) =>
      entry.kind === 'perf.metric' && entry.payload.name === 'LCP'
        ? ({ ...entry, payload: { ...entry.payload, attribution: { ...entry.payload.attribution, component: 'HeroSection', source: { url: 'http://localhost:5173/src/components/hero-section.tsx', line: 177, column: 25 } } } } as CapybaraEvent)
        : entry.kind === 'perf.interaction' && entry.payload.id === 11
          ? ({ ...entry, payload: { ...entry.payload, target: { selector: 'div.flex > button.group.flex', text: 'Add to cart' } } } as CapybaraEvent)
          : entry,
    );
    await render(events, { id: 'src4' });
    const cards = all('.pf-vitals .pf-card');
    // The interaction says what the button is called; web-vitals has its selector alone.
    expect(cards[1]!.querySelector('.pf-card-sub')?.textContent).toBe('button “Add to cart” · processing 924 ms');
    await click(cards[0]);
    await act(async () => {});
    expect(text('.pf-explain-where')).toBe(' in HeroSection · src/components/hero-section.tsx:42:11');
  });

  it('says where the slowest interaction is handled when INP is explained', async () => {
    locate.mockImplementation(async (_session, positions) => (positions as object[]).map((position) => ('line' in position ? { file: 'src/Performance.tsx', line: 110, column: 9 } : null)));
    await render(placed(), { id: 'src5' });
    await click(all('.pf-vitals .pf-card')[1]);
    await act(async () => {});
    expect(locate).toHaveBeenCalledWith('src5', [PLACE]);
    expect(text('.pf-explain-where')).toBe(' in Performance · src/Performance.tsx:110:9');
  });

  it('does not take a place that maps into a package for the app’s own code', async () => {
    await act(async () => receive({ t: 'init', server: { version: '0.9.0', port: 7357, addresses: [], edit: true }, sessions: [] }));
    locate.mockImplementation(async (_session, positions) => (positions as object[]).map(() => ({ file: 'node_modules/@radix-ui/react-primitive/dist/index.mjs', line: 40, column: 9 })));
    await render(placed(), { id: 'src3' });
    await view('Interactions');
    await click(all('.pf-body [role=option]')[0]);
    await act(async () => {});
    expect(find('.pf-dhead button', 'Open in editor')).toBeUndefined();
    expect(container.querySelector('.kv .pf-loc')).toBeNull();
    expect(container.querySelector('.pf-why-where')).toBeNull();
    await act(async () => receive({ t: 'init', server: { version: '0.9.0', port: 7357, addresses: [] }, sessions: [] }));
  });

  it('opens it in the editor for a viewer on the computer Capybara runs on', async () => {
    await act(async () => receive({ t: 'init', server: { version: '0.9.0', port: 7357, addresses: [], edit: true }, sessions: [] }));
    await openSlowClick('src2');
    await click(find('.pf-dhead button', 'Open in editor'));
    expect(editSource).toHaveBeenCalledWith('src2', { file: 'src/Performance.tsx', line: 110, column: 9 });
    await click(container.querySelector('.kv button.pf-loc'));
    expect(editSource).toHaveBeenCalledTimes(2);
    await act(async () => receive({ t: 'init', server: { version: '0.9.0', port: 7357, addresses: [] }, sessions: [] }));
  });
});

describe('a baseline to compare with after a change', () => {
  const APP = 'Example web app http://localhost:5173';
  // What the page measured before the fix: the same click took 1.6 s.
  const baseline: PerfBaseline = {
    at: 1_700_000_000_000,
    // Taken before the page reloaded, in the session it had then.
    session: 'web0',
    seq: 40,
    url: 'http://localhost:5173/?perf=lcp',
    build: 'development',
    metrics: { LCP: 2_880, INP: 1_600, CLS: 0.12 },
    interactions: [{ key: 'pointer button#slow-save', duration: 1_600, inputDelay: 1, processing: 1_560, presentation: 39 }],
    inp: { key: 'pointer button#slow-save' },
  };
  const told = (value: PerfBaseline | null) => act(async () => receive({ t: 'baseline', app: APP, baseline: value }));
  afterEach(() => told(null));

  it('is taken with a button, which then says when it was taken and forgets it when pressed again', async () => {
    await render();
    const button = () => container.querySelector<HTMLButtonElement>('.pf-baseline')!;
    expect([button().textContent, button().getAttribute('aria-pressed')]).toEqual(['Set baseline', 'false']);
    await click(button());
    expect(takeBaseline).toHaveBeenCalledWith('web1', false);

    await told(baseline);
    await render();
    expect(button().textContent).toMatch(/^Baseline \d\d:\d\d:\d\d [AP]M ✕$|^Baseline \d\d:\d\d:\d\d ✕$/);
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(button().title).toContain('3 Web Vitals and 1 interactions');
    await click(button());
    expect(takeBaseline).toHaveBeenLastCalledWith('web1', true);
  });

  it('shows what changed since: on the cards, in the list, and phase by phase in the details', async () => {
    await told(baseline);
    await render();
    const cards = all('.pf-vitals .pf-card');
    // INP went from 1.6 s to 968 ms; LCP and CLS are what they were, so they say nothing.
    expect(cards[1]!.querySelector('.pf-delta')?.textContent).toBe('↓ 40% from 1.6 s');
    expect(cards[1]!.querySelector('.pf-delta')?.className).toContain('better');
    expect(cards[0]!.querySelector('.pf-delta')).toBeNull();
    expect(cards[2]!.querySelector('.pf-delta')).toBeNull();
    expect(all('.pf-grid3 .pf-panel')[0]!.querySelector('.pf-prow .pf-delta')?.textContent).toBe('↓ 40%');

    await view('Interactions');
    expect(all('.pf-body [role=option]').map((row) => row.querySelector('.pf-delta')?.textContent)).toEqual(['↓ 40%', undefined, undefined]);
    await click(all('.pf-body [role=option]')[0]);
    expect(text('.pf-cmp-text')).toBe('632 ms faster (↓ 40%): processing went from 1.56 s to 924 ms.');
    expect(all('.pf-cmp .num').map((cell) => cell.textContent)).toEqual(['1.6 s', '968 ms']);
    // An interaction the baseline has no measurement of is not compared.
    await click(all('.pf-body [role=option]')[1]);
    expect(container.querySelector('.pf-cmp')).toBeNull();
  });

  it('does not compare what the baseline was itself taken of', async () => {
    const taken = pageEvents();
    await told({ ...baseline, session: 'web1', seq: taken.at(-1)!.seq, interactions: [{ key: 'pointer button#slow-save', duration: 968, inputDelay: 0.5, processing: 924, presentation: 43 }] });
    // The same click again after the fix, in the same session.
    await render([...taken, event('perf.interaction', { id: 31, type: 'click', target: SAVE, start: 20_000, duration: 96, inputDelay: 1, processing: 60, presentation: 35 })]);
    await view('Interactions');
    expect(all('.pf-body [role=option]').map((row) => row.querySelector('.pf-delta')?.textContent)).toEqual([undefined, undefined, '↓ 90%', undefined]);
  });

  it('compares a page load only with the same page\'s, and INP only once its interaction was done again', async () => {
    // Taken on another page: its load is not this page's. The interaction is the same element wherever it is pressed.
    await told({ ...baseline, url: 'http://localhost:5173/cart', metrics: { LCP: 900, INP: 1_600, CLS: 0.3 } });
    await render();
    expect(all('.pf-vitals .pf-card').map((card) => card.querySelector('.pf-delta')?.textContent)).toEqual([undefined, '↓ 40% from 1.6 s', undefined, undefined, undefined]);
    expect(all('.pf-grid3 .pf-panel')[0]!.querySelector('.pf-prow .pf-delta')?.textContent).toBe('↓ 40%');

    // The slowest interaction then was another one, not done on this page yet: a low INP now would say nothing.
    await told({ ...baseline, metrics: { LCP: 4_000, INP: 1_600 }, inp: { key: 'pointer button#checkout', name: '“Check out”' } });
    await render();
    const cards = all('.pf-vitals .pf-card');
    // The card says what to do instead of a change, and not the baseline's number: beside 968 ms it would read as one.
    expect(cards.map((card) => card.querySelector('.pf-delta')?.textContent)).toEqual(['↓ 28% from 4 s', 'press “Check out” again to compare', undefined, undefined, undefined]);
    expect(cards[1]!.querySelector('.pf-delta')?.className).toBe('pf-delta pf-delta-wait');
    expect(cards[1]!.title).toContain('The baseline measured 1.6 s; to compare, do the interaction that was the slowest again (“Check out”).');
    await click(cards[1]);
    expect(text('.pf-explain-then')).toBe('The baseline measured 1.6 s. To compare, do the interaction that was the slowest again (“Check out”).');
    await click(all('.pf-vitals .pf-card')[0]);
    expect(text('.pf-explain-then')).toBe('The baseline measured 4 s.');
    // FCP has no baseline: nothing is said of one.
    await click(all('.pf-vitals .pf-card')[3]);
    expect(container.querySelector('.pf-explain-then')).toBeNull();
  });

  it('asks for a reload on the page the baseline was taken of, where INP and CLS can only grow', async () => {
    const taken = pageEvents();
    await told({ ...baseline, session: 'web1', seq: taken.at(-1)!.seq, metrics: { LCP: 2_880, INP: 968, CLS: 0.12 } });
    // The same click again after the fix: the page's INP still counts the slow one.
    await render([...taken, event('perf.interaction', { id: 31, type: 'click', target: SAVE, start: 20_000, duration: 96, inputDelay: 1, processing: 60, presentation: 35 })]);
    const hints = () => all('.pf-vitals .pf-card').map((card) => card.querySelector('.pf-delta')?.textContent);
    expect(hints()).toEqual(['reload to compare', 'reload to compare', 'reload to compare', undefined, undefined]);
    expect(all('.pf-vitals .pf-card')[1]!.title).toContain('to compare, reload the page, then do the interaction that was the slowest again (button#slow-save).');
    // What got worse since the baseline shows without a reload.
    await told({ ...baseline, session: 'web1', seq: taken.at(-1)!.seq, metrics: { LCP: 2_880, INP: 484, CLS: 0.06 } });
    await render(taken);
    expect(hints()).toEqual(['reload to compare', '↑ 100% from 484 ms', '↑ 100% from 0.06', undefined, undefined]);
  });

  it('does not compare one route\'s Web Vitals with the page\'s', async () => {
    await told({ ...baseline, metrics: { LCP: 4_000, INP: 1_600 } });
    await render([...pageEvents(), event('perf.navigation', { id: 2, type: 'soft-navigation', url: 'http://localhost:5173/cart', start: 8_000 })]);
    expect(all('.pf-vitals .pf-card')[0]!.querySelector('.pf-delta')?.textContent).toBe('↓ 28% from 4 s');
    const select = container.querySelector<HTMLSelectElement>('.pf-subbar select')!;
    await act(async () => {
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('.pf-vitals .pf-delta')).toBeNull();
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

  it('says what an app that measures nothing needs', async () => {
    await render([], { platform: 'ios', sdk: { name: '@capybara-devtools/react-native', version: '0.11.1' }, plugins: ['console'] });
    expect(text('.empty strong')).toBe('This app measures nothing yet');
    expect(text('.empty .code')).toBe('npm install @capybara-devtools/react-native@latest');
    await render([], { platform: 'ios', sdk: { name: 'metro', version: '0.12.0' }, plugins: undefined });
    expect(text('.empty')).toContain('what you press show up here');
    await render([], { platform: 'android', sdk: { name: 'dart-vm-service', version: '0.6.0' }, plugins: undefined });
    expect(text('.empty strong')).toBe('No frames yet');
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

describe('the Performance timeline', () => {
  const range = () => text('.pf-tl-range');
  const lane = (label: string) => {
    const name = all('.pf-tl-lanes > .pf-lane-label').find((element) => element.textContent?.startsWith(label));
    return name?.nextElementSibling as HTMLElement | undefined;
  };
  const boxes = (label: string) => [...(lane(label)?.querySelectorAll<HTMLElement>('.pf-tl-box') ?? [])];
  // A narrow box says nothing inside; its name is the first part of its label.
  const name = (box: HTMLElement) => box.getAttribute('aria-label')?.split(' · ')[0];

  it('opens on the page load with its milestones and a lane for each kind of entry', async () => {
    await render();
    await view('Timeline');
    expect(all('.pf-tl-flag').map((flag) => flag.textContent)).toEqual(['TTFB', 'FCP', 'LCP']);
    expect(range()).toContain('0 – 3.17 s');
    expect(all('.pf-tl-lanes > .pf-lane-label').map((label) => label.textContent)).toEqual([
      'Milestones',
      'Images',
      'Fetch/XHR',
      'Long frames',
      'Layout shifts',
      'Interactions',
      'Renders',
      'Marks',
    ]);
    expect(boxes('Images').map((box) => box.textContent)).toEqual(['slow-image']);
  });

  it('shows the dev-server modules only when asked, as the Resources list does', async () => {
    await render();
    await view('Timeline');
    expect(lane('Scripts')).toBeUndefined();
    await click(find('.toolbar .chip', 'Dev-server modules'));
    expect(boxes('Scripts')).toHaveLength(2);
  });

  it('shows everything with All, and opens a long frame it shows in Frames', async () => {
    await render();
    await view('Timeline');
    await click(find('.pf-tl-seg button', 'All'));
    expect(range()).toContain('0 – 9.57 s');
    await click(boxes('Long frames').find((box) => box.textContent === '962 ms'));
    expect(text('.pf-tl-picked')).toContain('Long frame · 962 ms');
    expect(text('.pf-tl-picked')).toContain('blocking 911 ms · 1 script');
    await click(find('.pf-tl-picked .link-button', 'Open in Frames'));
    expect(find('.pf-subbar .tab', 'Frames')?.getAttribute('aria-selected')).toBe('true');
    expect(text('.pf-detail .pf-dtitle')).toContain('962 ms');
  });

  it('marks a shift right after input as not counted, and says when the browser reports no long frames', async () => {
    await render();
    await view('Timeline');
    await click(find('.pf-tl-seg button', 'All'));
    expect(boxes('Layout shifts').map((box) => [name(box), box.classList.contains('muted')])).toEqual([
      ['0.02', true],
      ['0.12', false],
    ]);
    await render(safariEvents());
    await view('Timeline');
    expect(lane('Long frames')?.textContent).toContain('This browser does not report long frames');
  });

  it('zooms with its buttons, its keys and a drag across the lanes', async () => {
    await render();
    await view('Timeline');
    await click(container.querySelector('[aria-label="Zoom in"]'));
    expect(range()).toContain('792 ms – 2376 ms');
    await act(async () => {
      container.querySelector('.pf-tl [aria-label="Zoom in"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
    });
    expect(range()).toContain('0 – 3.17 s');
    const target = lane('Images')!;
    // One event at a time, as a browser sends them: each renders before the next.
    for (const [type, clientX] of [['pointerdown', 100], ['pointermove', 400], ['pointerup', 400]] as const) {
      await act(async () => {
        target.dispatchEvent(new PointerEvent(type, { clientX, button: 0, bubbles: true }));
      });
    }
    expect(range()).toContain('352 ms – 1408 ms');
  });

  it('zooms in on a box of several requests until they part, and lists requests that overlap in Resources', async () => {
    const small = [300, 310, 320, 330, 340].map((start, i) => ({ url: `http://localhost:5173/api/part/${i}`, type: 'fetch', start, duration: 5 }));
    const together = Array.from({ length: 6 }, (_, i) => ({ url: `http://localhost:5173/img/${i}.png`, type: 'img', start: 1_000 + i, duration: 500 - i * 10 }));
    await render([...pageEvents(), event('perf.resources', { entries: [...small, ...together] })]);
    await view('Timeline');
    const merged = boxes('Fetch/XHR').find((box) => box.classList.contains('merged'));
    expect(merged?.getAttribute('aria-label')).toMatch(/^5 fetch\/xhr · 300 ms – 345 ms · select to zoom in$/);
    await click(merged);
    expect(boxes('Fetch/XHR').map((box) => box.textContent)).toEqual(['0', '1', '2', '3', '4']);

    await click(find('.pf-tl-seg button', 'Load'));
    const overlapping = () => boxes('Images').find((box) => box.classList.contains('merged'));
    await click(overlapping());
    await click(overlapping());
    expect(find('.pf-subbar .tab', 'Resources')?.getAttribute('aria-selected')).toBe('true');
  });
});

describe('what to fix', () => {
  const titles = () => all('.pf-fix .pf-fix-title').map((title) => title.textContent);

  it('lists what to fix, most at stake first, the first one open with why, how and where', async () => {
    await render();
    expect(titles()).toEqual(['Pressing “Slow click (300 ms)” spends 924 ms in JavaScript', 'ProductRow mounts 3,000 times for one click', 'The LCP image takes long to download']);
    expect(all('.pf-fix .pf-fix-stake').map((stake) => stake.textContent)).toEqual(['INP · up to 924 ms', 'INP · up to 603 ms', 'LCP · up to 2.61 s']);
    const open = container.querySelector('.pf-fix-row.open')!;
    expect(open.querySelector('.pf-fix-why')?.textContent).toBe('onSlowSave in Performance and what it set off run for 924 ms; React renders for 615 ms, most of it in ProductRow (603 ms).');
    expect(open.textContent).toContain('React’s development build renders several times slower than production.');
    expect(text('.pf-fix-note')).toBe('Not checked on a development build, where they would only describe the dev server: requests made twice, page weight.');

    await click(find('.pf-fix-row.open .pf-fix-links .link-button', 'click at'));
    expect(find('.pf-subbar .tab', 'Interactions')?.getAttribute('aria-selected')).toBe('true');
    expect(text('.pf-detail .pf-dtitle')).toContain('button#slow-save');
  });

  it('opens one at a time, and highlights the element it is about', async () => {
    await render();
    await click(all('.pf-fix-head')[2]);
    expect(all('.pf-fix-row.open').map((row) => row.querySelector('.pf-fix-title')?.textContent)).toEqual(['The LCP image takes long to download']);
    await click(find('.pf-fix-row.open .btn', 'Highlight in page'));
    expect(perfCommand).toHaveBeenCalledWith(expect.any(String), 'highlight', { selector: 'div#root > main.page > img.perf-hero' });
  });

  it('says it found nothing in a page without slow parts', async () => {
    await render(pageEvents().filter((entry) => !['perf.metric', 'perf.interaction', 'perf.render'].includes(entry.kind)));
    expect(text('.pf-fix .note')).toBe('Nothing found in what was measured so far');
  });
});

describe('which functions ran', () => {
  // A real profile of the example app's slow click, moved onto the fixture's slow click (4.24 s, 968 ms).
  const recorded = (JSON.parse(profilesJson) as { profiles: PerfProfilePayload[] }).profiles[0]!;
  const sampled = () => event('perf.profile', { ...recorded, start: 4_235, end: 4_235 + (recorded.end - recorded.start) });
  const env = (profiler: { state: 'on' | 'blocked' | 'unsupported' }) => event('perf.env', { source: 'sdk', build: 'development', profiler });
  const openSave = async (events: CapybaraEvent[], info = {}) => {
    await render(events, info);
    await view('Interactions');
    await click(find('.pf-body [role=option]', '4.24'));
  };

  it('lists the functions of a slow click by their own time, and says which one of the app took the most', async () => {
    await openSave([...pageEvents(), sampled()]);
    const rows = all('.pf-fn-row:not(.pf-fn-more)').map((row) => [row.querySelector('.pf-fn-name > span')?.textContent, row.querySelector('.pf-fn-ms')?.textContent, row.querySelector('.pf-fn-pct')?.textContent]);
    // Only the samples within the click: the profile runs on 120 ms past it.
    expect(rows.slice(0, 2)).toEqual([
      ['slowFormat', '413 ms', '43%'],
      ['busy', '307 ms', '32%'],
    ]);
    expect(text('.pf-fn-row.top .pf-fn-sub')).toContain('Performance.tsx:16');
    expect(text('.pf-why')).toContain('Slowest function slowFormat · 413 ms');
  });

  it('keeps to one phase of the click, and shows the call tree', async () => {
    await openSave([...pageEvents(), sampled()]);
    await click(find('.pf-fn-phases button', 'Input delay'));
    expect(text('.pf-funcs')).toContain('No JavaScript ran then');
    await click(find('.pf-fn-phases button', 'Whole interaction'));
    await click(find('.pf-fn-foot .link-button', 'Show the call tree'));
    const nodes = all('.pf-fn-node').map((node) => node.querySelector('b')?.textContent);
    expect(nodes.slice(0, 3)).toEqual(['react-dom', 'ProductRow', 'slowFormat']);
    expect(text('.pf-fn-node')).toContain('27 frames');
  });

  it('says how to get samples where the page could give them', async () => {
    await openSave([...pageEvents(), env({ state: 'blocked' })]);
    expect(text('.pf-fn-setup')).toContain("server: { headers: { 'Document-Policy': 'js-profiling' } },");
  });

  it('says a browser that cannot sample has none, and says nothing for an SDK that does not sample', async () => {
    await openSave([...pageEvents(), env({ state: 'unsupported' })]);
    expect(text('.pf-fn-none')).toContain('this browser does not sample JavaScript');
  });

  it('says nothing about samples for an SDK that does not take them', async () => {
    await openSave(pageEvents());
    expect(container.querySelector('.pf-funcs, .pf-fn-none')).toBeNull();
  });

  it('says why a slow click has no samples, while the page takes them', async () => {
    await openSave([...pageEvents(), env({ state: 'on' })]);
    expect(text('.pf-fn-none')).toBe('Which functions ran: no samples for this one. The page was out of view, or not connected to Capybara, while it ran. Do it again to see them.');
    // One the page left out, elsewhere in the session.
    await openSave([...pageEvents(), env({ state: 'on' }), event('perf.profile', { ...recorded, start: 90_000, end: 90_000 + recorded.end - recorded.start, skipped: 2 })], { id: 'skipped1' });
    expect(text('.pf-fn-none')).toContain('The page sends at most 3 a second and 30 a minute, the longest first, and left some out.');
  });

  it('says when another site’s script ran, whose functions the browser leaves out', async () => {
    const widget = () =>
      event('perf.frame', {
        type: 'loaf',
        start: 4_700,
        duration: 140,
        blocking: 90,
        scripts: [{ invoker: 'TimerHandler:setTimeout', invokerType: 'user-callback', url: 'https://widgets.example.com/chat.js', start: 4_702, duration: 120 }],
      });
    await openSave([...pageEvents(), sampled(), widget()]);
    expect(text('.pf-funcs')).toContain('Scripts of widgets.example.com ran 120 ms here. The browser leaves the functions of another site’s scripts out of the samples');
  });

  it('says under the overview where the functions come from, or what they need', async () => {
    await render([...pageEvents(), env({ state: 'on' })]);
    expect(text('.pf-measured')).toMatch(/React’s\. The functions of slow moments are the browser’s samples of the page’s call stacks, every 10 ms while the page is in view\.$/);
    await render([...pageEvents(), env({ state: 'blocked' })]);
    expect(text('.pf-measured')).toContain('have the dev server send the header Document-Policy: js-profiling with the page.');
  });
});

describe('what the page told about itself', () => {
  it('says what likely moved the page in a layout shift, with the element to highlight and its place in the code', async () => {
    const banner = { selector: 'main.page > img.banner', component: 'Promo', source: { file: 'src/Promo.tsx', line: 8, column: 7 } };
    await render([
      ...pageEvents(),
      event('perf.shift', {
        start: 9_000,
        value: 0.18,
        hadRecentInput: false,
        sources: [{ target: { selector: 'main.page > ul.perf-list' }, from: [24, 300, 900, 400], to: [24, 420, 900, 400] }],
        causes: [{ kind: 'image', target: banner, url: 'http://localhost:5173/banner.jpg' }],
      }),
    ]);
    await view('Layout shifts');
    await click(find('.pf-body [role=option]', '9.00'));
    expect(text('.pf-why')).toContain('Likely the image banner.jpg with no size. Give it width and height attributes, or a CSS aspect-ratio');
    const cause = container.querySelector('.pf-cause')!;
    expect(cause.querySelector('.pf-sel')?.textContent).toBe('image banner.jpg with no size');
    expect(cause.textContent).toContain('it had no size, and took its room only then. · Promo · src/Promo.tsx:8:7');
    await click(cause.querySelector('button'));
    expect(perfCommand).toHaveBeenCalledWith('web1', 'highlight', { selector: 'main.page > img.banner' });
  });

  it('shows a run of shifts, frame after frame as an animation makes them, as one', async () => {
    await render([
      ...pageEvents(),
      event('perf.shift', {
        start: 9_000,
        value: 0.072,
        hadRecentInput: false,
        count: 36,
        duration: 584,
        sources: [{ target: { selector: 'main.page > ul.perf-list' }, from: [24, 300, 900, 400], to: [24, 460, 900, 400] }],
        causes: [{ kind: 'animation', target: { selector: 'div.perf-grow' }, property: 'height' }],
      }),
      event('perf.metric', { name: 'CLS', value: 0.072, rating: 'good', id: 'v9', navigation: 0, attribution: { target: 'main.page > ul.perf-list', time: 9_300, value: 0.002 } }),
    ]);
    // CLS names one frame of the run; the run is what opens.
    await click(all('.pf-vitals .pf-card')[2]);
    await click(find('.pf-explain .link-button', 'Open the shift'));
    expect(text('.pf-detail .kv')).toContain('Frames36 shifts over 584 ms, taken together');
    expect(text('.pf-why')).toContain('Likely the animation of height on div.perf-grow. Animate transform instead');
    expect(text('.pf-body [aria-selected=true]')).toContain('36 frames');
  });

  it('tells what the LCP element was, and why the browser asked for it late', async () => {
    await render([
      ...pageEvents(),
      event('perf.metric', {
        name: 'LCP',
        value: 2_880,
        rating: 'needs-improvement',
        id: 'v3',
        navigation: 0,
        attribution: { target: 'img.hero', url: 'http://localhost:5173/hero.jpg', element: { tag: 'img', lazy: true, sized: false, natural: [2400, 900], shown: [849, 318] }, ttfb: 18, loadDelay: 1_400, loadDuration: 300, renderDelay: 36 },
      }),
    ]);
    await click(all('.pf-vitals .pf-card')[0]);
    expect(text('.pf-explain-facts')).toBe('img · lazy-loaded · no width and height · 2400×900 file shown at 849×318');
    expect(text('.pf-explain')).toContain('it has loading="lazy", so the browser waited for layout to show it in view');
  });

  it('checks the page again when asked, where the page sent what it is made of', async () => {
    await render();
    expect(find('.pf-fix .link-button', 'Check the page again')).toBeUndefined();
    perfCommand.mockResolvedValue({ sent: true });
    await render([...pageEvents(), event('perf.page', { navigation: 0, dpr: 2, viewport: 'width=device-width, initial-scale=1', elements: 120 })], { id: 'page1' });
    await click(find('.pf-fix .link-button', 'Check the page again'));
    expect(perfCommand).toHaveBeenCalledWith('page1', 'inspect', undefined);
  });

  describe('with workers', () => {
    const started = (id: string, name = 'search') => event('thread.start', { id, name, url: `http://localhost:5173/${name}.worker.ts` });
    const task = (start: number, duration: number, thread = 'w1', extra = {}) => ({ ...event('perf.task', { start, duration, cause: 'message', handler: 'onRequest', ...extra }), thread }) as CapybaraEvent;
    const section = () => text('.pf-workers');

    it('lists them with the longest thing each did, and nothing for a page without', async () => {
      await render();
      expect(section()).toBe('');
      await render([...pageEvents(), started('w1'), task(5_000, 300), task(6_000, 80), started('w2', 'parse')]);
      expect(all('.pf-workers p').map((line) => line.textContent)).toEqual(['searchrunning2 long tasks, the longest 300 ms in onRequest', 'parserunningnothing that long']);
      await render([...pageEvents(), started('w1'), started('w2'), event('thread.end', { id: 'w1' })]);
      expect(section()).toContain('1 running, 1 ended');
    });

    it('draws what a worker did during an interaction in a lane of its own', async () => {
      const events = pageEvents();
      const press = events.find((one) => one.kind === 'perf.interaction' && one.payload.target === SAVE)!.payload as { start: number };
      await render([...events, started('w1'), task(press.start + 10, 120), task(press.start + 60_000, 90)]);
      await view('Interactions');
      await click(all('.pf-body [role=option]')[0]);
      expect(all('.pf-lane-label').map((label) => label.textContent)).toContain('search');
      expect(all('.pf-lanes [title]').filter((one) => one.getAttribute('title')?.includes('onRequest'))).toHaveLength(1);
    });

    it('has a lane for them in the timeline, and says what one is', async () => {
      await render([...pageEvents(), started('w1'), task(100, 300)]);
      await view('Timeline');
      const label = all('.pf-lane-label').find((one) => one.textContent?.startsWith('Workers'));
      expect(label).toBeDefined();
      const box = all('.pf-tl-lanes button').find((one) => one.getAttribute('title')?.startsWith('onRequest'));
      await click(box);
      expect(text('.pf-tl-card')).toContain('search · 300 ms');
      expect(text('.pf-tl-card')).toContain('the page could go on');
    });
  });
});
