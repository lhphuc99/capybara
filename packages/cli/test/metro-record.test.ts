import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import type { PerfRecordingPayload, RecordingView, ScriptPosition } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CdpError } from '../src/metro-debugger.js';
import { MetroRecorder, recordable } from '../src/metro-record.js';
import { createRecordingStore, type RecordingStore } from '../src/recordings.js';

const BUNDLE = 'http://127.0.0.1:8081/index.bundle//&platform=ios&dev=true';
/** The app's clock when it started, in ms; what it is asked for answers with it. */
const ZERO = 398_000;

let dir: string;
let store: RecordingStore;
/** What the UI is given to draw of each. */
let views: RecordingView[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'capybara-metro-record-'));
  store = createRecordingStore({ dir });
  views = [];
  const { create } = store;
  store.create = async (kind) => {
    const writer = await create(kind);
    const { finish } = writer;
    return {
      ...writer,
      finish(session, view) {
        if (view) views.push(view);
        return finish(session, view);
      },
    };
  };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Parts of a trace as React Native sends them: nodes name their parent, and parts without new nodes have none. */
const trace = () => {
  const call = (functionName: string, lineNumber?: number, url = BUNDLE) => ({ functionName, scriptId: 11, codeType: 'JS', ...(lineNumber !== undefined && { url, lineNumber, columnNumber: 2 }) });
  const event = (name: string, data: unknown) => ({ name, cat: 'disabled-by-default-v8.cpu_profiler', ph: 'P', id: '0x1', pid: 1, tid: 2, ts: (ZERO + 1_000) * 1_000, args: { data } });
  return [
    event('Profile', { startTime: (ZERO + 1_000) * 1_000 }),
    event('ProfileChunk', {
      cpuProfile: {
        nodes: [
          { id: 1, callFrame: { functionName: '(root)', scriptId: 0, codeType: 'other' } },
          { id: 2, parent: 1, callFrame: { functionName: '(idle)', scriptId: 0, codeType: 'other' } },
          { id: 3, parent: 1, callFrame: call('dispatchEvent', 20_670) },
          { id: 4, parent: 3, callFrame: call('onSlowPress', 126_807) },
          { id: 5, parent: 4, callFrame: call('now') },
        ],
        samples: [2, 2, 3],
      },
      timeDeltas: [0, 10_000, 10_000],
    }),
    event('ProfileChunk', { cpuProfile: { nodes: [], samples: [4, 5, 5, 2] }, timeDeltas: [10_000, 100_000, 100_000, 100_000] }),
    { name: 'TracingStartedInPage', args: { data: {} } },
  ];
};

function app(answers: Partial<Record<string, (params: any) => unknown>> = {}, traced: () => object[] = trace) {
  const calls: Array<[string, any]> = [];
  const told: PerfRecordingPayload[] = [];
  const recorder: MetroRecorder = new MetroRecorder({
    store,
    contextId: 7,
    tell: (_session, recording) => void told.push(recording),
    locate: async (_session, positions: ScriptPosition[]) =>
      positions.map((one) => ('line' in one && one.line === 20_671 ? { file: 'node_modules/react-native/Libraries/Renderer/ReactFabric-dev.js', line: 9, column: 1 } : { file: 'src/Checkout.tsx', line: 52, column: 3 })),
    async call(method: string, params: any = {}) {
      calls.push([method, params]);
      const answer = answers[method];
      if (answer) return (await answer(params)) as never;
      if (method === 'Runtime.evaluate') return { result: { value: JSON.stringify({ zero: ZERO, bundle: ZERO + 45 }) } } as never;
      if (method === 'Runtime.getHeapUsage') return { usedSize: 6_000_000, totalSize: 12_000_000 } as never;
      if (method === 'Tracing.end') {
        queueMicrotask(() => {
          const events = traced();
          recorder.onEvent('Tracing.dataCollected', { value: events.slice(0, 2) });
          recorder.onEvent('Tracing.dataCollected', { value: events.slice(2) });
          recorder.onEvent('Tracing.tracingComplete', { dataLossOccurred: false });
        });
      }
      return {} as never;
    },
  });
  return { recorder, calls, told, last: () => told.at(-1)! };
}

