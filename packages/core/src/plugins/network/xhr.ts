import type { BodyPreview } from '@capybara-devtools/protocol';
import { reachesNetwork } from '../../bridge.js';
import type { PluginContext } from '../../client.js';
import { now, randomId } from '../../utils.js';
import { absoluteUrl, findHeader, isTextual, parseRawHeaders, previewRequestBody, textPreview } from './body.js';
import { NOT_LOADED, type FetchFunction } from './fetch.js';
import { isPromise, namedError, type MockAnswers, type MockedXhr } from './mock.js';
import type { Settings } from './settings.js';

interface XhrInfo {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Taken when it was opened, which runs within the app's call; libraries send later, as axios does in browsers. */
  site?: number;
  sync?: true;
}

const XHR_OPENED = 1;
const XHR_HEADERS = 2;
const XHR_DONE = 4;

export function patchXhr(ctx: PluginContext, settings: Settings, fetchOverXhr: boolean): () => void {
  const XHR = (globalThis as { XMLHttpRequest?: { prototype: XMLHttpRequest } }).XMLHttpRequest;
  if (!XHR?.prototype) return () => {};
  const proto = XHR.prototype;
  const g = globalThis as { fetch?: FetchFunction };
  // whatwg-fetch opens and sends its XHR inside the fetch call, so XHRs sent meanwhile are the fetch.
  let fetching = 0;
  // The call site of that fetch, taken in the function the app called rather than under whatwg-fetch's frames.
  let fetchSite: number | undefined;
  const originalFetch = fetchOverXhr ? g.fetch : undefined;
  const taggedFetch: FetchFunction | undefined = originalFetch
    ? Object.assign(
        function fetch(this: unknown) {
          const outer = fetchSite;
          fetching++;
          try {
            fetchSite = undefined;
            const input = arguments[0] as { url?: unknown } | string | undefined;
            const url = typeof input === 'string' ? input : String(input?.url ?? input);
            // One frame of the SDK's above the app's: this function.
            if (settings.sites && !settings.isIgnored(url)) fetchSite = settings.sites.take('request', 1).site;
          } catch {
            // never surface SDK failures to the app
          }
          try {
            return originalFetch.apply(this, arguments as unknown as unknown[]);
          } finally {
            fetching--;
            fetchSite = outer;
          }
        },
        { polyfill: originalFetch.polyfill },
      )
    : undefined;
  if (taggedFetch) g.fetch = taggedFetch;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  const originalSetRequestHeader = proto.setRequestHeader;
  const originalAbort = proto.abort;
  const { mocks } = settings;
  const mocked = new WeakMap<XMLHttpRequest, MockedXhr>();
  const requests = new WeakMap<XMLHttpRequest, XhrInfo>();
  // React Native hands the native reason for a failure (e.g. "Unable to resolve host …") to this
  // internal method. It reaches responseText only for text responses, and whatwg-fetch asks for blobs.
  const nativeErrors = new WeakMap<XMLHttpRequest, string>();
  // Ends the request an XHR is on; apps may open the same XHR again for the next one.
  const inFlight = new WeakMap<XMLHttpRequest, (cutOff?: boolean) => void>();
  let active = true;
  const internals = proto as unknown as Record<string, unknown>;
  const originalComplete = internals.__didCompleteResponse;
  if (typeof originalComplete === 'function') {
    internals.__didCompleteResponse = function (this: XMLHttpRequest, _requestId: unknown, error: unknown) {
      if (typeof error === 'string' && error) nativeErrors.set(this, error);
      return (originalComplete as (...args: unknown[]) => unknown).apply(this, arguments as unknown as unknown[]);
    };
  }

  /** Records a request; `madeUp` says whether what answers it is, and then the browser has nothing to tell of it. */
  const track = (xhr: XMLHttpRequest, info: XhrInfo, body: unknown, madeUp: () => boolean = () => false) => {
    const id = randomId();
    const resent = settings.resend?.claim(id);
    settings.resend?.keep(id, info.headers);
    const start = now();
    ctx.emit('network.request', {
      id,
      initiator: fetching > 0 ? 'fetch' : 'xhr',
      method: info.method,
      url: absoluteUrl(info.url),
      headers: settings.redact(info.headers),
      body: previewRequestBody(body, settings.maxBody, findHeader(info.headers, 'content-type')),
      ...(info.site !== undefined && !resent && { site: info.site }),
      // React Native's is true unless the app says otherwise.
      ...(xhr.withCredentials === true && 'document' in globalThis && { credentials: 'include' as const }),
      ...(resent && { resent }),
    });
    if (!madeUp()) settings.timing?.track(id, absoluteUrl(info.url), start);

    let failure: 'error' | 'timeout' | 'abort' | undefined;
    // `loadend` runs after the app's own handlers, and what they logged or changed would seem to come before the answer.
    let headersAt: number | undefined;
    const listeners: Record<string, () => void> = {
      readystatechange: () => {
        if (xhr.readyState === XHR_HEADERS) headersAt = now() - start;
      },
      error: () => (failure = 'error'),
      timeout: () => (failure = 'timeout'),
      abort: () => (failure = 'abort'),
      loadend: () => {
        // Browsers still dispatch the last request's loadend after the app opened the XHR again from its onload.
        if (typeof xhr.readyState === 'number' && xhr.readyState !== XHR_DONE) return;
        end();
      },
    };
    for (const [type, listener] of Object.entries(listeners)) xhr.addEventListener(type, listener);
    const end = (cutOff = false) => {
      for (const [type, listener] of Object.entries(listeners)) xhr.removeEventListener(type, listener);
      if (inFlight.get(xhr) === end) inFlight.delete(xhr);
      if (cutOff) failure = 'abort';
      const duration = now() - start;
      try {
        if (failure || xhr.status === 0) {
          const base = { id, duration, aborted: failure === 'abort', timeout: failure === 'timeout' };
          if (failure === 'timeout' || failure === 'abort') {
            ctx.emit('network.error', { ...base, message: failure === 'timeout' ? 'Request timed out' : 'Request aborted' });
            return;
          }
          const native = nativeErrors.get(xhr) ?? (madeUp() ? 'Network request failed' : undefined);
          if (native) {
            ctx.emit('network.error', { ...base, message: native });
            return;
          }
          settings.failures.explain(absoluteUrl(info.url), xhr.withCredentials === true, (explanation) =>
            ctx.emit('network.error', { ...base, ...explanation, message: explanation.message ?? 'Network request failed' }),
          );
          return;
        }
        const headers = parseRawHeaders(xhr.getAllResponseHeaders());
        const done = (responseBody?: BodyPreview) =>
          ctx.emit('network.response', {
            id,
            status: xhr.status,
            statusText: xhr.statusText || undefined,
            headers: settings.redact(headers),
            body: responseBody,
            duration,
            ...(headersAt !== undefined && { headersAt }),
          });
        const result = readXhrBody(xhr, findHeader(headers, 'content-type'), settings.maxBody);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<BodyPreview | undefined>).then(done, () => done());
        } else {
          done(result as BodyPreview | undefined);
        }
      } catch {
        // never surface SDK failures to the app
      }
    };
    inFlight.set(xhr, end);
    return id;
  };

  proto.open = function open(this: XMLHttpRequest, method: string, url: string | URL) {
    // Opening resets the XHR: record a request that is done but whose loadend has not run (opened again from onload).
    if (this.readyState === XHR_DONE) inFlight.get(this)?.();
    const info: XhrInfo = { method: String(method).toUpperCase(), url: String(url), headers: {}, ...(arguments.length > 2 && !arguments[2] && { sync: true as const }) };
    try {
      // One frame of the SDK's above the app's: this patch. A fetch over XHR took its own in the fetch the app called.
      if (active && settings.sites && !settings.isIgnored(info.url) && !settings.yielded()) info.site = fetching > 0 ? fetchSite : settings.sites.take('request', 1).site;
    } catch {
      // never surface SDK failures to the app
    }
    requests.set(this, info);
    nativeErrors.delete(this);
    const last = mocked.get(this);
    if (last) {
      mocked.delete(this);
      // Cut off before its answer goes, so what is recorded of it is what the app saw.
      inFlight.get(this)?.(true);
    }
    const unsaid = last?.release();
    // `arguments` keeps the caller's exact arity; some engines treat an explicit `undefined` async flag as false.
    const result = (originalOpen as (...args: unknown[]) => void).apply(this, arguments as unknown as unknown[]);
    // A request still on its way is cut off, and browsers fire no event for it.
    inFlight.get(this)?.(true);
    if (unsaid) this.dispatchEvent(new Event('readystatechange'));
    return result;
  } as XMLHttpRequest['open'];

  proto.setRequestHeader = function setRequestHeader(this: XMLHttpRequest, name: string, value: string) {
    const info = requests.get(this);
    if (info) info.headers[name] = name in info.headers ? `${info.headers[name]}, ${value}` : String(value);
    return originalSetRequestHeader.call(this, name, value);
  };

  proto.send = function send(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const info = requests.get(this);
    const left = info !== undefined && settings.yielded() && reachesNetwork(absoluteUrl(info.url), info.method, false, false);
    if (mocked.get(this)?.abort) throw namedError('InvalidStateError', "Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.");
    if (active && info && !settings.isIgnored(info.url) && !left) {
      const url = absoluteUrl(info.url);
      // One the browser would refuse to send is left to it.
      const rule = mocks && this.readyState === XHR_OPENED ? mocks.take({ url, method: info.method }) : undefined;
      let answers = rule !== undefined && !info.sync && rule.action !== 'modify' && rule.action !== 'delay';
      let id: string | undefined;
      try {
        id = track(this, info, body, () => answers);
      } catch {
        // never surface SDK failures to the app
      }
      if (mocks && rule && id !== undefined) {
        const mark = (why?: string) => mocks.mark(ctx, id, rule, why);
        if (info.sync) mark('The app waits for a synchronous XHR, which only the browser can answer.');
        else {
          mark();
          const call = {
            url,
            method: info.method,
            hasBody: body !== undefined && body !== null && info.method !== 'GET' && info.method !== 'HEAD',
            send: () => originalSend.call(this, body),
            abort: () => originalAbort.call(this),
            skip: (why: string) => {
              answers = false;
              mark(why);
            },
          };
          const keep = (one: MockedXhr | undefined) => void (one ? mocked.set(this, one) : mocked.delete(this));
          const answer = (loaded: MockAnswers) => loaded.xhr(rule, this, call, mocks, keep);
          const loaded = mocks.answers();
          if (!isPromise(loaded)) return answer(loaded);
          // Only the first requests after a reload come before it is in.
          let opened = false;
          let aborted = false;
          keep({ abort: () => void (aborted = true), release: () => !(opened = true) });
          loaded.then(
            (now) => {
              if (opened) return;
              answer(now);
              if (aborted) this.abort();
            },
            () => {
              if (opened) return;
              call.skip(NOT_LOADED);
              keep(undefined);
              call.send();
            },
          );
          return;
        }
      }
    }
    return originalSend.call(this, body);
  };

  if (mocks) {
    proto.abort = function abort(this: XMLHttpRequest) {
      const one = mocked.get(this);
      if (one?.abort) one.abort();
      else originalAbort.call(this);
    };
  }

  const patched = {
    open: proto.open,
    send: proto.send,
    setRequestHeader: proto.setRequestHeader,
    abort: proto.abort,
    complete: internals.__didCompleteResponse,
  };
  return () => {
    // Wrappers installed after ours (Sentry, Reactotron) stay; ours, still under them, then only pass calls on.
    active = false;
    if (proto.open === patched.open) proto.open = originalOpen;
    if (proto.send === patched.send) proto.send = originalSend;
    if (proto.setRequestHeader === patched.setRequestHeader) proto.setRequestHeader = originalSetRequestHeader;
    if (mocks && proto.abort === patched.abort) proto.abort = originalAbort;
    if (typeof originalComplete === 'function' && internals.__didCompleteResponse === patched.complete) {
      internals.__didCompleteResponse = originalComplete;
    }
    if (taggedFetch && g.fetch === taggedFetch) g.fetch = originalFetch;
  };
}

