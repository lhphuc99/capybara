import { PERF_MAX_MONITOR_MS, type EventKind, type EventPayloads, type PerfControlName, type PerfEnvPayload } from '@capybara-devtools/protocol';
import { debug } from './debug.js';

/** A `Flutter.Frame` event: when it began to build, on the engine's clock, and how long each part took, in microseconds. */
export interface FlutterFrame {
  number: number;
  startTime: number;
  elapsed: number;
  build: number;
  raster: number;
}

const DEFAULT_RATE = 60;
const FLUSH_MS = 1_000;
/** Late frames sent a second, the latest; the rest are counted. */
const PER_BATCH = 10;
/** Frames further apart than this had nothing to draw between them. */
const IDLE_US = 250_000;
/** Frame numbers remembered, as DDS hands over its history again when a stream is listened to. */
const REMEMBERED = 2_000;

interface FrameSink {
  /** Page times in ms. */
  late(frame: { type: 'flutter'; start: number; duration: number; build: number; raster: number; budget: number; number: number; skipped?: number }): void;
  second(values: Record<string, number>): void;
}

/** Adds frames up: a line of numbers for each second the app draws in, and each frame that was late on its own. */
export function createFrameReader(sink: FrameSink, options: { rate: () => number; toPage: (micros: number) => number }) {
  const seen = new Set<number>();
  let frames: FlutterFrame[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const batch = frames.splice(0).sort((a, b) => a.startTime - b.startTime);
    if (batch.length === 0) return;
    const budget = 1_000_000 / options.rate();
    const late = batch.filter((frame) => frame.build > budget || frame.raster > budget);
    const ms = (micros: number) => Math.round(micros / 100) / 10;
    const ninth = (of: (frame: FlutterFrame) => number) => ms(batch.map(of).sort((a, b) => a - b)[Math.min(batch.length - 1, Math.floor(batch.length * 0.9))]!);
    // The rate while it drew: a pause with nothing to draw is no slowness, a frame that took long is.
    let busy = 0;
    let gaps = 0;
    for (let i = 1; i < batch.length; i++) {
      const gap = batch[i]!.startTime - batch[i - 1]!.startTime;
      if (gap > Math.max(IDLE_US, batch[i - 1]!.elapsed + 2 * budget)) continue;
      busy += gap;
      gaps++;
    }
    sink.second({
      frames: batch.length,
      jank: late.length,
      build: ninth((frame) => frame.build),
      raster: ninth((frame) => frame.raster),
      ...(gaps >= 3 && busy > 0 && { fps: Math.min(Math.round((gaps * 1_000_000) / busy), Math.round(options.rate())) }),
    });
    const sent = [...late].sort((a, b) => Math.max(b.build, b.raster) - Math.max(a.build, a.raster)).slice(0, PER_BATCH);
    let skipped = late.length - sent.length;
    for (const frame of sent.sort((a, b) => a.startTime - b.startTime)) {
      sink.late({
        type: 'flutter',
        start: Math.round(options.toPage(frame.startTime) * 10) / 10,
        duration: ms(frame.elapsed),
        build: ms(frame.build),
        raster: ms(frame.raster),
        budget: ms(budget),
        number: frame.number,
        ...(skipped > 0 && { skipped }),
      });
      skipped = 0;
    }
  };

  return {
    add(frame: FlutterFrame): void {
      if (seen.has(frame.number)) return;
      seen.add(frame.number);
      if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!);
      frames.push(frame);
      if (timer) return;
      timer = setTimeout(flush, FLUSH_MS);
      timer.unref?.();
    },
    flush,
    stop() {
      clearTimeout(timer);
      frames = [];
    },
  };
}

/** Reads `Flutter.Frame`'s data; undefined for anything shaped otherwise. */
export function parseFrame(data: unknown): FlutterFrame | undefined {
  const given = data as Partial<Record<keyof FlutterFrame, unknown>> | undefined;
  if (!given) return undefined;
  const { number, startTime, elapsed, build, raster } = given;
  const counts = [number, startTime, elapsed, build, raster].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return counts ? ({ number, startTime, elapsed, build, raster } as FlutterFrame) : undefined;
}

