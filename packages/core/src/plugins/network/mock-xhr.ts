import { mockHeaders, type MockRule } from '@capybara-devtools/protocol';
import { namedError, type MockedXhr, type Mocks, type XhrCall } from './mock.js';

// A mocked XHR stays the app's own object: what it answers is put on it as own properties, and its events are sent
// with the browser's dispatchEvent, so every handler and listener runs as it does for a real answer.

const OPENED = 1;
const HEADERS = 2;
const LOADING = 3;
const DONE = 4;
const BODILESS = new Set([204, 205, 304]);

export function answerXhr(rule: MockRule, xhr: XMLHttpRequest, call: XhrCall, mocks: Mocks, keep: (one: MockedXhr | undefined) => void): void {
  /** The browser answers from here on. */
  const handOver = (holds: boolean) => {
    keep(holds && rule.action === 'modify' ? modifyXhr(rule, xhr) : undefined);
    call.send();
  };
  if (rule.action === 'modify' && !rule.delayMs) return handOver(true);
  const state = { ready: OPENED, status: 0, statusText: '', headers: [] as Array<[string, string]>, body: '', url: '' };
  let sent = true;
  let uploading = call.hasBody;
  let over = false;
  let released = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let parsed: unknown;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;

  const fire = (type: string, loaded = 0, target: EventTarget = xhr) => {
    const event = type === 'readystatechange' ? new Event(type) : new ProgressEvent(type, { lengthComputable: false, loaded, total: 0 });
    target.dispatchEvent(event);
  };
  let started = false;
  const start = () => {
    started = true;
    fire('loadstart');
    if (call.hasBody && !over) fire('loadstart', 0, xhr.upload);
  };
  const names = Object.keys(OWN) as Array<keyof typeof OWN>;
  const own = (values: Record<string, PropertyDescriptor>) => {
    for (const [name, value] of Object.entries(values)) Object.defineProperty(xhr, name, { ...value, configurable: true });
  };
  const disown = () => {
    for (const name of names) delete (xhr as unknown as Record<string, unknown>)[name];
  };
  const stop = () => {
    over = true;
    clearTimeout(timeout);
    controller?.abort();
  };
  const only = (name: string, type: XMLHttpRequestResponseType) => {
    if (xhr.responseType !== '' && xhr.responseType !== type) {
      throw namedError('InvalidStateError', `Failed to read the '${name}' property from 'XMLHttpRequest': The value is only accessible if the object's 'responseType' is '' or '${type}' (was '${xhr.responseType}').`);
    }
  };
  const header = (name: string) => state.headers.find(([one]) => one === name.toLowerCase())?.[1] ?? null;
  const response = () => {
    if (xhr.responseType === '' || xhr.responseType === 'text') return state.ready >= LOADING ? state.body : '';
    if (state.ready !== DONE || state.status === 0) return null;
    // Read twice, it is the same object.
    parsed ??= parseBody(state.body, xhr.responseType, header('content-type'));
    return parsed;
  };
  const answered = () =>
    own({
      readyState: { get: () => state.ready },
      status: { get: () => state.status },
      statusText: { get: () => state.statusText },
      responseURL: { get: () => state.url },
      response: { get: response },
      responseText: {
        get: () => {
          only('responseText', 'text');
          return state.ready >= LOADING ? state.body : '';
        },
      },
      responseXML: {
        get: () => {
          only('responseXML', 'document');
          return state.ready === DONE && state.status !== 0 ? (parsed ??= parseBody(state.body, 'document', header('content-type'))) : null;
        },
      },
      getResponseHeader: { value: (name: string) => (state.ready >= HEADERS ? header(String(name)) : null) },
      getAllResponseHeaders: { value: () => (state.ready >= HEADERS ? state.headers.map(([name, value]) => `${name}: ${value}\r\n`).join('') : '') },
    });
  /** Ends it without an answer, as the standard's request error steps do. */
  const endWith = (type: 'error' | 'timeout' | 'abort') => {
    if (over) return;
    stop();
    answered();
    if (!started) start();
    Object.assign(state, { ready: DONE, status: 0, statusText: '', headers: [], body: '', url: '' });
    sent = false;
    fire('readystatechange');
    if (uploading) {
      fire(type, 0, xhr.upload);
      fire('loadend', 0, xhr.upload);
    }
    fire(type);
    fire('loadend');
  };
  const respond = () => {
    const bytes = new TextEncoder().encode(rule.body ?? '').byteLength;
    const empty = BODILESS.has(rule.status ?? 200) || call.method === 'HEAD';
    answered();
    // Each step stops where a handler of the last aborted it or opened it again.
    const steps: Array<() => void> = [
      () => call.hasBody && fire('progress', 0, xhr.upload),
      () => call.hasBody && fire('load', 0, xhr.upload),
      () => {
        uploading = false;
        if (call.hasBody) fire('loadend', 0, xhr.upload);
      },
      () => {
        Object.assign(state, { ready: HEADERS, status: rule.status ?? 200, statusText: rule.statusText ?? '', headers: headerList(mockHeaders(rule)), url: call.url.split('#', 1)[0] });
        fire('readystatechange');
      },
      ...(empty || bytes === 0
        ? []
        : [
            () => {
              Object.assign(state, { ready: LOADING, body: rule.body });
              fire('readystatechange');
            },
            () => fire('progress', bytes),
          ]),
      () => {
        state.ready = DONE;
        sent = false;
        clearTimeout(timeout);
        fire('readystatechange');
      },
      () => fire('load', empty ? 0 : bytes),
      () => fire('loadend', empty ? 0 : bytes),
    ];
    for (const step of steps) {
      if (over) return;
      step();
    }
  };
  const run = async () => {
    if (rule.delayMs) await mocks.wait(rule, controller?.signal);
    // A real answer never comes within the call to send.
    else await new Promise((resolve) => setTimeout(resolve, 0));
    if (over) return;
    const holds = !rule.delayMs || mocks.holds(rule);
    if (!holds || rule.action === 'delay' || rule.action === 'modify') {
      if (!holds && rule.action !== 'delay') call.skip('The rule was turned off while the request waited.');
      stop();
      handOver(holds);
    } else if (rule.action === 'respond') respond();
    else endWith('error');
  };

  keep({
    abort() {
      if (sent) endWith('abort');
      // A handler may have opened it again by now.
      if (!released && state.ready === DONE) Object.assign(state, { ready: 0, status: 0, statusText: '', headers: [], body: '', url: '' });
    },
    release() {
      const seen = state.ready;
      released = true;
      stop();
      disown();
      // The browser, which never sent it, takes it for opened still and would say nothing.
      return seen !== OPENED;
    },
  });
  // The browser tells of the start itself once it sends one that only waits, and nothing can keep it from doing so.
  if (rule.action !== 'delay' && rule.action !== 'modify') start();
  if (over) return;
  if (xhr.timeout > 0) timeout = setTimeout(() => endWith('timeout'), xhr.timeout);
  run().catch(() => {});
}