function readXhrBody(
  xhr: XMLHttpRequest,
  contentType: string | undefined,
  maxBody: number,
): BodyPreview | undefined | Promise<BodyPreview | undefined> {
  const type = xhr.responseType;
  if (type === '' || type === 'text') {
    const text = xhr.responseText;
    return text ? textPreview(text, maxBody, contentType) : undefined;
  }
  const response: unknown = xhr.response;
  if (response === null || response === undefined) return undefined;
  if (type === 'json') {
    try {
      return textPreview(JSON.stringify(response), maxBody, contentType);
    } catch {
      return { kind: 'unknown', contentType, summary: 'JSON' };
    }
  }
  if (type === 'blob') {
    // React Native's fetch polyfill always asks XHR for a blob.
    const blob = response as Blob;
    if (!isTextual(contentType)) return { kind: 'binary', size: blob.size, contentType, summary: contentType ?? 'Blob' };
    const truncated = blob.size > maxBody;
    return readBlobText(truncated ? blob.slice(0, maxBody) : blob).then(
      (text): BodyPreview => ({ kind: 'text', text, size: blob.size, truncated, contentType }),
    );
  }
  if (type === 'arraybuffer') {
    const buffer = response as ArrayBuffer;
    if (isTextual(contentType) && typeof TextDecoder !== 'undefined') {
      const truncated = buffer.byteLength > maxBody;
      const text = new TextDecoder().decode(truncated ? buffer.slice(0, maxBody) : buffer);
      return { kind: 'text', text, size: buffer.byteLength, truncated, contentType };
    }
    return { kind: 'binary', size: buffer.byteLength, contentType, summary: contentType ?? 'ArrayBuffer' };
  }
  return { kind: 'unknown', contentType, summary: `responseType "${type}"` };
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
    reader.readAsText(blob);
  });
}
