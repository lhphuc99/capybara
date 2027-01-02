import { MAX_STREAM_CHUNK, STREAM_BATCH_MS, type NetworkCut } from '@capybara-devtools/protocol';
import type { PluginContext } from '../../client.js';
import { defineOwn, errorMessage, now, utf8Length } from '../../utils.js';

/**
 * Sends the text of a body as it comes, in `network.chunk` events: the first part at once, then at most one every
 * STREAM_BATCH_MS. A part carries up to MAX_STREAM_CHUNK characters; what comes past that before the next one is
 * counted in `skipped`, and not even decoded.
 */
export interface Chunker {
  /** Whether text would still fit in the part being gathered; when not, the caller need not decode. */
  room(): boolean;
  push(text: string, bytes: number): void;
  skip(bytes: number): void;
  flush(): void;
}

/** Calls `send` at most once every STREAM_BATCH_MS, the first time at once; `flush` calls it now. */
export function pacer(send: () => void): { kick(): void; flush(): void } {
  let sent = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    sent = now();
    send();
  };
  return {
    kick() {
      const wait = sent + STREAM_BATCH_MS - now();
      if (wait <= 0) flush();
      else timer ??= setTimeout(flush, wait);
    },
    flush,
  };
}

export function chunker(emit: PluginContext['emit'], id: string): Chunker {
  let text = '';
  let size = 0;
  let skipped = 0;
  let first: number | undefined;
  const pace = pacer(() => {
    if (text === '' && skipped === 0) return;
    emit('network.chunk', { id, text, size, ...(skipped > 0 && { skipped }) }, first);
    text = '';
    size = 0;
    skipped = 0;
    first = undefined;
  });
  return {
    room: () => text.length < MAX_STREAM_CHUNK,
    push(part, bytes) {
      first ??= Date.now();
      const fits = MAX_STREAM_CHUNK - text.length;
      if (part.length <= fits) {
        text += part;
        size += bytes;
      } else {
        const kept = part.slice(0, Math.max(0, fits));
        const keptBytes = utf8Length(kept);
        text += kept;
        size += keptBytes;
        skipped += Math.max(0, bytes - keptBytes);
      }
      pace.kick();
    },
    skip(bytes) {
      first ??= Date.now();
      skipped += bytes;
      pace.kick();
    },
    flush: pace.flush,
  };
}

export type BodyCut = Omit<NetworkCut, 'after'>;

export interface BodyWatch {
  /** Bytes of the body as they are read. */
  read(bytes: Uint8Array): void;
  /** Characters of text kept so far. */
  kept(): number;
  /** Starts sending parts, with what was read so far. Parts are sent from the start unless `live: false`. */
  goLive(): void;
  /** The body ended, or stopped before its end. Only the first call counts. */
  end(cut?: BodyCut): void;
}

export interface BodyWatchOptions {
  emit: PluginContext['emit'];
  id: string;
  /** When the request started, for `cut.after`. */
  start: number;
  /** Characters of text kept for the last `network.response`; 0 keeps none. */
  keep: number;
  /** Sends parts from the first byte; otherwise only after `goLive()`. */
  live: boolean;
  finish(result: { text: string; bytes: number; truncated: boolean; cut?: NetworkCut }): void;
}

/** Decodes a body as it is read, sends its parts, keeps its beginning, and reports how it ended. */
export function watchBody(options: BodyWatchOptions): BodyWatch {
  const parts = chunker(options.emit, options.id);
  const decoder = new TextDecoder();
  let live = options.live;
  let text = '';
  let bytes = 0;
  let truncated = false;
  // Bytes left undecoded leave the decoder in the middle of a character; it starts over after them.
  let gap = false;
  let ended = false;
  const decode = (value: Uint8Array) => {
    if (gap) {
      decoder.decode();
      gap = false;
    }
    return decoder.decode(value, { stream: true });
  };
  const keepText = (part: string) => {
    if (text.length + part.length <= options.keep) {
      text += part;
    } else {
      text += part.slice(0, Math.max(0, options.keep - text.length));
      truncated = true;
    }
  };
  return {
    read(value) {
      if (ended || value.byteLength === 0) return;
      bytes += value.byteLength;
      const wanted = (live && parts.room()) || (!truncated && options.keep > 0) || !live;
      if (!wanted) {
        gap = true;
        parts.skip(value.byteLength);
        return;
      }
      const part = decode(value);
      if (options.keep > 0 && !truncated) keepText(part);
      if (live) parts.push(part, value.byteLength);
    },
    kept: () => text.length,
    goLive() {
      if (live || ended) return;
      live = true;
      if (text !== '') parts.push(text, utf8Length(text));
    },
    end(cut) {
      if (ended) return;
      ended = true;
      try {
        const rest = gap ? '' : decoder.decode();
        if (rest !== '') {
          if (options.keep > 0 && !truncated) keepText(rest);
          if (live) parts.push(rest, 0);
        }
        parts.flush();
      } catch {
        // the decoder only fails on what it was given
      }
      options.finish({ text, bytes, truncated, ...(cut && { cut: { ...cut, after: now() - options.start } }) });
    },
  };
}

