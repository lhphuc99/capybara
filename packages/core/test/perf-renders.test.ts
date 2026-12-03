// @vitest-environment happy-dom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PerfCommit } from '@capybara-devtools/protocol';
import { CLIENT_GLOBAL, performancePlugin, serialize, type PluginContext } from '../src/index.js';
import { watchRenders, type ReactInfo } from '../src/plugins/performance/renders.js';

type ReactModule = typeof import('react');

const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';
const scope = globalThis as Record<PropertyKey, any>;
const busy = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // stands in for an expensive render
  }
};

let React: ReactModule;
let createRoot: typeof import('react-dom/client').createRoot;
let commits: PerfCommit[] = [];
let info: ReactInfo | undefined;
let stopWatching: () => void;

beforeAll(async () => {
  scope.IS_REACT_ACT_ENVIRONMENT = true;
  // Before react-dom loads, as init() is: React turns its profiler timers on only for a hook it finds then.
  stopWatching = watchRenders(
    (commit) => commits.push(commit),
    (react) => (info = react),
    (error) => {
      throw error;
    },
  );
  React = await import('react');
  ({ createRoot } = await import('react-dom/client'));
});
afterAll(() => stopWatching());
beforeEach(() => {
  commits = [];
});

/** A root fiber as React hands it to the hook, for walks real React cannot be made to take. */
function syntheticRoot(children: number, profiled = true): { current: Record<string, unknown> } {
  let first: Record<string, unknown> | null = null;
  for (let i = 0; i < children; i++) first = { tag: 0, type: function Row() {}, flags: 1, alternate: null, actualDuration: 0.01, child: null, sibling: first };
  return { current: { tag: 3, child: first, ...(profiled ? { actualDuration: 50, actualStartTime: 1_000 } : { _debugOwner: null }) } };
}

describe('React render times', () => {
  it('reports each commit with components by their own time, DOM elements counted toward their component', async () => {
    const h = React.createElement;
    const Slow = React.memo(function Slow() {
      busy(4);
      return h('span', null, 'slow');
    });
    const Row = ({ i }: { i: number }) => h('li', null, `Row ${i}`);
    const List = ({ n }: { n: number }) => h('ul', null, ...Array.from({ length: n }, (_, i) => h(Row, { key: i, i })));
    const App = ({ n }: { n: number }) => h('div', null, h(Slow), h(List, { n }));
    const container = document.createElement('div');
    const root = createRoot(container);

    await React.act(async () => root.render(h(App, { n: 50 })));
    expect(info).toMatchObject({ profiling: true, version: React.version });
    const mount = commits.at(-1)!;
    expect(mount.duration).toBeGreaterThanOrEqual(4);
    // Not by its place in the list: on a busy machine, mounting the fifty rows can take longer than Slow does.
    const slow = mount.components.find((c) => c.name === 'Slow')!;
    expect(slow).toMatchObject({ count: 1, mounts: 1 });
    expect(slow.self).toBeGreaterThanOrEqual(3.5);
    expect(mount.components.find((c) => c.name === 'Row')).toMatchObject({ count: 50, mounts: 50 });
    expect(mount.components.map((c) => c.self)).toEqual([...mount.components.map((c) => c.self)].sort((a, b) => b - a));

    commits = [];
    await React.act(async () => {
      busy(2);
      root.render(h(App, { n: 51 }));
    });
    // Slow is memoized: it did not render again, so it is not in the update.
    const update = commits.at(-1);
    if (update) expect(update.components.map((c) => c.name)).not.toContain('Slow');
    await React.act(async () => root.unmount());
  });

  it('stops a walk through a very large tree and says so', () => {
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(60_000));
    const commit = commits.at(-1)!;
    expect(commit.truncated).toBe(true);
    expect(commit.components[0]!.count).toBeLessThanOrEqual(50_000);
    commits = [];
    // A list of a few thousand rows is walked whole while the walk stays within its time; the clock stands still here,
    // as a test runner is slower than a browser.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(15_000));
    clock.mockRestore();
    expect(commits.at(-1)).toMatchObject({ components: [expect.objectContaining({ name: 'Row', count: 15_000 })] });
    expect(commits.at(-1)!.truncated).toBeUndefined();
  });

  it('gives the walk more time after a commit that took long to render', () => {
    // A clock that moves a millisecond each time it is read: a slow walk, as Safari's of a page's first large commit.
    let time = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time++);
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(3_000));
    const slow = syntheticRoot(3_000);
    slow.current.actualDuration = 1_000;
    scope[HOOK].onCommitFiberRoot(1, slow);
    clock.mockRestore();
    expect(commits.map((commit) => commit.truncated)).toEqual([true, undefined]);
    expect(commits[1]!.components[0]).toMatchObject({ name: 'Row', count: 3_000 });
  });

  it('tells a development build that cannot time renders, because Capybara started after react-dom', () => {
    const seen: ReactInfo[] = [];
    const stop = watchRenders(
      () => {},
      (react) => seen.push(react),
      () => {},
    );
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(3, false));
    expect(seen).toEqual([{ profiling: false, note: expect.stringContaining('before react-dom loads'), version: React.version }]);
    // Another root that has timings, as the app's own does beside Next.js's dev overlay, takes over.
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(3));
    scope[HOOK].onCommitFiberRoot(1, syntheticRoot(3, false));
    stop();
    expect(seen.map((react) => react.profiling)).toEqual([false, true]);
  });
});

