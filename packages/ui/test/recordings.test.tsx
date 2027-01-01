// @vitest-environment happy-dom
import type { CapybaraEvent, PerfRecordingPayload, RecordingView } from '@capybara-devtools/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerformancePanel } from '../src/panels/PerformancePanel';
import { receive } from '../src/store';
import { event, pageEvents, perfSession } from './perf-fixture';

const { perfAction, readHeap } = vi.hoisted(() => ({
  perfAction: vi.fn(async (..._args: any[]): Promise<unknown> => ({ id: 'r1' })),
  readHeap: vi.fn(async (..._args: any[]): Promise<unknown> => ({ overview: { classes: [], count: 0, detached: 0, size: 0 } })),
}));
vi.mock('../src/connection', async (original) => ({ ...(await original<typeof import('../src/connection')>()), perfAction, readHeap, recordingUrl: (id: string, part = '') => `/recordings/${id}${part}` }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const text = (selector: string) => container.querySelector(selector)?.textContent ?? '';
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const find = (selector: string, label: string) => all(selector).find((element) => element.textContent?.includes(label));
const click = (element: Element | undefined) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    (element as HTMLElement).click();
  });
const controls = (...list: string[]) => event('perf.env', { source: 'chrome', controls: list as never });
const ALL = ['trace', 'profile', 'heap', 'coverage'];
const recording = (payload: Partial<PerfRecordingPayload>) => event('perf.recording', { id: 'r1', kind: 'trace', state: 'done', startedAt: 1_700_000_000_000, ...payload });
const local = (here = true) => receive({ t: 'init', server: { version: '0.12.0', port: 7357, addresses: [], edit: here, ...(here && { chrome: { browsers: [], open: false } }) } as never, sessions: [], baselines: {} } as never);
async function render(events: CapybaraEvent[], connected = true) {
  await act(async () => root.render(<PerformancePanel session={perfSession([...pageEvents(), ...events].map((one, index) => ({ ...one, seq: index + 1 })), {}, connected)} />));
  await click(find('.pf-subbar .tab', 'Recordings'));
}

