import { streamFormat, type BodyPreview, type NetworkCut } from '@capybara-devtools/protocol';
import type { PluginContext } from '../../client.js';
import { errorMessage, now, randomId } from '../../utils.js';
import { reachesNetwork } from '../../bridge.js';
import { absoluteUrl, findHeader, headersToRecord, isTextual, previewRequestBody, textPreview } from './body.js';
import { cutOf, forwardResponse, watchBody } from './stream.js';
import type { Explanation } from './failure.js';
import type { MockAnswers } from './mock.js';
import type { Settings } from './settings.js';

export type FetchFunction = ((...args: unknown[]) => unknown) & { polyfill?: unknown };

/** Said of a request whose rule came to nothing as the SDK could not load what applies it. */
export const NOT_LOADED = 'The part of the Capybara SDK that answers requests did not load.';

/** A body still arriving after this long, e.g. a long poll or a slow answer, is sent in parts as it comes. */
const STREAM_AFTER_MS = 500;

/**
 * whatwg-fetch marks itself `polyfill`. Bare React Native ships it as fetch, so every fetch is also an
 * XHR there, and patching both would record each request twice. Expo swaps in a native fetch.
 */
export function isXhrFetch(): boolean {
  return (globalThis as { fetch?: FetchFunction }).fetch?.polyfill === true;
}

export function patchFetch(ctx: PluginContext, settings: Settings): () => void {
  const g = globalThis as { fetch?: typeof fetch };
  const original = g.fetch;
  if (typeof original !== 'function') return () => {};
  let active = true;

  const patched = function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!active) return original.call(globalThis, input, init);
    let request: ReturnType<typeof describeFetch>;
    try {
      request = describeFetch(input, init, settings.maxBody);
    } catch {
      return original.call(globalThis, input, init);
    }
    if (settings.isIgnored(request.url)) return original.call(globalThis, input, init);
    if (settings.yielded() && reachesNetwork(request.url, request.method, request.hasBody, request.signal?.aborted === true)) {
      return original.call(globalThis, input, init);
    }

    const rule = settings.mocks?.take(request);
    const id = randomId();
    const resent = settings.resend?.claim(id);
    // Taken here, where the app's call is one frame up: this patch.
    const site = resent ? undefined : settings.sites?.take('request', 1).site;
    settings.resend?.keep(id, request.headers);
    const start = now();
    ctx.emit('network.request', {
      id,
      initiator: 'fetch',
      method: request.method,
      url: request.url,
      headers: settings.redact(request.headers),
      body: request.body,
      ...(request.keepalive && { keepalive: true as const }),
      ...(site !== undefined && { site }),
      ...(request.credentials && { credentials: 'include' as const }),
      ...(resent && { resent }),
    });
    // Often the page's last request: sent now, it is recorded before the page goes.
    if (request.keepalive) ctx.flush?.();
    // A made-up answer: the browser times none, and has no reason of its own to find for a failure.
    let madeUp = rule !== undefined && rule.action !== 'modify' && rule.action !== 'delay';
    if (!madeUp) settings.timing?.track(id, request.url, start);

    let promise: Promise<Response>;
    try {
      if (rule) {
        settings.mocks!.mark(ctx, id, rule);
        const call = {
          ...request,
          send: () => original.call(globalThis, input, init),
          check: () => void (typeof Request === 'function' && new Request(input, init)),
        };
        const mocks = settings.mocks!;
        const skip = (why: string) => {
          madeUp = false;
          mocks.mark(ctx, id, rule, why);
        };
        promise = Promise.resolve(mocks.answers()).then(
          (answers: MockAnswers) => answers.fetch(rule, call, mocks, skip),
          () => {
            skip(NOT_LOADED);
            return call.send();
          },
        );
      } else promise = original.call(globalThis, input, init);
    } catch (error) {
      ctx.emit('network.error', { id, message: errorMessage(error), duration: now() - start });
      throw error;
    }

    // A promise of the SDK's own, which throws the app's error again: one the app does not catch still reaches
    // `unhandledrejection`. The app gets the response once the SDK has copied or wrapped its body.
    return promise.then(
      (response) => {
        try {
          return watchResponse(ctx, settings, response, { id, start, signal: request.signal });
        } catch {
          return response;
        }
      },
      (error: unknown) => {
        try {
          const duration = now() - start;
          const aborted = (error as { name?: string } | null)?.name === 'AbortError';
          const fail = (explanation: Explanation) =>
            ctx.emit('network.error', { id, duration, aborted, ...explanation, message: explanation.message ?? errorMessage(error) });
          if (aborted || madeUp) fail({});
          else settings.failures.explain(request.url, request.credentials, fail);
        } catch {
          // never surface SDK failures to the app
        }
        throw error;
      },
    );
  };

  g.fetch = patched as typeof fetch;
  return () => {
    // A wrapper installed after ours stays; ours, still under it, then only passes calls on.
    active = false;
    if (g.fetch === patched) g.fetch = original;
  };
}