describe('performancePlugin', () => {
  function harness(platform: Parameters<typeof performancePlugin>[1], options: Parameters<typeof performancePlugin>[0] = {}) {
    const events: Array<{ kind: string; payload: any }> = [];
    const ctx: PluginContext = { emit: (kind, payload) => events.push({ kind, payload }), serialize, console };
    const plugin = performancePlugin(options, platform);
    const teardown = plugin.setup!(ctx) as () => void;
    const of = (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload);
    return { events, of, plugin, teardown };
  }

  function sampled() {
    let emit!: (kind: string, payload: unknown) => void;
    const cut = vi.fn(async (spans: Array<[number, number]>) =>
      spans.map(([from, to]) => ({ start: from, end: to, interval: 10, resources: [], frames: [{ name: 'busy' }], stacks: [{ frame: 0 }], times: [0], stackOf: [0] })),
    );
    const stacks = { state: vi.fn(() => 'on' as const), cut, check: vi.fn(), hold: vi.fn(), stop: vi.fn() };
    const run = harness(
      {
        build: 'development',
        observe: (send) => {
          emit = send as typeof emit;
          return () => {};
        },
        profile: () => stacks,
      },
      { renders: false },
    );
    const click = (id: number, start: number, duration: number) =>
      emit('perf.interaction', { id, type: 'click', start, duration, inputDelay: 5, processing: duration - 20, presentation: 15 });
    return { run, emit: (kind: string, payload: unknown) => emit(kind, payload), click, cut, stacks };
  }

  it('cuts a profile of a slow interaction and its long frame once they are reported, and says it samples', async () => {
    vi.useFakeTimers();
    const { run, emit, click, cut, stacks } = sampled();
    expect(run.of('perf.env').at(-1)).toEqual({ source: 'sdk', build: 'development', profiler: { state: 'on' } });
    click(1, 1_000, 300);
    emit('perf.frame', { type: 'loaf', start: 990, duration: 320, blocking: 270, scripts: [] });
    // Too quick for samples to say much.
    click(2, 5_000, 60);
    await vi.advanceTimersByTimeAsync(0);
    expect(cut).toHaveBeenCalledWith([[970, 1_330]]);
    expect(run.of('perf.profile')).toEqual([expect.objectContaining({ start: 970, end: 1_330 })]);

    expect(run.plugin.commands!.profile!({ hold: true })).toEqual({ state: 'on' });
    expect(stacks.hold).toHaveBeenCalledWith(true);
    run.teardown();
    expect(stacks.stop).toHaveBeenCalled();
  });

  it('sends three profiles at a time, the longest moments, and counts the ones it left out', async () => {
    vi.useFakeTimers();
    const { run, click, cut } = sampled();
    for (const [i, duration] of [150, 400, 200, 600, 120].entries()) click(i, i * 1_000, duration);
    await vi.advanceTimersByTimeAsync(0);
    expect(cut.mock.calls[0]![0].map(([from, to]) => to - from)).toEqual([440, 240, 640]);
    expect(run.of('perf.profile').map((profile) => profile.skipped)).toEqual([2, undefined, undefined]);
    run.teardown();
  });

  it('says when the page was out of view as the measuring started', () => {
    const hidden = harness({ build: 'development', background: () => true }, { renders: false });
    expect(hidden.of('perf.env')).toEqual([{ source: 'sdk', build: 'development', background: true }]);
    hidden.teardown();
    const shown = harness({ build: 'development', background: () => false }, { renders: false });
    expect(shown.of('perf.env')).toEqual([{ source: 'sdk', build: 'development' }]);
    shown.teardown();
  });

  it('says what it measures, starts the platform\'s observer, and answers status and highlight', () => {
    const observe = vi.fn(() => () => {});
    const highlight = vi.fn((selector: string) => selector === 'button#save');
    const run = harness({ build: 'development', observe, highlight, entryTypes: () => ['event'], timeOrigin: () => 1_700_000_000_000 }, { renders: false, interactionThreshold: 40 });
    expect(run.of('perf.env')).toEqual([{ source: 'sdk', build: 'development', timeOrigin: 1_700_000_000_000, entryTypes: ['event'] }]);
    expect(observe).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), { threshold: 40, resources: true, serialize });
    const { commands } = run.plugin;
    expect(commands!.highlight!({ selector: 'button#save' })).toEqual({ found: true });
    expect(commands!.highlight!({ selector: 'nope' })).toEqual({ found: false });
    expect(commands!.status!(undefined)).toMatchObject({ env: { source: 'sdk', build: 'development' }, monitoring: false });
    run.teardown();
  });

  it('samples while a viewer holds a lease, at most a minute ahead, and stops when it runs out', () => {
    vi.useFakeTimers();
    const stop = vi.fn();
    let n = 0;
    const run = harness({ build: 'development', monitor: () => ({ read: () => ({ domNodes: ++n }), stop }) }, { renders: false });
    const { until } = run.plugin.commands!.monitor!({ ttl: 600_000 }) as { until: number };
    expect(until - Date.now()).toBe(60_000);
    vi.advanceTimersByTime(3_000);
    expect(run.of('perf.samples').map((sample) => sample.samples[0].values.domNodes)).toEqual([1, 2, 3]);
    vi.advanceTimersByTime(60_000);
    expect(stop).toHaveBeenCalled();
    const count = run.of('perf.samples').length;
    vi.advanceTimersByTime(5_000);
    expect(run.of('perf.samples')).toHaveLength(count);
    run.teardown();
    vi.useRealTimers();
  });

  it('sends React commits once a second, the slowest twenty, and counts the rest', () => {
    vi.useFakeTimers();
    vi.stubGlobal(CLIENT_GLOBAL, { connected: true });
    const run = harness({ build: 'development' });
    for (let i = 0; i < 25; i++) {
      const root = syntheticRoot(2);
      root.current.actualDuration = 10 + i;
      root.current.actualStartTime = 100 * i;
      scope[HOOK].onCommitFiberRoot(1, root);
    }
    vi.advanceTimersByTime(1_000);
    const [batch] = run.of('perf.render');
    expect(batch.commits).toHaveLength(20);
    expect(batch.skipped).toBe(5);
    expect(batch.commits.map((commit: PerfCommit) => commit.duration)).toEqual(Array.from({ length: 20 }, (_, i) => 15 + i));
    expect(run.of('perf.env').at(-1)).toMatchObject({ react: { profiling: true } });
    run.teardown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});