/** Why a body stopped: the request's signal, or an error of the connection. */
export function cutOf(error: unknown, signal: AbortSignal | undefined): BodyCut {
  if (signal?.aborted || (error as { name?: string } | null)?.name === 'AbortError') return { reason: 'aborted', message: errorMessage(error) };
  return { reason: 'failed', message: errorMessage(error) };
}

const BODY_METHODS = ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'] as const;
let byteStreams: boolean | undefined;

/**
 * The response the app gets for a body that streams: a Response of the SDK's over a stream that reads the real body
 * only when the app reads, so backpressure, cancel and abort reach the server as they would without the SDK, and the
 * SDK sees each part as the app does. Everything is built before the real body is locked; any failure before that
 * gives the real response back, unwatched.
 */
export function forwardResponse(response: Response, watch: BodyWatch, signal: AbortSignal | undefined): Response {
  const body = response.body;
  if (!body || body.locked) return response;
  const NativeResponse = globalThis.Response;
  const NativeReadableStream = globalThis.ReadableStream;
  if (typeof NativeResponse !== 'function' || typeof NativeReadableStream !== 'function') return response;
  byteStreams ??= supportsByteStreams(NativeReadableStream);
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  let controller: ReadableStreamController<Uint8Array> | undefined;
  const failure: Failure = { failed: false, error: undefined };
  const fail = (error: unknown) => {
    failure.failed = true;
    failure.error = error;
    watch.end(cutOf(error, signal));
  };
  const source: UnderlyingDefaultSource<Uint8Array> = {
    start(c) {
      controller = c;
    },
    async pull(c) {
      for (;;) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch (error) {
          fail(error);
          try {
            c.error(error);
          } catch {
            // already errored by the closed watch
          }
          return;
        }
        if (result.done) {
          watch.end();
          try {
            c.close();
            // A BYOB read still waiting is answered with done only after respond(0).
            (c as ReadableByteStreamController).byobRequest?.respond(0);
          } catch {
            // closed already
          }
          return;
        }
        const value = result.value;
        if (!value || value.byteLength === 0) continue;
        try {
          watch.read(value);
        } catch {
          // watching never stops the app's stream
        }
        try {
          c.enqueue(value);
        } catch {
          // A buffer that cannot be transferred: a copy can.
          c.enqueue(value.slice());
        }
        return;
      }
    },
    cancel(reason) {
      watch.end({ reason: 'cancelled', ...(reason !== undefined && { message: errorMessage(reason) }) });
      return reader.cancel(reason);
    },
  };
  let wrapped: Response;
  try {
    // A byte stream keeps BYOB reads working; without one, nothing is read ahead of the app.
    const stream = byteStreams
      ? new NativeReadableStream({ ...source, type: 'bytes' } as unknown as UnderlyingByteSource)
      : new NativeReadableStream(source, { highWaterMark: 0 });
    wrapped = new NativeResponse(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    restoreIdentity(wrapped, response, failure, signal);
    reader = body.getReader();
  } catch {
    return response;
  }
  // An abort or a lost connection reaches the app at once, as on the real body, not only at its next read.
  reader.closed.catch((error: unknown) => {
    fail(error);
    try {
      controller?.error(error);
    } catch {
      // errored already
    }
  });
  return wrapped;
}

function supportsByteStreams(NativeReadableStream: typeof ReadableStream): boolean {
  try {
    new NativeReadableStream({ type: 'bytes' } as UnderlyingByteSource);
    return true;
  } catch {
    return false;
  }
}

/** How the real body ended, when it did not end well. */
interface Failure {
  failed: boolean;
  error: unknown;
}

/**
 * What a constructed Response cannot have on its own: the real one's url, type, redirected and headers, which its
 * clones keep too. After an abort its body methods throw what the real body threw, as the real methods do: the abort
 * reason in Chrome, an AbortError ("Fetch is aborted") in Safari, whatever the reason. On a body made from a stream,
 * Chrome would reject them with "Failed to fetch" instead.
 */
export function restoreIdentity(target: Response, source: Pick<Response, 'url' | 'type' | 'redirected' | 'headers'>, failure: Failure, signal: AbortSignal | undefined): void {
  const own = (name: string, value: unknown) => defineOwn(target, name, value);
  own('url', source.url);
  own('type', source.type);
  own('redirected', source.redirected);
  // The real response's headers are immutable; a constructed one's are not.
  own('headers', source.headers);
  const nativeClone = Response.prototype.clone;
  own('clone', function clone(this: Response) {
    const copy = nativeClone.call(this);
    restoreIdentity(copy, source, failure, signal);
    return copy;
  });
  for (const name of BODY_METHODS) {
    const native = (Response.prototype as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>)[name];
    if (typeof native !== 'function') continue;
    own(name, function (this: Response, ...args: unknown[]) {
      return native.apply(this, args).catch((error: unknown) => {
        throw failure.failed && signal?.aborted ? (failure.error ?? signal.reason ?? error) : error;
      });
    });
  }
}