/** What a rule puts on an XHR. */
const OWN = {
  readyState: 1,
  status: 1,
  statusText: 1,
  responseURL: 1,
  response: 1,
  responseText: 1,
  responseXML: 1,
  getResponseHeader: 1,
  getAllResponseHeaders: 1,
};

/** Changes what a real answer reads as; the browser sends its events as ever. */
function modifyXhr(rule: MockRule, xhr: XMLHttpRequest): MockedXhr {
  const proto = Object.getPrototypeOf(xhr) as object;
  const real = <T>(name: string): T => {
    for (let at: object | null = proto; at; at = Object.getPrototypeOf(at) as object | null) {
      const found = Object.getOwnPropertyDescriptor(at, name);
      if (found) return (found.get ? found.get.call(xhr) : found.value) as T;
    }
    return undefined as T;
  };
  const call = <T>(name: string, ...args: unknown[]) => real<(...args: unknown[]) => T>(name).apply(xhr, args);
  // Until there is an answer, and when there is none, the real values hold.
  const answered = () => real<number>('status') !== 0;
  const changedHeaders = () => {
    const headers = new Map(
      call<string>('getAllResponseHeaders')
        .split('\r\n')
        .filter(Boolean)
        .map((line): [string, string] => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]),
    );
    if (rule.body !== undefined) headers.delete('content-length');
    for (const [name, value] of headerList(rule.headers ?? {})) headers.set(name, value);
    return [...headers].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  let parsed: unknown;
  const own: Record<string, PropertyDescriptor> = {
    ...(rule.status !== undefined && { status: { get: () => (answered() ? rule.status : 0) } }),
    ...((rule.status !== undefined || rule.statusText !== undefined) && { statusText: { get: () => (answered() ? (rule.statusText ?? (rule.status === real('status') ? real('statusText') : '')) : '') } }),
    getAllResponseHeaders: { value: () => (answered() ? changedHeaders().map(([name, value]) => `${name}: ${value}\r\n`).join('') : '') },
    getResponseHeader: { value: (name: string) => (answered() ? (changedHeaders().find(([one]) => one === String(name).toLowerCase())?.[1] ?? null) : null) },
    ...(rule.body !== undefined && {
      // Read for what it throws on the wrong responseType.
      responseText: {
        get: () => {
          real<string>('responseText');
          return answered() && xhr.readyState >= LOADING ? rule.body : '';
        },
      },
      response: {
        get: () => {
          if (xhr.responseType === '' || xhr.responseType === 'text') return answered() && xhr.readyState >= LOADING ? rule.body : '';
          if (!answered() || xhr.readyState !== DONE) return null;
          parsed ??= parseBody(rule.body!, xhr.responseType, xhr.getResponseHeader('content-type'));
          return parsed;
        },
      },
    }),
  };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(xhr, name, { ...value, configurable: true });
  return {
    release() {
      for (const name of Object.keys(own)) delete (xhr as unknown as Record<string, unknown>)[name];
      return false;
    },
  };
}

/** As `getAllResponseHeaders` lists them: lower case, sorted, and without the cookies a page never sees. */
function headerList(headers: Record<string, string>): Array<[string, string]> {
  return Object.entries(headers)
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .filter(([name]) => name !== 'set-cookie' && name !== 'set-cookie2')
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

function parseBody(body: string, type: XMLHttpRequestResponseType, contentType: string | null): unknown {
  switch (type) {
    case 'json':
      try {
        return JSON.parse(body);
      } catch {
        return null;
      }
    case 'arraybuffer':
      return new TextEncoder().encode(body).buffer;
    case 'blob':
      return new Blob([body], { type: contentType ?? 'text/xml' });
    case 'document': {
      const mime = (contentType ?? 'text/xml').split(';', 1)[0]!.trim().toLowerCase();
      const html = mime === 'text/html';
      if (body === '' || typeof DOMParser !== 'function' || !(html || /^(?:text|application)\/xml$|\+xml$/.test(mime))) return null;
      const parsed = new DOMParser().parseFromString(body, html ? 'text/html' : 'application/xml');
      return !html && parsed.querySelector('parsererror') ? null : parsed;
    }
    default:
      return body;
  }
}