interface Started {
  id: string;
  start: number;
  signal: AbortSignal | undefined;
}

/** Records the response, and gives the app the one to read: the real one, or for a stream the SDK's over it. */
function watchResponse(ctx: PluginContext, settings: Settings, response: Response, request: Started): Response {
  const duration = now() - request.start;
  const headers = settings.redact(headersToRecord(response.headers));
  const contentType = response.headers.get('content-type') ?? undefined;
  const respond = (body: BodyPreview | undefined, extra?: { streaming?: true; cut?: NetworkCut }) =>
    ctx.emit('network.response', {
      id: request.id,
      status: response.status,
      statusText: response.statusText || undefined,
      headers,
      body,
      duration,
      ...extra,
    });
  const format = streamFormat(contentType);
  if (format !== 'text' && response.body && settings.streams && typeof TextDecoder !== 'undefined') {
    const watch = watchBody({
      emit: ctx.emit,
      id: request.id,
      start: request.start,
      // An event stream's events are its parts; the beginning of an NDJSON body also ends its request, as other text.
      keep: format === 'ndjson' ? settings.maxBody : 0,
      live: true,
      finish: ({ text, bytes, truncated, cut }) =>
        respond(
          format === 'sse' ? { kind: 'stream', contentType, size: bytes, summary: 'Event stream' } : { kind: 'text', text, size: bytes, truncated, contentType },
          cut && { cut },
        ),
    });
    const forwarded = forwardResponse(response, watch, request.signal);
    if (forwarded !== response) {
      respond(undefined, { streaming: true });
      return forwarded;
    }
  }
  readFetchBody(response, contentType, settings.maxBody, request, ctx.emit, respond);
  return response;
}
function describeFetch(input: RequestInfo | URL, init: RequestInit | undefined, maxBody: number) {
  const RequestCtor = (globalThis as { Request?: typeof Request }).Request;
  const request = RequestCtor && input instanceof RequestCtor ? input : undefined;
  const url = request ? request.url : String((input as { href?: string }).href ?? input);
  const method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = { ...(request ? headersToRecord(request.headers) : {}), ...headersToRecord(init?.headers) };
  let body: BodyPreview | undefined;
  if (init?.body !== undefined && init.body !== null) {
    body = previewRequestBody(init.body, maxBody, findHeader(headers, 'content-type'));
  } else if (request?.body) {
    body = { kind: 'stream', summary: 'Request body (not captured)' };
  }
  const credentials = (init?.credentials ?? request?.credentials) === 'include';
  const keepalive = (init?.keepalive ?? request?.keepalive) === true;
  const signal = (init?.signal ?? request?.signal) || undefined;
  const hasBody = (init?.body !== undefined && init.body !== null) || Boolean(request?.body);
  return { url: absoluteUrl(url), method, headers, body, credentials, keepalive, signal, hasBody };
}

/**
 * Reads a copy of the body, for the last `network.response`. A body still arriving after STREAM_AFTER_MS, as a long
 * poll or a slow answer, is sent in parts from then on; one stopped before its end keeps what came, marked cut.
 */
function readFetchBody(
  response: Response,
  contentType: string | undefined,
  maxBody: number,
  request: Started,
  emit: PluginContext['emit'],
  respond: (body: BodyPreview | undefined, extra?: { streaming?: true; cut?: NetworkCut }) => void,
): void {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  const size = Number.isFinite(declared) ? declared : undefined;
  if (!response.body) return respond(undefined);
  if (streamFormat(contentType) === 'sse') return respond({ kind: 'stream', contentType, summary: 'Event stream' });
  if (!isTextual(contentType)) return respond({ kind: 'binary', contentType, size, summary: contentType ?? 'Binary' });
  if (typeof TextDecoder === 'undefined') {
    response
      .clone()
      .text()
      .then(
        (text) => respond(textPreview(text, maxBody, contentType)),
        () => respond(undefined),
      );
    return;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.clone().body!.getReader();
  } catch {
    return respond(undefined);
  }
  let full = false;
  const watch = watchBody({
    emit,
    id: request.id,
    start: request.start,
    keep: maxBody,
    live: false,
    finish: ({ text, bytes, truncated, cut }) =>
      respond({ kind: 'text', text, size: truncated && full ? size : bytes, truncated, contentType }, cut && { cut }),
  });
  const timer = setTimeout(() => {
    respond(undefined, { streaming: true });
    watch.goLive();
  }, STREAM_AFTER_MS);
  const read = async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        watch.read(value);
        if (watch.kept() >= maxBody) {
          // Enough for the record: our copy stops here, the app's goes on.
          full = true;
          reader.cancel().catch(() => {});
          break;
        }
      }
      watch.end();
    } catch (error) {
      watch.end(cutOf(error, request.signal));
    } finally {
      clearTimeout(timer);
    }
  };
  void read();
}
