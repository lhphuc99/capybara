import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFrameReader, parseFrame, watchFlutterPerformance, type FlutterFrame, type FlutterPerformanceHost } from '../src/flutter-performance.js';
import { dartCpuProfile, type VmCpuSamples } from '../src/flutter-record.js';

const frame = (number: number, startTime: number, build = 2_000, raster = 3_000): FlutterFrame => ({ number, startTime, elapsed: build + raster + 500, build, raster });

describe('createFrameReader', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const read = (frames: FlutterFrame[], rate = 60) => {
    const late: any[] = [];
    const seconds: any[] = [];
    const reader = createFrameReader({ late: (one) => late.push(one), second: (values) => seconds.push(values) }, { rate: () => rate, toPage: (micros) => micros / 1_000 });
    for (const one of frames) reader.add(one);
    vi.advanceTimersByTime(1_000);
    return { late, seconds };
  };

  it('adds a second of frames up, and tells each late one apart', () => {
    const { late, seconds } = read(Array.from({ length: 50 }, (_, i) => frame(i, i * 16_667, i === 20 ? 40_000 : 2_000)));
    expect(seconds).toEqual([{ frames: 50, jank: 1, build: 2, raster: 3, fps: 60 }]);
    expect(late).toEqual([{ type: 'flutter', start: 333.3, duration: 43.5, build: 40, raster: 3, budget: 16.7, number: 20 }]);
  });

  it('holds a frame to what the display gives one, by the microsecond', () => {
    // 16.9 ms is late at 60 Hz, though it is 16 ms to a tool that cuts the rest off.
    expect(read([frame(1, 0, 16_900)]).late).toHaveLength(1);
    expect(read([frame(1, 0, 16_600)]).late).toEqual([]);
    expect(read([frame(1, 0, 9_000)], 120).late).toMatchObject([{ budget: 8.3 }]);
  });

  it('counts a frame once, however often the service hands over its history', () => {
    const { seconds } = read([frame(1, 0), frame(2, 16_667), frame(1, 0), frame(2, 16_667)]);
    expect(seconds).toMatchObject([{ frames: 2 }]);
  });

  it('sends a burst of a thousand as one second and the ten latest', () => {
    const { late, seconds } = read(Array.from({ length: 1_000 }, (_, i) => frame(i, i * 60_000, 20_000 + i)));
    expect(seconds).toHaveLength(1);
    expect(late).toHaveLength(10);
    expect(late[0]).toMatchObject({ number: 990, skipped: 990 });
  });

  it('takes a pause for rest, and a frame that took long for slowness', () => {
    expect(read(Array.from({ length: 10 }, (_, i) => frame(i, i * 16_667 + (i >= 5 ? 500_000 : 0)))).seconds[0].fps).toBe(60);
    expect(read(Array.from({ length: 6 }, (_, i) => frame(i, i * 300_000, 290_000))).seconds[0].fps).toBe(3);
    expect(read([frame(1, 0), frame(2, 400_000)]).seconds[0].fps).toBeUndefined();
  });

  it('reads nothing from an event shaped otherwise', () => {
    expect(parseFrame({ number: 1, startTime: 2, elapsed: 3, build: 4, raster: 5, vsyncOverhead: 6 })).toEqual({ number: 1, startTime: 2, elapsed: 3, build: 4, raster: 5 });
    for (const data of [undefined, {}, { number: 1, startTime: 'x', elapsed: 3, build: 4, raster: 5 }, { number: 1, startTime: 2, elapsed: 3, build: -4, raster: 5 }]) expect(parseFrame(data)).toBeUndefined();
  });
});