export interface FlutterPerformanceHost {
  call<T>(method: string, params?: object): Promise<T>;
  isolateId: string;
  /** Epoch ms of page time 0: when the app's isolate began. */
  startedAt: number;
  emit<K extends EventKind>(kind: K, payload: EventPayloads[K], ts?: number, mono?: number): void;
  /** Frames are read here; otherwise the app's package sends them. */
  frames: boolean;
  /** Left out where nothing can record it. */
  records: boolean;
}

/** Flutter registers its extensions one by one as it starts: after this long the ones a debug build has are there. */
const SETTLE_MS = 1_000;
const SAMPLE_MS = 1_000;
const ANSWER_MS = 1_000;
/** A frame dated this far from when it was posted means the engine's clock stood still, as while the computer slept. */
const DRIFT_MS = 2_000;

/**
 * Measures a Flutter app through its Dart VM service, which only answers: its frames as Flutter posts them, its
 * memory while someone watches, and what kind of build it is.
 */
export function watchFlutterPerformance(host: FlutterPerformanceHost) {
  let stopped = false;
  let rate = DEFAULT_RATE;
  /** Epoch ms of 0 on the engine's clock, by this computer's. */
  let engineEpoch: number | undefined;
  /** How far the device's time of day is ahead of this computer's, ms: an emulator's falls behind while the computer sleeps. */
  let ahead = 0;
  let syncing: Promise<void> | undefined;
  let until = 0;
  let sampling: ReturnType<typeof setInterval> | undefined;
  let reading = false;

  const sync = () =>
    (syncing ??= host
      .call<{ timestamp?: unknown }>('getVMTimelineMicros')
      .then(({ timestamp }) => {
        if (typeof timestamp === 'number') engineEpoch = Date.now() - timestamp / 1_000;
      })
      .catch((error: unknown) => debug('Could not read the clock of a Flutter app', error))
      .finally(() => (syncing = undefined)));
  /** The one answer of a VM service that tells the time of day; asked for no requests, it lists none. */
  const readAhead = async () => {
    const asked = Date.now();
    try {
      const { timestamp } = await host.call<{ timestamp?: unknown }>('ext.dart.io.getHttpProfile', { isolateId: host.isolateId, updatedSince: String(Number.MAX_SAFE_INTEGER) });
      if (typeof timestamp !== 'number') return;
      const [least, most] = [timestamp / 1_000 - Date.now(), timestamp / 1_000 - asked];
      ahead = least > 0 || most < 0 ? (least + most) / 2 : 0;
    } catch (error) {
      debug('Could not read the time of day of a Flutter app', error);
    }
  };
  const toPage = (micros: number) => (engineEpoch ?? 0) + ahead + micros / 1_000 - host.startedAt;
  const deviceNow = () => Date.now() + Math.round(ahead);
  const send = <K extends EventKind>(kind: K, payload: EventPayloads[K]) => {
    const ts = deviceNow();
    host.emit(kind, payload, ts, Math.round((ts - host.startedAt) * 10) / 10);
  };

  const reader = createFrameReader(
    {
      late: (frame) => send('perf.frame', frame),
      second: (values) => send('perf.samples', { source: 'flutter', samples: [{ t: deviceNow(), values }] }),
    },
    { rate: () => rate, toPage },
  );

  const describe = async () => {
    await new Promise((done) => setTimeout(done, SETTLE_MS).unref());
    if (stopped) return;
    const [isolate, display, flags] = await Promise.all([
      host.call<{ extensionRPCs?: string[] }>('getIsolate', { isolateId: host.isolateId }).catch(() => undefined),
      refreshRate(host).catch(() => undefined),
      host.records ? host.call<{ flags?: Array<{ name?: string; valueAsString?: string }> }>('getFlagList').catch(() => undefined) : undefined,
    ]);
    if (stopped) return;
    if (display) rate = display;
    // `flutter run` and IDEs start an app with the profiler on; one opened from its icon has it off.
    const profiler = flags?.flags?.find((flag) => flag.name === 'profiler')?.valueAsString === 'true';
    const controls: PerfControlName[] = ['monitor', ...(profiler ? (['profile'] as const) : [])];
    const env: PerfEnvPayload = {
      source: 'flutter',
      // Only debug builds have the painting aids.
      build: isolate?.extensionRPCs?.includes('ext.flutter.debugPaint') ? 'development' : 'production',
      timeOrigin: host.startedAt,
      ...(display && { refreshRate: display }),
      controls,
    };
    send('perf.env', env);
  };
  void readAhead();
  void sync().then(describe);

  const endSampling = () => {
    clearInterval(sampling);
    sampling = undefined;
  };
  const sample = async () => {
    if (stopped || Date.now() > until) return endSampling();
    if (reading) return;
    reading = true;
    try {
      const { heapUsage, heapCapacity, externalUsage } = await host.call<Record<'heapUsage' | 'heapCapacity' | 'externalUsage', unknown>>('getMemoryUsage', { isolateId: host.isolateId });
      if (typeof heapUsage !== 'number' || stopped) return;
      const values = { jsHeap: heapUsage, ...(typeof heapCapacity === 'number' && { jsHeapTotal: heapCapacity }), ...(typeof externalUsage === 'number' && { external: externalUsage }) };
      send('perf.samples', { source: 'flutter', samples: [{ t: deviceNow(), values }] });
    } catch {
      // the app is gone
    } finally {
      reading = false;
    }
  };

  return {
    /** Takes a `Flutter.Frame`: `posted` is when by the device, `heard` by this computer, both epoch ms. */
    async frame(data: unknown, { posted, heard, replayed = false }: { posted: number; heard: number; replayed?: boolean }): Promise<void> {
      const frame = parseFrame(data);
      if (!frame || stopped) return;
      if (engineEpoch === undefined) await sync();
      const off = () => Math.abs(posted - ahead - (engineEpoch ?? 0) - (frame.startTime + frame.elapsed) / 1_000) > DRIFT_MS;
      // Flutter posts frames in batches about 100 ms after they were drawn.
      if (!replayed && off()) {
        await sync();
        if (off()) ahead = posted - heard;
      }
      if (host.frames) reader.add(frame);
    },
    /** Page time 0 in microseconds of the engine's clock, which CPU samples go by. */
    async zero(): Promise<number> {
      // The app itself answers the second, and may be busy, or paused by a debugger.
      await Promise.all([sync(), Promise.race([readAhead(), new Promise((done) => setTimeout(done, ANSWER_MS).unref())])]);
      return (host.startedAt - ahead - (engineEpoch ?? host.startedAt)) * 1_000;
    },
    monitor(ttl: number): number {
      until = Math.max(until, Date.now() + Math.min(Math.max(Number(ttl) || 0, 0), PERF_MAX_MONITOR_MS));
      if (!sampling && !stopped) {
        sampling = setInterval(() => void sample(), SAMPLE_MS);
        sampling.unref();
        void sample();
      }
      return until;
    },
    stop() {
      stopped = true;
      reader.flush();
      reader.stop();
      endSampling();
    },
  };
}

export type FlutterPerformance = ReturnType<typeof watchFlutterPerformance>;

/** Of the display the app's first view is on. */
async function refreshRate({ call, isolateId }: FlutterPerformanceHost): Promise<number | undefined> {
  const { views } = await call<{ views?: Array<{ id?: string; isolate?: { id?: string } }> }>('_flutter.listViews');
  const view = views?.find((one) => one.isolate?.id === isolateId) ?? views?.[0];
  if (!view?.id) return undefined;
  const { fps } = await call<{ fps?: unknown }>('_flutter.getDisplayRefreshRate', { viewId: view.id });
  return typeof fps === 'number' && fps >= 20 && fps <= 1_000 ? Math.round(fps * 100) / 100 : undefined;
}
