import { MAX_STREAM_CHUNK, type EventPayloads, type SseEventsPayload } from '@capybara-devtools/protocol';
import { defineOwn } from '../utils.js';
import { pacer } from './network/stream.js';

type SseKind = 'sse.connect' | 'sse.open' | 'sse.events' | 'sse.error' | 'sse.close';
type Emit = <K extends SseKind>(kind: K, payload: EventPayloads[K]) => void;

/** Event streams dev servers open for themselves. */
const DEV_STREAMS = ['/__webpack_hmr', '/_next/webpack-hmr', '/_next/hmr'];

/**
 * Records the EventSource connections the app opens and the events its listeners get. The SDK listens next to the
 * app: for named events it adds a listener when the app adds one, so it sees what the app sees, and no more.
 * Its listeners keep an EventSource the app dropped without closing it from being collected.
 */
/**
 * `takeSite`, called from the constructor the app called, gives the call site of the EventSource.
 */
export function hookEventSource(emit: Emit, isIgnored: (url: string) => boolean, takeSite?: () => number | undefined): () => void {
  const scope = globalThis as Record<string, any>;
  const Native = scope.EventSource;
  if (typeof Native !== 'function' || !Native.prototype) return () => {};
  const clock = typeof scope.performance?.now === 'function' ? () => scope.performance.now() as number : () => Date.now();
  const prefix = `sse-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let count = 0;
  let active = true;

  const watched = (source: any) => {
    const url = String(source.url);
    return !DEV_STREAMS.some((path) => url.includes(path)) && !isIgnored(url);
  };
  const watch = (source: any, site: number | undefined) => {
    const url = String(source.url);
    const id = `${prefix}-${++count}`;
    let since = clock();
    const events = batcher(emit, id);
    emit('sse.connect', { id, url, ...(source.withCredentials === true && { withCredentials: true }), ...(site !== undefined && { site }) });
    const guard = (fn: (event: any) => void) => (event: any) => {
      if (!active) return;
      try {
        fn(event);
      } catch {
        // recording must never break the app's EventSource
      }
    };
    const add = source.addEventListener;
    const onEvent = guard((event: MessageEvent) =>
      events.push({ event: event.type, data: String(event.data), lastEventId: String(event.lastEventId ?? ''), at: Date.now() }),
    );
    add.call(source, 'open', guard(() => emit('sse.open', { id, duration: clock() - since })));
    add.call(source, 'message', onEvent);
    add.call(
      source,
      'error',
      guard(() => {
        events.flush();
        emit('sse.error', { id, readyState: source.readyState });
        since = clock();
      }),
    );
    const heard = new Set(['open', 'message', 'error']);
    const own = (name: string, value: unknown) => defineOwn(source, name, value);
    own('addEventListener', function addEventListener(this: unknown, type: unknown) {
      const result = add.apply(this, arguments);
      try {
        if (typeof type === 'string' && !heard.has(type)) {
          heard.add(type);
          add.call(source, type, onEvent);
        }
      } catch {
        // recording must never break the app's EventSource
      }
      return result;
    });
    const nativeClose = source.close;
    own('close', function close(this: unknown) {
      const result = nativeClose.apply(this, arguments);
      guard(() => {
        events.flush();
        emit('sse.close', { id });
      })(undefined);
      return result;
    });
  };

  // One parameter, as the native constructor declares: EventSource.length stays 1.
  const Patched = function EventSource(this: unknown, _url: unknown) {
    if (!new.target) return Native.apply(this, arguments);
    const source = Reflect.construct(Native, arguments, new.target);
    if (active) {
      try {
        if (watched(source)) watch(source, takeSite?.());
      } catch {
        // recording must never break the app's EventSource
      }
    }
    return source;
  } as unknown as { prototype: unknown };
  Patched.prototype = Native.prototype;
  // Keeps EventSource.OPEN and the other statics, and `instanceof` checks.
  Object.setPrototypeOf(Patched, Native);
  scope.EventSource = Patched;
  return () => {
    active = false;
    if (scope.EventSource === Patched) scope.EventSource = Native;
  };
}

/** Sends events in batches: the first at once, then at most one every STREAM_BATCH_MS, of MAX_STREAM_CHUNK characters. */
function batcher(emit: Emit, id: string) {
  let batch: SseEventsPayload['events'] = [];
  let chars = 0;
  let skipped = 0;
  const pace = pacer(() => {
    if (batch.length === 0 && skipped === 0) return;
    emit('sse.events', { id, events: batch, ...(skipped > 0 && { skipped }) });
    batch = [];
    chars = 0;
    skipped = 0;
  });
  return {
    push(event: SseEventsPayload['events'][number]) {
      const size = event.data.length + event.event.length;
      if (batch.length > 0 && chars + size > MAX_STREAM_CHUNK) skipped++;
      else {
        batch.push(size > MAX_STREAM_CHUNK ? { ...event, data: event.data.slice(0, MAX_STREAM_CHUNK) } : event);
        chars += size;
      }
      pace.kick();
    },
    flush: pace.flush,
  };
}