beforeEach(() => {
  localStorage.clear();
  perfAction.mockClear();
  readHeap.mockClear();
  act(() => local());
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('recording a page', () => {
  it('says how to have one recorded that is not read through Chrome', async () => {
    await render([]);
    expect(text('.pf-rec')).toContain('npx capybara-devtools --chrome http://localhost:5173');
    expect(all('.pf-rec-new')).toEqual([]);
  });

  it('asks for what is chosen, and only offers what the browser can do', async () => {
    await render([controls('trace', 'heap')]);
    expect(all('.pf-rec-new .pf-seg button').map((button) => button.textContent)).toEqual(['Trace', 'Heap snapshot']);
    await click(find('.pf-rec-new button', 'Record'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'record', what: 'trace', seconds: 10, reload: false, shots: true });
    await click(find('.pf-rec-new .pf-seg button', 'Heap snapshot'));
    expect(all('.pf-rec-new select, .pf-rec-new input')).toEqual([]);
    await click(find('.pf-rec-new button', 'Take a snapshot'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'record', what: 'heap' });
  });

  it('asks before it writes a large heap, and leaves it at a no', async () => {
    perfAction.mockResolvedValueOnce({ heap: 400 * 1024 * 1024 });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    window.confirm = confirm;
    await render([controls('heap')]);
    await click(find('.pf-rec-new button', 'Take a snapshot'));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('400.0 MB'));
    expect(perfAction).toHaveBeenCalledTimes(1);
    perfAction.mockResolvedValueOnce({ heap: 400 * 1024 * 1024 });
    confirm.mockReturnValue(true);
    await click(find('.pf-rec-new button', 'Take a snapshot'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'record', what: 'heap', confirm: true });
  });

  it('is for this computer alone: another device sees the list, without files', async () => {
    act(() => local(false));
    await render([controls(...ALL), recording({ id: 'seen' })]);
    expect((container.querySelector('.pf-rec-new .btn.primary') as HTMLButtonElement).disabled).toBe(true);
    expect(text('.pf-rec-new')).toContain('Only the computer Capybara runs on');
    expect(all('.pf-rec-files')).toEqual([]);
  });

  it('shows one under way, which can be stopped, and then saved', async () => {
    await render([controls(...ALL), recording({ state: 'recording', duration: 10_000, startedAt: Date.now() - 3_100 })]);
    expect(text('.pf-rec-running')).toContain('Recording a trace · 3 s of 10 s');
    expect(all('.pf-rec-row')).toEqual([]);
    await click(find('.pf-rec-running button', 'Stop'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'stop', id: 'r1' });
    await render([controls(...ALL), recording({ state: 'saving' })]);
    expect(text('.pf-rec-running')).toContain('Saving the trace');
  });
});

describe('the list', () => {
  it('sums each up in a line, the newest first, and says why one failed or is gone', async () => {
    await render([
      controls(...ALL),
      recording({ id: 'r0', trace: { work: { script: 1_100, layout: 18, other: 30 }, longTasks: 2, tasks: [], gc: { count: 0, duration: 0 }, layouts: 1, styles: 1, script: 0, samples: 0, interval: 0, functions: [] } }),
      recording({ id: 'r2', kind: 'cpu', size: 2_048, file: 'a.cpuprofile', cpu: { script: 900, samples: 9, interval: 0.1, functions: [{ name: 'react-dom', kind: 'package', self: 700, total: 700 }, { name: 'slowFormat', kind: 'app', self: 600, total: 600 }] } }),
      recording({ id: 'r3', kind: 'coverage', coverage: { js: { total: 200_000, used: 50_000 }, css: { total: 1_000, used: 900 }, files: [], count: 1 } }),
      recording({ id: 'r4', kind: 'heap', gone: true }),
      recording({ id: 'r5', state: 'failed', error: 'The page closed' }),
    ]);
    expect(all('.pf-rec-sum').map((line) => line.textContent)).toEqual([
      'The page closed',
      'Deleted to make room for newer recordings',
      '25% of 195.3 KB JavaScript used · 90% of 1000 B CSS',
      'JavaScript 900 ms · most in slowFormat, 600 ms',
      '2 long tasks · JavaScript 1.1 s · Layout 18 ms',
    ]);
    const link = all('.pf-rec-files a')[1] as HTMLAnchorElement;
    expect([link.getAttribute('href'), link.getAttribute('download'), link.textContent]).toEqual(['/recordings/r2', 'a.cpuprofile', 'Download · 2.0 KB']);
    await click(find('.pf-rec-files button', 'Delete'));
    expect(perfAction).toHaveBeenLastCalledWith('web1', { kind: 'forget', id: 'r5' });
  });
});

describe('a recording', () => {
  const view: RecordingView = {
    tasks: [[100, 300]],
    work: { layout: [[350, 20]] },
    profile: {
      start: 2_000,
      end: 3_000,
      interval: 100,
      resources: ['http://localhost:5173/src/App.tsx'],
      frames: [{ name: 'save', resource: 0, line: 3, column: 1 }, { name: 'later', resource: 0, line: 9, column: 1 }],
      stacks: [{ frame: 0 }, { frame: 1 }],
      times: [100, 200, 300, 800],
      stackOf: [0, 0, 0, 1],
    },
  };
  const answer = (body: unknown, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it('opens a trace on its long tasks, and a task narrows the functions to its time', async () => {
    answer(view);
    await render([
      controls(...ALL),
      recording({
        id: 'timed',
        start: 2_000,
        duration: 1_000,
        trace: { work: { script: 300, layout: 20 }, longTasks: 1, tasks: [{ start: 2_100, duration: 300, work: { script: 280, layout: 20 }, top: { name: 'save', kind: 'app', self: 300, total: 300, at: { file: 'src/App.tsx', line: 3, column: 1 } } }], gc: { count: 0, duration: 0 }, layouts: 1, styles: 0, script: 300, samples: 4, interval: 100, functions: [] },
      }),
    ]);
    await click(find('.pf-rec-open', 'Trace'));
    expect(text('.pf-rec-head')).toContain('All recordings');
    expect(text('.pf-rec-task')).toContain('save 300 ms · src/App.tsx:3:1');
    expect(all('.pf-fn-name').map((row) => row.textContent)).toEqual([expect.stringContaining('save'), expect.stringContaining('later')]);
    await click(all('.pf-rec-task .link-button')[0]);
    expect(text('.pf-flame .note')).toContain('70 ms – 430 ms');
    expect(all('.pf-fn-name')).toHaveLength(1);
    await click(find('.pf-rec-head button', 'All recordings'));
    expect(all('.pf-rec-item')).toHaveLength(1);
  });

  it('says when its file is gone', async () => {
    answer({}, 404);
    await render([controls(...ALL), recording({ id: 'lost', kind: 'cpu' })]);
    await click(find('.pf-rec-open', 'CPU profile'));
    expect(text('.pf-rec .callout')).toBe('The file of this recording is gone.');
  });

  it('lists what was not used by file, without packages when asked', async () => {
    answer({
      coverage: [
        { file: 'node_modules/react-dom/index.js', kind: 'js', package: 'react-dom', total: 1_000, used: 100 },
        { file: 'src/App.tsx', kind: 'js', total: 500, used: 400 },
      ],
    });
    await render([controls(...ALL), recording({ id: 'cov', kind: 'coverage', coverage: { js: { total: 1_500, used: 500 }, css: { total: 0, used: 0 }, files: [], count: 2 } })]);
    await click(find('.pf-rec-open', 'Coverage'));
    expect(text('.pf-cov-sum')).toContain('1000 B of 1.5 KB JavaScript did nothing (67%)');
    expect(all('.pf-cov-file').map((file) => file.textContent)).toEqual(['node_modules/react-dom/index.jsreact-dom', 'src/App.tsx']);
    await act(async () => (container.querySelector('.pf-cov-sum input') as HTMLInputElement).click());
    expect(all('.pf-cov-file')).toHaveLength(1);
  });

  it('compares two heaps, hides the engine’s own objects, and names what holds one', async () => {
    readHeap.mockImplementation(async (_session: string, { before, holders }: { before?: string; holders?: string }) =>
      holders
        ? { paths: [{ self: 20, same: 4, steps: [{ name: 'window' }, { name: 'Array', via: 'leaked' }, { name: holders, via: '[3]' }] }] }
        : before
          ? { growth: { rows: [{ name: 'LeakedRow', count: 5, self: 100, added: 5, addedSelf: 100, before: { count: 0, self: 0 } }], count: 1, size: 2_048, sizeBefore: 1_024 } }
          : { overview: { classes: [{ name: 'system / Map', count: 9, self: 900, engine: true }, { name: '<li>', count: 7, self: 70, detached: 2 }], count: 2, detached: 2, size: 2_048 } },
    );
    await render([controls(...ALL), recording({ id: 'h1', kind: 'heap', startedAt: 1_000 }), recording({ id: 'h2', kind: 'heap', startedAt: 2_000 })]);
    await click(all('.pf-rec-open')[0]);
    expect(readHeap).toHaveBeenLastCalledWith('web1', { id: 'h2' });
    expect(all('button.pf-heap-row').map((row) => row.textContent)).toEqual(['<li>2 in no page770 B']);
    await act(async () => (container.querySelector('.pf-heap-bar input') as HTMLInputElement).click());
    expect(all('button.pf-heap-row')).toHaveLength(2);

    const select = container.querySelector('.pf-heap-bar select') as HTMLSelectElement;
    await act(async () => {
      select.value = 'h1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(text('.pf-heap-bar')).toContain('1.0 KB → 2.0 KB');
    expect(all('button.pf-heap-row').map((row) => row.textContent)).toEqual(['LeakedRow+5+100 B5100 B']);
    await click(find('button.pf-heap-row', 'LeakedRow'));
    expect(readHeap).toHaveBeenLastCalledWith('web1', { id: 'h2', holders: 'LeakedRow', before: 'h1' });
    expect(all('.pf-heap-path li').map((step) => step.textContent)).toEqual([' window', '.leaked Array', '[3] LeakedRow']);
    expect(text('.pf-heap-way')).toContain('and 4 more');
  });

  it('puts its pictures on the Timeline, and draws the calls of a slow interaction over time', async () => {
    const shots = recording({ id: 'pictures', trace: { work: {}, longTasks: 0, tasks: [], gc: { count: 0, duration: 0 }, layouts: 0, styles: 0, script: 0, samples: 0, interval: 0, functions: [], shots: [50, 400] } });
    await render([controls(...ALL), shots]);
    await click(find('.pf-subbar .tab', 'Timeline'));
    expect(all('.pf-rec-shots img').map((picture) => picture.getAttribute('src'))).toEqual(['/recordings/pictures/shots/0', '/recordings/pictures/shots/1']);

    const press = pageEvents().find((one) => one.kind === 'perf.interaction')!.payload as { start: number; duration: number };
    const sampled = event('perf.profile', { ...view.profile!, start: press.start, end: press.start + press.duration, times: [10, 110, 210, 310] });
    await render([sampled]);
    await click(find('.pf-subbar .tab', 'Overview'));
    await click(all('.pf-p-ix')[0]);
    await click(find('.pf-funcs button', 'Show the calls over time'));
    expect(all('.pf-funcs .pf-flame canvas')).toHaveLength(1);
    expect(text('.pf-funcs .pf-flame .note')).toContain('drag across to zoom');
  });
});
