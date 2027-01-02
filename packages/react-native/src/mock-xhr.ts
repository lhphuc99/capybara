import { answerFetch, type MockAnswers, type MockedXhr, type Mocks, type XhrCall } from '@capybara-devtools/core';
import { mockHeaders, type MockRule } from '@capybara-devtools/protocol';

/** A response with one of these has no body. */
const BODILESS = new Set([204, 205, 304]);

/**
 * How requests are answered here, or undefined where React Native's XHR has not the methods the answers go through:
 * they are its own, and a version may change them. fetch runs on XHR too, unless Expo swapped in its own.
 */
export function mockAnswers(): MockAnswers | undefined {
  const proto = (globalThis as unknown as { XMLHttpRequest?: { prototype: Record<string, unknown> } }).XMLHttpRequest?.prototype;
  const methods = ['__didReceiveResponse', '__didReceiveData', '__didCompleteResponse'];
  return proto && methods.every((name) => typeof proto[name] === 'function') ? { fetch: answerExpoFetch, xhr: answerNativeXhr } : undefined;
}

// Expo has both, React Native's types neither.
declare const ReadableStream: (new (source: { start(controller: { enqueue(chunk: Uint8Array): void; close(): void }): Promise<void> }) => unknown) | undefined;

/**
 * Only Expo's own fetch comes here: React Native's runs on XHR. Its errors are worded by its native side, and its
 * responses can be read as a stream, which React Native's Response, all there is to build one with, cannot.
 */
async function answerExpoFetch(...args: Parameters<MockAnswers['fetch']>): Promise<Response> {
  const [rule, call] = args;
  let response: Response;
  let real: Response | undefined;
  try {
    response = await answerFetch(rule, { ...call, send: async () => (real = await call.send()) }, args[2], args[3]);
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Network request failed') throw new Error('fetch failed: Could not connect to the server.');
    if ((error as { name?: string } | null)?.name === 'AbortError') throw new Error('fetch failed: Fetch request has been canceled');
    throw error;
  }
  if (response === real || (response as { body?: unknown }).body !== undefined) return response;
  const copy = response.clone();
  const bytes = async (from: Response) => new Uint8Array(await from.arrayBuffer());
  let stream: unknown;
  Object.defineProperties(response, {
    body: {
      get: () =>
        (stream ??=
          typeof ReadableStream === 'function'
            ? new ReadableStream({
                async start(controller) {
                  controller.enqueue(await bytes(copy));
                  controller.close();
                },
              })
            : null),
    },
    bytes: { value: () => bytes(response) },
  });
  return response;
}

interface NativeXhr {
  _requestId: number | null;
  _sent: boolean;
  timeout: number;
  responseType: string;
  __didReceiveResponse(id: number, status: number, headers: Record<string, string>, url: string): void;
  __didReceiveData(id: number, data: unknown): void;
  __didReceiveIncrementalData?(id: number, ...args: unknown[]): void;
  __didCompleteResponse(id: number, error: string | undefined, timedOut: boolean): void;
}

/** Negative, as the native side counts up from 1: no id of ours is ever one of its own. */
let nativeId = 0;

/** Answers through the methods React Native's networking module calls on the XHR, which then sends the events itself. */
export function answerNativeXhr(rule: MockRule, target: XMLHttpRequest, call: XhrCall, mocks: Mocks, keep: (one: MockedXhr | undefined) => void): void {
  const xhr = target as unknown as NativeXhr;
  /** The native side answers from here on. */
  const handOver = (holds: boolean) => {
    keep(holds && rule.action === 'modify' ? modifyNativeXhr(rule, target) : undefined);
    call.send();
  };
  if (rule.action === 'modify' && !rule.delayMs) return handOver(true);
  const id = --nativeId;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  let over = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    over = true;
    clearTimeout(timeout);
    controller?.abort();
  };
  const run = async () => {
    if (rule.delayMs) await mocks.wait(rule, controller?.signal);
    else await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (over) return;
    stop();
    const holds = !rule.delayMs || mocks.holds(rule);
    if (!holds || rule.action === 'delay' || rule.action === 'modify') {
      if (!holds && rule.action !== 'delay') call.skip('The rule was turned off while the request waited.');
      xhr._sent = false;
      xhr._requestId = null;
      handOver(holds);
    } else if (rule.action === 'respond') {
      const body = BODILESS.has(rule.status ?? 200) || call.method === 'HEAD' ? '' : (rule.body ?? '');
      const headers = mockHeaders(rule);
      xhr.__didReceiveResponse(id, rule.status ?? 200, headers, call.url);
      xhr.__didReceiveData(id, nativeBody(body, xhr.responseType, headers));
      xhr.__didCompleteResponse(id, undefined, false);
    } else xhr.__didCompleteResponse(id, 'Network request failed', false);
  };
  xhr._sent = true;
  xhr._requestId = id;
  if (xhr.timeout > 0) {
    timeout = setTimeout(() => {
      if (over) return;
      stop();
      xhr.__didCompleteResponse(id, 'Request timed out', true);
    }, xhr.timeout);
  }
  keep({
    abort() {
      stop();
      // The native side does not know the id.
      if (xhr._requestId === id) xhr._requestId = null;
      call.abort();
    },
    release() {
      stop();
      return false;
    },
  });
  run().catch(() => {});
}

function modifyNativeXhr(rule: MockRule, target: XMLHttpRequest): MockedXhr {
  const xhr = target as unknown as NativeXhr;
  const proto = Object.getPrototypeOf(xhr) as NativeXhr;
  const own = xhr as unknown as Record<string, unknown>;
  let changed = false;
  const replace = (id: number) => {
    if (changed || rule.body === undefined) return;
    changed = true;
    proto.__didReceiveData.call(xhr, id, nativeBody(rule.body, xhr.responseType, rule.headers ?? {}));
  };
  own.__didReceiveResponse = (id: number, status: number, headers: Record<string, string>, url: string) => {
    const merged = { ...headers };
    for (const [name, value] of Object.entries(rule.headers ?? {})) {
      for (const key of Object.keys(merged)) if (key.toLowerCase() === name.toLowerCase()) delete merged[key];
      merged[name] = value;
    }
    proto.__didReceiveResponse.call(xhr, id, rule.status ?? status, merged, url);
  };
  if (rule.body !== undefined) {
    own.__didReceiveData = replace;
    own.__didReceiveIncrementalData = replace;
    own.__didCompleteResponse = (id: number, error: string | undefined, timedOut: boolean) => {
      if (!error) replace(id);
      proto.__didCompleteResponse.call(xhr, id, error, timedOut);
    };
  }
  return {
    release() {
      for (const name of ['__didReceiveResponse', '__didReceiveData', '__didReceiveIncrementalData', '__didCompleteResponse']) delete own[name];
      return false;
    },
  };
}

/** A body as React Native's networking module hands it over: text, base64, or a blob it made. */
function nativeBody(body: string, type: string, headers: Record<string, string>): unknown {
  if (type === 'blob') {
    if (body === '') return '';
    const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';
    return (new Blob([body], { type: contentType, lastModified: Date.now() }) as Blob & { data?: unknown }).data;
  }
  if (type === 'arraybuffer') return base64(new TextEncoder().encode(body));
  return body;
}

// Hermes has it, React Native's types do not.
declare const TextEncoder: { new (): { encode(text: string): Uint8Array } };

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const word = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += BASE64[word >> 18]! + BASE64[(word >> 12) & 63]! + (i + 1 < bytes.length ? BASE64[(word >> 6) & 63]! : '=') + (i + 2 < bytes.length ? BASE64[word & 63]! : '=');
  }
  return out;
}
