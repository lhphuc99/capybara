import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { profileOf, sampleStacks } from '../src/plugins/performance/profile.js';

type Sample = { timestamp: number; stackId?: number };

const RESOURCES = ['http://localhost:5173/src/App.tsx', 'http://localhost:5173/node_modules/.vite/deps/react-dom_client.js'];
// 0 dispatch (react-dom) ← 1 onSave (app) ← 2 busy (app)
const FRAMES = [
  { name: 'dispatchDiscreteEvent', resourceId: 1, line: 100, column: 3 },
  { name: 'onSave', resourceId: 0, line: 20, column: 5 },
  { name: 'busy', resourceId: 0, line: 8, column: 3 },
];
const STACKS = [{ frameId: 0 }, { frameId: 1, parentId: 0 }, { frameId: 2, parentId: 1 }];
const trace = (samples: Sample[]) => ({ resources: RESOURCES, frames: FRAMES, stacks: STACKS, samples });

let clock = 0;
let made: FakeProfiler[] = [];
let allowed = true;
let samplesFor: (profiler: FakeProfiler) => Sample[] = () => [];

class FakeProfiler {
  readonly sampleInterval = 10;
  stopped = false;
  full?: () => void;
  constructor(readonly options: { sampleInterval: number; maxBufferSize: number }) {
    if (!allowed) throw Object.assign(new Error('JS profiling is disabled by Document Policy'), { name: 'NotAllowedError' });
    made.push(this);
  }
  addEventListener(_type: 'samplebufferfull', listener: () => void) {
    this.full = listener;
  }
  async stop() {
    this.stopped = true;
    return trace(samplesFor(this));
  }
}

function page(visible = true) {
  const listeners = new Set<() => void>();
  return {
    Profiler: FakeProfiler,
    performance: { now: () => clock },
    document: {
      visibilityState: visible ? 'visible' : 'hidden',
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    },
    listeners,
  };
}

beforeEach(() => {
  clock = 0;
  made = [];
  allowed = true;
  samplesFor = () => [];
});
afterEach(() => vi.useRealTimers());

describe('sampling call stacks', () => {
  it('says when the browser has no profiler, or the page was served without the header it needs', () => {
    expect(sampleStacks({ performance: { now: () => 0 } }, { interval: 10, buffer: 3_000, active: () => true }).state()).toBe('unsupported');
    allowed = false;
    expect(sampleStacks(page(), { interval: 10, buffer: 3_000, active: () => true }).state()).toBe('blocked');
  });

  it('cuts the samples of a slow moment out, with only the stacks, frames and scripts they use', async () => {
    const scope = page();
    const sampler = sampleStacks(scope, { interval: 10, buffer: 3_000, active: () => true });
    expect(sampler.state()).toBe('on');
    expect(made[0]!.options).toEqual({ sampleInterval: 10, maxBufferSize: 3_000 });
    samplesFor = () => [{ timestamp: 990 }, { timestamp: 1_005, stackId: 1 }, { timestamp: 1_015, stackId: 2 }, { timestamp: 1_025, stackId: 2 }, { timestamp: 1_400, stackId: 0 }];

    const [profile] = await sampler.cut([[1_000, 1_100]]);
    expect(profile).toEqual({
      start: 1_000,
      end: 1_100,
      interval: 10,
      resources: [RESOURCES[1], RESOURCES[0]],
      frames: [
        { name: 'dispatchDiscreteEvent', resource: 0, line: 100, column: 3 },
        { name: 'onSave', resource: 1, line: 20, column: 5 },
        { name: 'busy', resource: 1, line: 8, column: 3 },
      ],
      stacks: [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 1 }],
      times: [5, 15, 25],
      stackOf: [1, 2, 2],
    });
    // Reading stopped the profiler; the next one runs already.
    expect(made.map((profiler) => profiler.stopped)).toEqual([true, false]);
    expect(await sampler.cut([[2_000, 2_100]])).toEqual([]);
  });

  it('reads a moment that began before the profilers were swapped from both, and makes one function of their frames', async () => {
    vi.useFakeTimers();
    const sampler = sampleStacks(page(), { interval: 10, buffer: 3_000, active: () => true });
    samplesFor = (profiler) => (profiler === made[0] ? [{ timestamp: 23_990, stackId: 2 }] : [{ timestamp: 24_010, stackId: 2 }]);
    clock = 24_000;
    // Swapped at 80% of the buffer: 24 s of 30.
    vi.advanceTimersByTime(24_000);
    expect(made).toHaveLength(2);
    clock = 24_050;
    const [profile] = await sampler.cut([[23_980, 24_020]]);
    expect(profile!.times).toEqual([10, 30]);
    expect(profile!.stackOf).toEqual([2, 2]);
    expect(profile!.frames).toHaveLength(3);
  });

  it('stops while no one is connected or the page is out of view, and while held', () => {
    let connected = true;
    const scope = page();
    const sampler = sampleStacks(scope, { interval: 10, buffer: 3_000, active: () => connected && scope.document.visibilityState === 'visible' });
    connected = false;
    sampler.check();
    expect([sampler.state(), made[0]!.stopped]).toEqual(['paused', true]);
    connected = true;
    sampler.check();
    expect([sampler.state(), made]).toEqual(['on', [expect.anything(), expect.anything()]]);

    scope.document.visibilityState = 'hidden';
    for (const listener of scope.listeners) listener();
    expect(sampler.state()).toBe('paused');
    scope.document.visibilityState = 'visible';
    for (const listener of scope.listeners) listener();
    expect(sampler.state()).toBe('on');

    sampler.hold(true);
    sampler.check();
    expect(sampler.state()).toBe('paused');
    sampler.hold(false);
    expect(sampler.state()).toBe('on');

    sampler.stop();
    expect(sampler.state()).toBe('off');
    expect(scope.listeners.size).toBe(0);
  });

  it('keeps a profile to the limits, dropping the latest samples', () => {
    const many = Array.from({ length: 900 }, (_, i) => ({ timestamp: 1_000 + i * 10, stackId: 2 }));
    const profile = profileOf([trace(many)], 1_000, 10_000, 10)!;
    expect(profile.times).toHaveLength(600);
    expect(profile.truncated).toBe(true);
    expect(profileOf([trace([{ timestamp: 1_000 }])], 900, 1_100, 10)).toBeUndefined();
  });
});
