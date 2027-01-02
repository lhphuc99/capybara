import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import type { PerfRecordingPayload } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PageRecorder, type PageRecorderHost } from '../src/chrome-record.js';
import { createRecordingStore, type RecordingStore } from '../src/recordings.js';

let dir: string;
let store: RecordingStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capybara-record-'));
  store = createRecordingStore({ dir });
});
afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const PROFILE = {
  nodes: [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [2] },
    { id: 2, callFrame: { functionName: 'save', url: 'http://localhost:5173/src/App.tsx', lineNumber: 9, columnNumber: 2 } },
  ],
  startTime: 2_000_000,
  endTime: 2_100_000,
  samples: [2, 2, 2],
  timeDeltas: [0, 1_000, 1_000],
};
const TRACE = JSON.stringify({ traceEvents: [{ name: 'thread_name', ph: 'M', pid: 1, tid: 1, ts: 0, args: { name: 'CrRendererMain' } }] }).replace('[{', '[\n{').replace('}]}', '}],"metadata":\n{}}');

/** A page whose answers a test can change; `said` is what sessions were told. */
function setup(answers: Record<string, (params: any) => unknown> = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const said: Array<{ session: string } & PerfRecordingPayload> = [];
  const host: PageRecorderHost = {
    store,
    tell: (session, recording) => said.push({ session, ...structuredClone(recording) }),
    locate: async (_session, positions) => positions.map(() => ({ file: 'src/App.tsx', line: 8, column: 1 })),
    call: async <T>(method: string, params: object = {}) => {
      calls.push({ method, params });
      const all: Record<string, (params: any) => unknown> = {
        'Performance.getMetrics': () => ({ metrics: [{ name: 'NavigationStart', value: 1 }] }),
        'Profiler.stop': () => ({ profile: PROFILE }),
        'Tracing.end': () => void setTimeout(() => recorder.onEvent('Tracing.tracingComplete', { stream: 's1', streamCompression: 'gzip' }), 0),
        'IO.read': () => ({ data: gzipSync(TRACE).toString('base64'), base64Encoded: true, eof: true }),
        'Runtime.getHeapUsage': () => ({ usedSize: 1_000 }),
        ...answers,
      };
      return ((await all[method]?.(params)) ?? {}) as T;
    },
    frame: 'F1',
    browserName: () => 'Chrome 158',
    conditions: () => '4× CPU',
    monitoring: () => false,
    origin: () => 'http://localhost:5173',
    keepsDom: () => false,
  };
  const recorder = new PageRecorder(host);
  const over = () => expect.poll(() => said.at(-1)?.state, { timeout: 3_000 }).toMatch(/done|failed/);
  return { recorder, calls, said, over, sent: () => calls.map((call) => call.method) };
}
const fileOf = (id: string) => gunzipSync(readFileSync(store.path(id)!)).toString();
const started = async (answer: Promise<{ id: string } | { heap: number }>) => ((await answer) as { id: string }).id;

