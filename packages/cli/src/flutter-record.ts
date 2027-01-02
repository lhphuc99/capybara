import { fromCpuProfile, RECORDING_DEFAULT_SECONDS, RECORDING_MAX_SECONDS, type CpuProfile, type CpuProfileNode, type DartPackages, type PerfAction, type PerfProfilePayload } from '@capybara-devtools/protocol';
import { recordedFunctions } from './recorded-functions.js';
import { Recorder, type RecordingHost, type Run } from './recorder.js';

/** A function of the VM's samples: where it is comes with it, `kind` is `Dart`, `Native`, `Stub`, `Collected`… */
interface VmFunction {
  kind?: string;
  resolvedUrl?: string;
  function?: { name?: string; owner?: { type?: string; name?: string }; location?: { script?: { uri?: string }; line?: number; column?: number } };
}

export interface VmCpuSamples {
  samplePeriod?: number;
  timeOriginMicros?: number;
  timeExtentMicros?: number;
  functions?: VmFunction[];
  /** `stack` has the function running first, as indexes into `functions`. */
  samples?: Array<{ tid?: number; timestamp?: number; stack?: number[]; truncated?: boolean }>;
}

export interface FlutterRecorderHost extends RecordingHost {
  call<T>(method: string, params?: object, timeout?: number): Promise<T>;
  isolateId: string;
  /** Page time 0 in microseconds of the clock the samples go by. */
  zero(): Promise<number>;
  packages: DartPackages | undefined;
}

/** The answer names every function of the app, called or not: 16 MB for a small one. */
const SAVE_TIMEOUT_MS = 90_000;

/** Records which Dart functions run, from the samples the VM takes all the time of an app `flutter run` started. */
export class FlutterRecorder extends Recorder<FlutterRecorderHost> {
  constructor(host: FlutterRecorderHost) {
    super(host, 'The app closed or restarted before the recording was saved');
  }

  async record(sessionId: string, action: Extract<PerfAction, { kind: 'record' }>): Promise<{ id: string }> {
    if (this.run || this.starting) throw new Error('Capybara is recording this app already. Stop that first.');
    if (action.what !== 'cpu') throw new Error('A Flutter app can record a CPU profile');
    const seconds = Math.min(Math.max(Number(action.seconds) || RECORDING_DEFAULT_SECONDS, 1), RECORDING_MAX_SECONDS);
    this.starting = true;
    try {
      return await this.begin(sessionId, 'cpu', seconds, false, () => this.startProfile());
    } finally {
      this.starting = false;
    }
  }

  protected pageZero(): Promise<number> {
    return this.host.zero();
  }

  private async startProfile(): Promise<Run['save']> {
    const from = (await this.host.call<{ timestamp: number }>('getVMTimelineMicros')).timestamp;
    return async (run) => {
      const { isolateId } = this.host;
      const to = (await this.host.call<{ timestamp: number }>('getVMTimelineMicros')).timestamp;
      const samples = await this.host.call<VmCpuSamples>('getCpuSamples', { isolateId, timeOriginMicros: from, timeExtentMicros: to - from }, SAVE_TIMEOUT_MS);
      const profile = dartCpuProfile(samples, { from, to });
      if (!profile) throw new Error('The app gave no samples: it was idle, or its profiler is off. Start it with flutter run.');
      await run.writer.write(JSON.stringify(profile));
      const read = fromCpuProfile(profile, run.zero ?? from);
      nameDartPackages(read, this.host.packages);
      const { summary } = await recordedFunctions(read, (positions) => this.host.locate(run.session!, positions));
      // The VM keeps its samples in a ring: a long recording of a busy app has lost its beginning.
      const lost = profile.samples.length > 0 && samples.samples !== undefined && earliest(samples) - from > 2_000_000 && samples.samples.length > 10_000;
      return {
        view: { profile: read },
        done: {
          start: read.start,
          duration: Math.round(read.end - read.start),
          cpu: summary,
          ...(lost && { notes: ['The Dart VM keeps only its latest samples: the beginning of this recording is missing. A shorter one has it all.'] }),
        },
      };
    };
  }
}

const earliest = (samples: VmCpuSamples) => (samples.samples ?? []).reduce((least, one) => Math.min(least, one.timestamp ?? least), Number.POSITIVE_INFINITY);

/**
 * The VM's samples as a V8 CPU profile, which everything here reads and other tools open. Only the thread with the
 * most samples is kept, the isolate's own.
 */