describe('watchFlutterPerformance', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_100_000 }));
  afterEach(() => void vi.useRealTimers());

  const STARTED = 1_800_000_000_000;
  const now = () => ({ posted: Date.now(), heard: Date.now() });
  function app(overrides: Partial<FlutterPerformanceHost> & { debug?: boolean; profiler?: boolean; fps?: number; ahead?: number } = {}) {
    const asked: string[] = [];
    const sent: Array<{ kind: string; payload: any; mono?: number }> = [];
    /** The engine's clock, which began 50 s before page time 0. */
    let shift = 0;
    const host: FlutterPerformanceHost = {
      isolateId: 'isolates/1',
      startedAt: STARTED,
      frames: true,
      records: true,
      emit: (kind, payload, _ts, mono) => sent.push({ kind, payload, ...(mono !== undefined && { mono }) }),
      async call(method: string, params: any) {
        asked.push(method);
        const answers: Record<string, unknown> = {
          getVMTimelineMicros: { timestamp: (Date.now() - STARTED + 50_000 - shift) * 1_000 },
          ...(overrides.ahead !== undefined && { 'ext.dart.io.getHttpProfile': { type: 'HttpProfile', timestamp: (Date.now() + overrides.ahead) * 1_000, requests: [] } }),
          getIsolate: { extensionRPCs: ['ext.flutter.profileWidgetBuilds', ...(overrides.debug === false ? [] : ['ext.flutter.debugPaint'])] },
          '_flutter.listViews': { views: [{ id: '_flutterView/0x1', isolate: { id: 'isolates/1' } }] },
          '_flutter.getDisplayRefreshRate': params?.viewId === '_flutterView/0x1' ? { fps: overrides.fps ?? 120 } : undefined,
          getFlagList: { flags: [{ name: 'profiler', valueAsString: String(overrides.profiler ?? true) }] },
          getMemoryUsage: { heapUsage: 130, heapCapacity: 148, externalUsage: 7 },
        };
        if (!answers[method]) throw new Error(method);
        return answers[method] as never;
      },
      ...overrides,
    };
    return { asked, sent, watch: watchFlutterPerformance(host), sleep: (ms: number) => (shift += ms), of: (kind: string) => sent.filter((one) => one.kind === kind) };
  }

  it('says what kind of build it is, at which rate the display draws, and what can be asked of it', async () => {
    const debug = app();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(debug.of('perf.env')).toMatchObject([{ payload: { source: 'flutter', build: 'development', timeOrigin: STARTED, refreshRate: 120, controls: ['monitor', 'profile'] } }]);
    // One opened from its icon, whose VM takes no samples.
    const profile = app({ debug: false, profiler: false });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(profile.of('perf.env')).toMatchObject([{ payload: { build: 'production', controls: ['monitor'] } }]);
  });

  it('dates frames by the session, also after the computer slept, when the engine’s clock stood still', async () => {
    const { watch, sleep, of } = app({ fps: 60 });
    await vi.advanceTimersByTimeAsync(1_100);
    // 10 s into the session, heard of 100 ms after it was drawn.
    vi.setSystemTime(STARTED + 10_100);
    await watch.frame(frame(1, 60_000_000, 44_000), now());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(of('perf.frame')[0]!.payload).toMatchObject({ start: 10_000, build: 44 });
    sleep(3_600_000);
    vi.setSystemTime(STARTED + 3_620_100);
    await watch.frame(frame(2, 70_000_000, 44_000), now());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(of('perf.frame')[1]!.payload).toMatchObject({ start: 3_620_000 });
  });

  it.each([
    [3_000, true],
    [400, true],
    [-3_000, true],
    // Where the app does not say, its frames do.
    [3_000, false],
  ])('goes by the device’s time of day when it is %i ms ahead', async (ahead, told) => {
    // The app, and so page time 0, is dated by the device.
    const { asked, watch, of } = app({ fps: 60, startedAt: STARTED + ahead, ...(told && { ahead }) });
    await vi.advanceTimersByTimeAsync(1_100);
    const engine = Date.now() - STARTED + 50_000;
    // A recording can begin before the app draws anything.
    if (told) expect(Math.abs((await watch.zero()) / 1_000 - 50_000)).toBeLessThan(10);
    for (let number = 1; number <= 240; number++) {
      vi.setSystemTime(STARTED + engine - 50_000 + number * 100);
      // Drawn just now, and heard of 2 ms after it was posted.
      await watch.frame(frame(number, (engine + number * 100) * 1_000 - 50_500, 44_000, 3_000), { posted: Date.now() - 2 + ahead, heard: Date.now() });
    }
    expect(asked.filter((method) => method === 'getVMTimelineMicros').length).toBeLessThanOrEqual(3);
    await vi.advanceTimersByTimeAsync(1_000);
    const late = of('perf.frame');
    expect(late).toHaveLength(10);
    for (const { payload } of late) expect(Math.abs(payload.start - (engine - 50_000 + payload.number * 100 - 50.5))).toBeLessThan(10);
    // A CPU recording is dated the same way: the engine's clock read 50 s at page time 0.
    expect(Math.abs((await watch.zero()) / 1_000 - 50_000)).toBeLessThan(10);
  });

  it('reads memory only while someone watches', async () => {
    const { asked, watch, of } = app();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked).not.toContain('getMemoryUsage');
    watch.monitor(2_500);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(of('perf.samples').map((one) => one.payload.samples[0].values)).toEqual(Array.from({ length: 3 }, () => ({ jsHeap: 130, jsHeapTotal: 148, external: 7 })));
  });

  it('leaves the frames to the app’s package, and only ever asks', async () => {
    const { asked, watch, of } = app({ frames: false });
    await watch.frame(frame(1, 60_000_000, 44_000), now());
    watch.monitor(1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(of('perf.frame')).toEqual([]);
    expect(asked.filter((method) => /^(?:set|clear|request)|ext\.(?!dart\.io\.getHttpProfile$)/.test(method))).toEqual([]);
  });
});