describe('PageRecorder', () => {
  it('profiles until it is stopped, and says which function of the app took the time, on the page’s clock', async () => {
    const { recorder, said, over, sent } = setup();
    const id = await started(recorder.record('s1', { kind: 'record', what: 'cpu', seconds: 30 }));
    expect(said).toEqual([expect.objectContaining({ session: 's1', id, state: 'recording', duration: 30_000, conditions: '4× CPU' })]);
    await recorder.stop(id);
    await over();
    expect(said.map((one) => one.state)).toEqual(['recording', 'saving', 'done']);
    expect(said.at(-1)).toMatchObject({ start: 1_000, duration: 100, file: expect.stringMatching(/\.cpuprofile$/), cpu: { samples: 3, functions: [{ name: 'save', at: { file: 'src/App.tsx', line: 8 } }] } });
    expect(JSON.parse(fileOf(id))).toEqual(PROFILE);
    expect(sent()).toContain('Profiler.disable');
  });

  it('ends by itself once the time is over', async () => {
    const { recorder, said, over } = setup();
    await recorder.record('s1', { kind: 'record', what: 'cpu', seconds: 0.01 });
    expect(said[0]!.duration).toBe(1_000);
    await over();
    expect(said.at(-1)!.state).toBe('done');
  });

  it('takes one at a time, and another after', async () => {
    const { recorder, over } = setup();
    const id = await started(recorder.record('s1', { kind: 'record', what: 'cpu' }));
    await expect(recorder.record('s1', { kind: 'record', what: 'trace' })).rejects.toThrow('recording this page already');
    await recorder.stop(id);
    await over();
    await expect(recorder.stop(id)).rejects.toThrow('ended already');
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).resolves.toHaveProperty('id');
  });

  it('records the page load a reload brings, in its session, and in the old one when none comes', async () => {
    const { recorder, said, over, sent } = setup();
    const id = await started(recorder.record('s1', { kind: 'record', what: 'cpu', reload: true }));
    expect(said).toEqual([]);
    expect(sent().indexOf('Page.reload')).toBeGreaterThan(sent().indexOf('Profiler.start'));
    recorder.adopt('s2');
    expect(said).toEqual([expect.objectContaining({ session: 's2', state: 'recording', reload: true })]);
    await recorder.stop(id);
    await over();
    expect(said.every((one) => one.session === 's2')).toBe(true);
    expect(store.get(id)?.sessionId).toBe('s2');

    const other = setup();
    const lost = await started(other.recorder.record('s1', { kind: 'record', what: 'cpu', reload: true }));
    await other.recorder.stop(lost);
    await other.over();
    expect(other.said.at(-1)).toMatchObject({ session: 's1', state: 'done' });
  });

  it('asks Chrome for a trace without what costs most, and reads it back zipped', async () => {
    const { recorder, calls, said, over } = setup();
    const id = await started(recorder.record('s1', { kind: 'record', what: 'trace', shots: true }));
    const { traceConfig, streamCompression } = calls.find((call) => call.method === 'Tracing.start')!.params;
    expect([streamCompression, traceConfig.excludedCategories]).toEqual(['gzip', ['*']]);
    expect(traceConfig.includedCategories).toContain('disabled-by-default-devtools.screenshot');
    expect(traceConfig.includedCategories.join()).not.toContain('invalidation');
    await recorder.stop(id);
    await over();
    expect(said.at(-1)).toMatchObject({ state: 'done', trace: { longTasks: 0 }, notes: [expect.stringContaining('no pictures')] });
    expect(JSON.parse(fileOf(id)).traceEvents).toHaveLength(1);
    expect(calls.at(-1)!.method).toBe('IO.close');
  });

  it('says so when another client has Chrome’s one trace, and leaves no file', async () => {
    const { recorder, said } = setup({
      'Tracing.start': () => {
        throw new Error('Tracing has already been started (possibly in another tab).');
      },
    });
    await expect(recorder.record('s1', { kind: 'record', what: 'trace' })).rejects.toThrow('Something else is recording a trace in Chrome 158');
    expect(said).toEqual([]);
    await expect(recorder.record('s1', { kind: 'record', what: 'cpu' })).resolves.toHaveProperty('id');
  });

  it('ends a trace that is about to fill Chrome’s buffer, and says it stopped early', async () => {
    const { recorder, said, over } = setup();
    await recorder.record('s1', { kind: 'record', what: 'trace', seconds: 60 });
    recorder.onEvent('Tracing.bufferUsage', { percentFull: 0.5 });
    expect(said.at(-1)!.state).toBe('recording');
    recorder.onEvent('Tracing.bufferUsage', { percentFull: 0.97 });
    await over();
    expect(said.at(-1)).toMatchObject({ state: 'done', truncated: true });
  });

  it('writes a heap as it comes, tells how far it is, and asks first for a large one', async () => {
    const parts = ['{"snapshot":{"meta":{},"node_count":12,"edge_', 'count":34},"nodes":[1,2', ',3],"strings":["secret"]}'];
    const { recorder, said, over, sent } = setup({
      'HeapProfiler.takeHeapSnapshot': async () => {
        recorder.onEvent('HeapProfiler.reportHeapSnapshotProgress', { done: 1, total: 4 });
        for (const chunk of parts) recorder.onEvent('HeapProfiler.addHeapSnapshotChunk', { chunk });
      },
    });
    const id = await started(recorder.record('s1', { kind: 'record', what: 'heap' }));
    await over();
    expect(fileOf(id)).toBe(parts.join(''));
    expect(said.some((one) => one.progress === 0.25)).toBe(true);
    expect(said.at(-1)).toMatchObject({ state: 'done', heap: { used: 1_000, nodes: 12 } });
    // V8 would number every object anew, and two snapshots would not compare.
    expect(sent()).not.toContain('HeapProfiler.disable');

    const large = setup({ 'Runtime.getHeapUsage': () => ({ usedSize: 400 * 1024 * 1024 }) });
    await expect(large.recorder.record('s1', { kind: 'record', what: 'heap' })).resolves.toEqual({ heap: 400 * 1024 * 1024 });
    expect(large.said).toEqual([]);
    await expect(large.recorder.record('s1', { kind: 'record', what: 'heap', confirm: true })).resolves.toHaveProperty('id');
  });

  it('counts what code and rules were used, and lets go of what it turned on', async () => {
    const { recorder, said, over, sent } = setup({
      'CSS.startRuleUsageTracking': () => recorder.onEvent('CSS.styleSheetAdded', { header: { styleSheetId: 'c1', sourceURL: '', isInline: true, ownerNode: 7, length: 100 } }),
      'DOM.describeNode': () => ({ node: { attributes: ['type', 'text/css', 'data-vite-dev-id', '/shop/src/app.css'] } }),
      'CSS.stopRuleUsageTracking': () => ({ ruleUsage: [{ styleSheetId: 'c1', startOffset: 0, endOffset: 30, used: true }, { styleSheetId: 'c1', startOffset: 0, endOffset: 30, used: true }, { styleSheetId: 'c1', startOffset: 30, endOffset: 60, used: false }] }),
      'Profiler.takePreciseCoverage': () => ({
        result: [
          { url: 'https://cdn.test/a.js', functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }, { ranges: [{ startOffset: 2, endOffset: 6, count: 0 }] }] },
          { url: 'chrome-extension://x/b.js', functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] },
          { url: '', functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] },
        ],
      }),
    });
    const id = await started(recorder.record('s1', { kind: 'record', what: 'coverage' }));
    await recorder.stop(id);
    await over();
    expect(said.at(-1)).toMatchObject({
      state: 'done',
      coverage: { js: { total: 10, used: 6 }, css: { total: 100, used: 30 }, count: 2, files: [{ file: '/shop/src/app.css', kind: 'css' }, { file: 'https://cdn.test/a.js', kind: 'js' }] },
      notes: [expect.stringContaining('reload the page')],
    });
    expect(sent()).toEqual(expect.arrayContaining(['Profiler.stopPreciseCoverage', 'CSS.disable', 'DOM.disable']));
  });

  it('fails, with why, when the page goes or Chrome does not answer, and keeps no file', async () => {
    const { recorder, said, over } = setup();
    const id = await started(recorder.record('s1', { kind: 'record', what: 'cpu' }));
    recorder.end();
    await over();
    expect(said.at(-1)).toMatchObject({ state: 'failed', error: expect.stringContaining('closed before') });
    expect(store.path(id)).toBeUndefined();

    const broken = setup({
      'Profiler.stop': () => {
        throw new Error('Profiler.stop timed out');
      },
    });
    const other = await started(broken.recorder.record('s1', { kind: 'record', what: 'cpu' }));
    await broken.recorder.stop(other);
    expect(broken.said.at(-1)).toMatchObject({ state: 'failed', error: 'Profiler.stop timed out' });
  });
});