export function dartCpuProfile(given: VmCpuSamples, span: { from: number; to: number }): CpuProfile | undefined {
  const functions = given.functions ?? [];
  const byThread = new Map<number, number>();
  for (const { tid = 0 } of given.samples ?? []) byThread.set(tid, (byThread.get(tid) ?? 0) + 1);
  const thread = [...byThread].sort((a, b) => b[1] - a[1])[0]?.[0];
  const samples = (given.samples ?? [])
    .filter((one) => (one.tid ?? 0) === thread && typeof one.timestamp === 'number' && Array.isArray(one.stack))
    .sort((a, b) => a.timestamp! - b.timestamp!);
  if (samples.length === 0) return undefined;

  const nodes: CpuProfileNode[] = [
    { id: 1, callFrame: { functionName: '(root)' } },
    { id: 2, parent: 1, callFrame: { functionName: '(idle)' } },
  ];
  const children = new Map<string, number>();
  const nodeOf = (stack: number[]): number => {
    let parent = 1;
    for (let i = stack.length - 1; i >= 0; i--) {
      const key = `${parent} ${stack[i]}`;
      let id = children.get(key);
      if (id === undefined) {
        id = nodes.length + 1;
        nodes.push({ id, parent, callFrame: frameOf(functions[stack[i]!]) });
        children.set(key, id);
      }
      parent = id;
    }
    return parent === 1 ? 2 : parent;
  };
  const profile: CpuProfile = { nodes, startTime: span.from, endTime: span.to, samples: [], timeDeltas: [] };
  const period = given.samplePeriod || 1_000;
  let last = span.from;
  const push = (node: number, at: number) => {
    profile.samples.push(node);
    profile.timeDeltas.push(Math.max(0, Math.round(at - last)));
    last = Math.max(last, at);
  };
  let previous: { at: number; stack: number[] } | undefined;
  for (const { timestamp, stack } of samples) {
    const at = timestamp!;
    // The VM takes no sample of a thread at rest, and misses some of one at work: a gap is rest unless it is short and
    // the thread was in about the same place on both sides of it.
    const gap = previous === undefined ? Number.POSITIVE_INFINITY : (at - previous.at) / period;
    if (gap > 4 && !(gap <= MISSED_PERIODS && sameWork(previous!.stack, stack!))) push(2, previous === undefined ? span.from : previous.at + period);
    push(nodeOf(stack!), at);
    previous = { at, stack: stack! };
  }
  push(2, previous!.at + period);
  return profile;
}

/** Seen on an emulator: up to this many samples in a row missed within one function. */
const MISSED_PERIODS = 30;
/** Of the shorter stack, from its start: frames after one another share Flutter's own way into them, and no more. */
const SAME_SHARE = 0.6;

function sameWork(a: number[], b: number[]): boolean {
  const shorter = Math.min(a.length, b.length);
  let same = 0;
  while (same < shorter && a[a.length - 1 - same] === b[b.length - 1 - same]) same++;
  return same >= Math.max(3, shorter * SAME_SHARE);
}

function frameOf(one: VmFunction | undefined): CpuProfileNode['callFrame'] {
  // Native code without symbols is named by where its library lies on the device: `[Native] /data/app/…/libflutter.so+0x20b`.
  const name = (one?.function?.name ?? '').replace(/^\[Native\] .*[/\\]([^/\\]+)\+0x[0-9a-f]+$/i, '$1');
  // `package:shop/cart.dart`; `resolvedUrl` is that file on the computer that built the app.
  const url = one?.function?.location?.script?.uri || one?.resolvedUrl;
  if (one?.kind !== 'Dart' || !url) return { functionName: name || '(native)' };
  // `_HomeState.build`, as a stack trace of Dart has it.
  const owner = one.function?.owner;
  const { line, column } = one.function?.location ?? {};
  return {
    functionName: /Class$/.test(owner?.type ?? '') && owner?.name ? `${owner.name}.${name}` : name,
    url,
    ...(typeof line === 'number' && line > 0 && { lineNumber: line - 1, columnNumber: Math.max((column ?? 1) - 1, 0) }),
  };
}

/** Whose each function is, from its library: `package:flutter/…`, `dart:core`, the app's own package or folder. */
function nameDartPackages(profile: PerfProfilePayload, packages: DartPackages | undefined): void {
  const app = new Set(packages?.app ?? []);
  for (const frame of profile.frames) {
    const url = frame.resource === undefined ? undefined : profile.resources[frame.resource];
    if (!url) continue;
    const sdk = /^(?:dart:([^/]+)|org-dartlang-sdk:)/.exec(url);
    const name = sdk ? `dart:${(sdk[1] ?? 'sdk').replace(/^_|-patch$/g, '')}` : /^package:([^/]+)\//.exec(url)?.[1];
    if (name && !app.has(name)) frame.package = name;
  }
}