describe('dartCpuProfile', () => {
  const fn = (name: string, uri: string, line: number, owner?: string) => ({
    kind: 'Dart',
    resolvedUrl: `file:///somewhere/${name}.dart`,
    function: { name, ...(owner && { owner: { type: '@Class', name: owner } }), location: { script: { uri }, line, column: 3 } },
  });
  const samples: VmCpuSamples = {
    samplePeriod: 1_000,
    functions: [fn('build', 'package:shop/badge.dart', 60, 'HeavyBadge'), fn('estimatePi', 'package:shop/badge.dart', 72), { kind: 'Native', function: { name: 'dart::Thread' } }, fn('performRebuild', 'package:flutter/src/widgets/framework.dart', 5_000, 'Element')],
    samples: [
      { tid: 1, timestamp: 1_003_000, stack: [1, 0, 3] },
      { tid: 1, timestamp: 1_002_000, stack: [2, 1, 0, 3] },
      { tid: 1, timestamp: 1_004_000, stack: [1, 0, 3] },
      { tid: 2, timestamp: 1_004_000, stack: [2] },
      { tid: 1, timestamp: 1_500_000, stack: [3] },
    ],
  };

  it('turns the VM’s stacks, the running function first, into a tree from the top', () => {
    const profile = dartCpuProfile(samples, { from: 1_000_000, to: 2_000_000 })!;
    const names = new Map(profile.nodes.map((node) => [node.id, node]));
    const path = (id: number): string[] => {
      const node = names.get(id)!;
      return [...(node.parent ? path(node.parent) : []), node.callFrame.functionName!];
    };
    expect(profile.samples.map((id) => path(id).slice(1).join(' > '))).toEqual([
      '(idle)',
      'Element.performRebuild > HeavyBadge.build > estimatePi > dart::Thread',
      'Element.performRebuild > HeavyBadge.build > estimatePi',
      'Element.performRebuild > HeavyBadge.build > estimatePi',
      // Nothing is sampled while the app rests: the last function is not taken to have gone on.
      '(idle)',
      'Element.performRebuild',
      '(idle)',
    ]);
    expect(profile.timeDeltas).toEqual([0, 2_000, 1_000, 1_000, 1_000, 495_000, 1_000]);
    expect(profile.nodes.find((node) => node.callFrame.functionName === 'estimatePi')!.callFrame).toMatchObject({ url: 'package:shop/badge.dart', lineNumber: 71, columnNumber: 2 });
  });

  it('takes a short gap within one function for samples the VM missed, and one between frames for rest', () => {
    const shared = [3, 3, 3, 3];
    const at = (timestamp: number, stack: number[]) => ({ tid: 1, timestamp, stack });
    const resting = (one: number[], other: number[], gap: number) =>
      dartCpuProfile({ ...samples, samples: [at(1_000_000, one), at(1_000_000 + gap, other)] }, { from: 1_000_000, to: 2_000_000 })!.samples.filter((id) => id === 2).length - 2;
    expect(resting([1, 0, ...shared], [1, 0, ...shared], 20_000)).toBe(0);
    expect(resting([1, 0, ...shared], [1, 0, ...shared], 200_000)).toBe(1);
    // Both are in a frame of Flutter's, and doing other things in it.
    expect(resting([1, 1, 1, 1, 1, ...shared], [0, 0, 0, 0, 0, ...shared], 13_000)).toBe(1);
  });

  it('has nothing to give when the VM took no samples', () => {
    expect(dartCpuProfile({ functions: [], samples: [] }, { from: 0, to: 1 })).toBeUndefined();
    expect(dartCpuProfile({}, { from: 0, to: 1 })).toBeUndefined();
  });
});