describe('recording a React Native app', () => {
  it('takes a CPU profile as a trace of the sampler alone, and tells the app’s code from its packages', async () => {
    const { recorder, calls, told, last } = app();
    const { id } = (await recorder.record('s1', { kind: 'record', what: 'cpu', seconds: 5 })) as { id: string };
    expect(calls.find(([method]) => method === 'Tracing.start')![1]).toEqual({ categories: 'disabled-by-default-v8.cpu_profiler' });
    expect(calls.map(([method]) => method)).not.toContain('Profiler.start');
    await recorder.stop(id);
    expect(told.map((one) => one.state)).toEqual(['recording', 'saving', 'done']);
    // 1 s after the app's start, on the clock the rest of the session goes by.
    expect(last()).toMatchObject({ kind: 'cpu', start: 1_000, duration: 330 });
    expect(last().cpu!.functions).toMatchObject([
      { name: 'now', kind: 'browser', self: 200 },
      { name: 'onSlowPress', kind: 'app', self: 100, at: { file: 'src/Checkout.tsx', line: 52 } },
      { name: 'react-native', kind: 'package', package: 'react-native', self: 10 },
    ]);
    const view = views[0]!;
    expect(view.profile!.frames.map((frame) => [frame.name, frame.package])).toEqual([['dispatchEvent', 'react-native'], ['onSlowPress', undefined], ['now', undefined]]);
    const file = JSON.parse(gunzipSync(readFileSync(store.path(id)!)).toString());
    expect(file).toMatchObject({ startTime: (ZERO + 1_000) * 1_000, samples: [2, 2, 3, 4, 5, 5, 2] });
  });

  it('keeps the samples of two threads apart, which number their functions alike', async () => {
    const { recorder, last } = app({}, () => [
      ...trace(),
      { name: 'Profile', id: '0x2', args: { data: { startTime: (ZERO + 1_050) * 1_000 } } },
      { name: 'ProfileChunk', id: '0x2', args: { data: { cpuProfile: { nodes: [{ id: 1, callFrame: { functionName: '(root)', scriptId: 0 } }, { id: 4, parent: 1, callFrame: { functionName: 'measureLayout', scriptId: 11 } }], samples: [4] }, timeDeltas: [0] } } },
    ]);
    const { id } = (await recorder.record('s1', { kind: 'record', what: 'cpu', seconds: 5 })) as { id: string };
    await recorder.stop(id);
    expect(last().cpu!.functions.map((one) => one.name)).toEqual(['now', 'onSlowPress', 'react-native']);
  });

  it('says so when something else is recording the app', async () => {
    const { recorder, told } = app({
      'Tracing.start': () => {
        throw new CdpError('Tracing has already been started', -32600);
      },
    });
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).rejects.toThrow('React Native DevTools');
    expect(told).toEqual([]);
    // And it can be tried again after.
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).rejects.toThrow('one recording at a time');
  });

  it('passes on why an app with several React Native instances is not recorded', async () => {
    const message = 'The Tracing domain is unavailable when multiple React Native hosts are registered.';
    const { recorder } = app({
      'Tracing.start': () => {
        throw new CdpError(message, -32600);
      },
    });
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).rejects.toThrow(message);
  });

  it('saves what there is when React Native ends the recording by itself', async () => {
    const { recorder, last } = app({
      'Tracing.end': () => {
        throw new CdpError('Tracing has not been started', -32600);
      },
    });
    await recorder.record('s1', { kind: 'record', what: 'cpu', seconds: 30 });
    recorder.onEvent('Tracing.dataCollected', { value: trace() });
    recorder.onEvent('Tracing.tracingComplete', { dataLossOccurred: true });
    await vi.waitFor(() => expect(last().state).toBe('done'));
    expect(last().notes).toEqual(['The app lost part of the samples: a shorter recording has them all.']);
  });

  it('writes the heap as it comes, and asks first for a large one', async () => {
    let used = 400 * 1024 * 1024;
    const { recorder, last } = app({
      'Runtime.getHeapUsage': () => ({ usedSize: used }),
      'HeapProfiler.takeHeapSnapshot': () => {
        recorder.onEvent('HeapProfiler.addHeapSnapshotChunk', { chunk: '{"snapshot":{"node_count":12,' });
        recorder.onEvent('HeapProfiler.addHeapSnapshotChunk', { chunk: '"edge_count":30}}' });
        return {};
      },
    });
    expect(await recorder.record('s1', { kind: 'record', what: 'heap' })).toEqual({ heap: used });
    used = 6_000_000;
    const { id } = (await recorder.record('s1', { kind: 'record', what: 'heap' })) as { id: string };
    await vi.waitFor(() => expect(last().state).toBe('done'));
    expect(last()).toMatchObject({ kind: 'heap', heap: { used: 6_000_000, nodes: 12, edges: 30 } });
    expect(last().notes![0]).toContain('every string of the app');
    expect(gunzipSync(readFileSync(store.path(id)!)).toString()).toBe('{"snapshot":{"node_count":12,"edge_count":30}}');
  });

  it('fails a recording whose app reloads, and refuses what it cannot record', async () => {
    const { recorder, last } = app();
    await recorder.record('s1', { kind: 'record', what: 'cpu' });
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).rejects.toThrow('already');
    recorder.end();
    await vi.waitFor(() => expect(last()).toMatchObject({ state: 'failed', error: 'The app closed or reloaded before the recording was saved' }));
    await expect(app().recorder.record('s1', { kind: 'record', what: 'coverage' })).rejects.toThrow('CPU profile or a heap snapshot');
  });
});

describe('recordable', () => {
  it('finds out without starting a recording', async () => {
    const asked: string[] = [];
    const call = (error: CdpError) =>
      (async (method: string) => {
        asked.push(method);
        if (method === 'Tracing.end') throw error;
        return {};
      }) as never;
    expect(await recordable(call(new CdpError('Tracing has not been started', -32600)))).toEqual(['profile', 'heap']);
    expect(await recordable(call(new CdpError("Unsupported method 'Tracing.end'", -32601)))).toEqual(['heap']);
    expect(new Set(asked)).toEqual(new Set(['Tracing.end', 'Runtime.getHeapUsage']));
  });
});
