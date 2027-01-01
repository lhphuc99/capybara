import { describe, expect, it } from 'vitest';
import { TraceReader } from '../src/trace-reader.js';

const FRAME = 'F1';
const MAIN = { pid: 10, tid: 1 };
const x = (name: string, from: number, dur: number, extra: object = {}) => ({ name, ph: 'X', ...MAIN, ts: from, dur, ...extra });
const named = (pid: number, tid: number, name: string) => ({ args: { name }, name: 'thread_name', ph: 'M', pid, tid, ts: 0 });

const events = (): object[] => [
  named(10, 1, 'CrRendererMain'),
  named(20, 2, 'CrRendererMain'),
  named(10, 3, 'Compositor'),
  { name: 'TracingStartedInBrowser', ph: 'I', pid: 1, tid: 1, ts: 1_000_000, args: { data: { frames: [{ frame: FRAME, processId: 10 }, { frame: 'F2', processId: 20 }] } } },
  // A click of 120 ms: 100 of JavaScript, of which 10 went to collecting garbage, then style, layout and paint.
  x('RunTask', 1_100_000, 120_000),
  x('EventDispatch', 1_100_000, 100_000),
  x('FunctionCall', 1_101_000, 98_000),
  x('MinorGC', 1_150_000, 10_000),
  x('UpdateLayoutTree', 1_201_000, 4_000),
  x('Layout', 1_205_000, 8_000),
  x('Paint', 1_214_000, 3_000),
  x('RunTask', 1_300_000, 20),
  // Of another tab, and of a name that says nothing here.
  { ...x('RunTask', 1_100_000, 900_000), pid: 20, tid: 2 },
  x('LatencyInfo.Flow', 1_100_000, 500_000),
  { name: 'Screenshot', ph: 'O', pid: 1, tid: 9, ts: 1_120_000, args: { snapshot: 'AAAA' } },
  { name: 'Profile', ph: 'P', ...MAIN, ts: 1_100_000, id: '0x1', args: { data: { startTime: 1_100_000 } } },
  {
    name: 'ProfileChunk',
    ph: 'P',
    pid: 10,
    tid: 77,
    ts: 1_100_001,
    id: '0x1',
    args: { data: { cpuProfile: { nodes: [{ id: 1, callFrame: { functionName: '(root)' } }, { id: 2, parent: 1, callFrame: { functionName: 'save', url: 'http://localhost/a.js', lineNumber: 1, columnNumber: 0 } }], samples: [2, 2] }, timeDeltas: [0, 1_000] } },
  },
];
const METADATA = { 'clock-domain': 'MAC', command_line: '/Users/someone/Chrome --user-data-dir=/Users/someone/p' };
const asChrome = (list = events()) => `{"traceEvents":[\n${list.map((event) => JSON.stringify(event)).join(',\n')}],"metadata":\n${JSON.stringify(METADATA)}}`;

function read(text: string, size = 50) {
  const reader = new TraceReader(FRAME);
  let out = '';
  for (let i = 0; i < text.length; i += size) out += reader.push(text.slice(i, i + size));
  return { reader, file: JSON.parse(out + reader.end()) as { traceEvents: object[]; metadata: object } };
}

describe('TraceReader', () => {
  it('passes every event on, whatever parts it comes in, without what names this computer’s user', () => {
    for (const size of [1, 50, 1e9]) {
      const { file, reader } = read(asChrome(), size);
      expect(file.traceEvents).toEqual(events());
      expect(file.metadata).toEqual({ 'clock-domain': 'MAC' });
      expect(reader.events).toBe(events().length);
    }
  });

  it('reads the events on the line of the list’s brackets, as older browsers write them, and a list with none', () => {
    const old = `{"traceEvents":[${events().map((event) => JSON.stringify(event)).join(',')}]}`.replace(/\},\{"/g, '},\n{"');
    expect(read(old).file.traceEvents).toEqual(events());
    expect(read('{"traceEvents":[\n],"metadata":\n{}}').file).toEqual({ traceEvents: [], metadata: {} });
  });

  it('adds up the work of the page’s own main thread, each moment once', () => {
    const { reader } = read(asChrome());
    const { summary, tasks, work } = reader.finish(1_000_000);
    expect(summary.work).toEqual({ script: 90, gc: 10, style: 4, layout: 8, paint: 3, other: 5.02 });
    expect(summary.tasks).toEqual([{ start: 100, duration: 120, work: { script: 90, gc: 10, style: 4, layout: 8, paint: 3, other: 5 } }]);
    expect([summary.longTasks, summary.layouts, summary.styles, summary.gc]).toEqual([1, 1, 1, { count: 1, duration: 10 }]);
    expect(Object.values(summary.tasks[0]!.work).reduce((a, b) => a + b, 0)).toBeCloseTo(120);
    expect(tasks).toEqual([[100, 120]]);
    expect(work).toEqual({ gc: [[150, 10]], style: [[201, 4]], layout: [[205, 8]], paint: [[214, 3]] });
  });

  it('is of the time from its beginning on, on the page’s clock', () => {
    const before = [...events(), x('RunTask', 500_000, 100_000)];
    const reading = read(asChrome(before)).reader.finish(900_000);
    expect(reading.start).toBe(100);
    expect(reading.summary.tasks.map((task) => task.start)).toEqual([200]);
    expect(reading.profile).toMatchObject({ start: 200, times: [0, 1], stackOf: [0, 0] });
  });

  it('keeps its pictures, at most 60 spread over all of it', () => {
    const one = read(asChrome()).reader.finish(1_000_000);
    expect([one.shots, one.summary.shots]).toEqual([['AAAA'], [120]]);
    const many = Array.from({ length: 500 }, (_, i) => ({ name: 'Screenshot', ph: 'O', pid: 1, tid: 9, ts: 1_000_000 + i * 1_000, args: { snapshot: `S${i}` } }));
    const { shots, summary } = read(asChrome([...events(), ...many])).reader.finish(1_000_000);
    expect(shots.length).toBeLessThanOrEqual(60);
    expect(shots.length).toBeGreaterThan(25);
    expect(summary.shots!.at(-1)).toBeGreaterThan(450);
  });

  it('looks at the busier process of a page that moved to another', () => {
    const moved = [...events(), { name: 'FrameCommittedInBrowser', ph: 'I', pid: 1, tid: 1, ts: 1_400_000, args: { data: { frame: FRAME, processId: 20 } } }, ...Array.from({ length: 20 }, (_, i) => ({ ...x('RunTask', 2_000_000 + i * 100_000, 60_000), pid: 20, tid: 2 }))];
    expect(read(asChrome(moved)).reader.finish(0).summary.longTasks).toBe(21);
  });
});
