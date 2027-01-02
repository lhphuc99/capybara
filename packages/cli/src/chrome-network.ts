import { TextDecoder } from 'node:util';
import {
  REDACTED,
  corsReason,
  humanize,
  MAX_BODY_SIZE,
  MAX_SOCKET_MESSAGE_SIZE,
  MAX_STREAM_CHUNK,
  STREAM_BATCH_MS,
  streamFormat,
  type BodyPreview,
  type EventKind,
  type EventPayloads,
  type NetworkCookie,
  type NetworkErrorPayload,
  type NetworkExtraPayload,
  type NetworkHop,
  type NetworkInitiator,
  type NetworkMockPayload,
  type NetworkPreflightPayload,
  type NetworkResource,
  type NetworkSetCookie,
  type NetworkTimingPayload,
  type SseEventsPayload,
} from '@capybara-devtools/protocol';
import { headerValue, isTextual, responseBody, textBody, type CallFrame } from './cdp.js';
import { debug } from './debug.js';
import { ExpectedRequests } from './resend.js';

/** A body larger than this is not fetched from the browser only to be cut. */
const MAX_BODY_FETCH = 4 * 1024 * 1024;
/** A response still arriving after this long is sent in parts from then on, as the SDK does. */
const STREAM_AFTER_MS = 500;
/**
 * Chrome ends no request whose body the page leaves unread (spike 15), so a body sent in parts that has had nothing new
 * for this long is taken as complete. Event streams and NDJSON are not: long silences are part of them.
 */
const SETTLE_MS = 2_000;
/** How long a finished request waits for the browser's own view of it, which may come after the end (spike 15: 4.4 ms at most). */
const EXTRA_WAIT_MS = 1_000;
/**
 * The browser's view of a request's headers waits this long for its answer's, to go out as one event: the server keeps
 * a session's newest events only, and a request read through Chrome has more of them than one the SDK reports.
 */
const WIRE_HOLD_MS = 1_000;
/** Requests the browser told of only in ExtraInfo, as a service worker's: kept a while in case their event comes. */
const MAX_ORPHANS = 500;
/** URLs of the page load's requests remembered, so a browser message that names one can link to it. */
/** Requests whose hidden headers are remembered. */
const MAX_HIDDEN = 200;
const MAX_URLS = 1_000;

/** What the relay needs from the page load it records. */
export interface NetworkHost {
  emit<K extends EventKind>(kind: K, payload: EventPayloads[K], ts?: number): void;
  /** Calls on the target the event came from. */
  call: <T>(method: string, params: object, sessionId: string) => Promise<T>;
  /** Requests left out, e.g. those to Capybara itself. */
  ignore(url: string): boolean;
  /** The call site of a stack, defined for the session the first time. */
  site(frames: CallFrame[] | undefined): number | undefined;
  label(): string;
  /**
   * Requests of these resource types are recorded by someone else, as the SDK of a page records its sockets.
   * `bridged`: a fetch or XHR the SDK left to the bridge.
   */
  skip?(type: string | undefined, bridged: boolean): boolean;
  /** Header names, lower case, whose values the app has hidden (`redactHeaders`). */
  redacted?: ReadonlySet<string>;
  /** Characters of a body kept, where the app set its own (`maxBodySize`). */
  maxBody?: number;
  /** A response set cookies, which the Storage tab then shows again. */
  onCookies?(): void;
  /** Whether a network rule (`appliedNetworkConditionsId`) is one Capybara set, to slow the page down. */
  throttles?(ruleId: string): boolean;
}

interface CdpRequest {
  url: string;
  urlFragment?: string;
  method: string;
  headers?: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  initialPriority?: string;
}

interface CdpResponse {
  url?: string;
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  mimeType?: string;
  protocol?: string;
  fromDiskCache?: boolean;
  fromServiceWorker?: boolean;
  fromPrefetchCache?: boolean;
  timing?: CdpTiming;
}

interface CdpTiming {
  requestTime: number;
  dnsStart: number;
  dnsEnd: number;
  connectStart: number;
  connectEnd: number;
  sslStart: number;
  sslEnd: number;
  sendStart: number;
  sendEnd: number;
  receiveHeadersStart?: number;
  receiveHeadersEnd: number;
}

interface RequestWillBeSent {
  requestId: string;
  request: CdpRequest;
  timestamp: number;
  wallTime?: number;
  type?: string;
  initiator?: { type?: string; requestId?: string; stack?: { callFrames?: CallFrame[] } };
  redirectResponse?: CdpResponse;
  redirectHasExtraInfo?: boolean;
}

interface BlockedCookie {
  blockedReasons?: string[];
  cookieLine?: string;
  cookie?: { name?: string };
}

interface RequestExtra {
  requestId: string;
  headers?: Record<string, string>;
  appliedNetworkConditionsId?: string;
  associatedCookies?: Array<{
    cookie: { name: string; value: string; domain?: string; path?: string; httpOnly?: boolean; secure?: boolean; sameSite?: string };
    blockedReasons?: string[];
  }>;
}

interface ResponseExtra {
  requestId: string;
  headers?: Record<string, string>;
  statusCode?: number;
  blockedCookies?: BlockedCookie[];
}

/** One request the browser sent for a chain: the first, or one a redirect led to. */
interface Hop {
  url: string;
  method: string;
  headers: Record<string, string>;
  start: number;
  /** The browser said whether it has ExtraInfo: undefined until its answer came. */
  extra?: boolean;
  /** Answered from the browser's memory cache, which sends no ExtraInfo whatever the flag says (spike 15). */
  cached?: boolean;
  /** What the relay last sent of the browser's own view of this hop. */
  sentRequest?: RequestExtra;
  sentResponse?: ResponseExtra;
  /** Sent as a `network.redirect`. */
  redirected?: boolean;
}

/** A body sent in parts as it arrives: through `Network.streamResourceContent`. */
interface Stream {
  decoder: TextDecoder;
  /** Parts that came before the browser answered with what it had buffered, which goes first. */
  early?: Array<{ bytes: Uint8Array; at: number }>;
  /** The beginning of the body, for the last `network.response`; an event stream keeps none. */
  kept: string;
  keep: boolean;
  /** Ends on its own after SETTLE_MS without data. */
  settles: boolean;
  quiet?: ReturnType<typeof setTimeout>;
  truncated: boolean;
  bytes: number;
  part: { text: string; size: number; skipped: number; first?: number };
  sent: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** A request and the redirects it went through, under the one id the browser gives them all. */
interface Chain {
  id: string;
  /** The id the session knows it by: an EventSource connecting again is still its first request. */
  entry: string;
  /** The target whose events it came in, which keeps its body. */
  sessionId: string;
  type?: string;
  ignored: boolean;
  /** `network.request` went out: what follows can refer to it. */
  sent: boolean;
  hops: Hop[];
  /** The browser's own view of each hop that has one, in the order it came; matched to the hops that have it. */
  requestExtras: RequestExtra[];
  responseExtras: ResponseExtra[];
  /** Epoch milliseconds minus the browser's clock, from the first `requestWillBeSent`. */
  clock: number;
  response?: CdpResponse;
  responseAt?: number;
  /** Bytes of the body received, decoded. */
  received: number;
  /** The headers went out as `network.response` with `streaming`. */
  streaming?: boolean;
  stream?: Stream;
  streamTimer?: ReturnType<typeof setTimeout>;
  ended?: boolean;
  dropTimer?: ReturnType<typeof setTimeout>;
  /** The last hop's wire view goes out without waiting more for the answer's. */
  wireDue?: boolean;
  wireTimer?: ReturnType<typeof setTimeout>;
  /** An EventSource connection: what it is to the session. */
  sse?: string;
}

/** A preflight, told as part of the request it was for. */
interface Preflight {
  id: string;
  for: string;
  start: number;
  requestHeaders: Record<string, string>;
  response?: CdpResponse;
  requestExtra?: RequestExtra;
  responseExtra?: ResponseExtra;
  ended?: { at: number; error?: string };
  sent?: boolean;
  dropTimer?: ReturnType<typeof setTimeout>;
}

interface Socket {
  id: string;
  sessionId: string;
  start: number;
  clock: number;
}

/** An EventSource: a request per connection, one entry for the session, as the SDK reports it. */
interface EventSourceState {
  id: string;
  url: string;
  /** Since the last open or error, for `sse.open`'s duration. */
  since: number;
  /** Dropped and waiting to connect again. */
  retrying: boolean;
  batch: SseEventsPayload['events'];
  chars: number;
  skipped: number;
  sent: number;
  timer?: ReturnType<typeof setTimeout>;
}

const RESOURCES: Record<string, NetworkResource> = {
  Document: 'document',
  Stylesheet: 'stylesheet',
  Script: 'script',
  Image: 'image',
  Font: 'font',
  Media: 'media',
  Fetch: 'fetch',
  XHR: 'xhr',
  EventSource: 'eventsource',
  WebSocket: 'websocket',
  Manifest: 'manifest',
};

/** What a page loads to show itself: its body is read only when someone asks, while the browser still keeps it. */
const LAZY = new Set(['Document', 'Stylesheet', 'Script', 'Manifest', 'TextTrack', 'Prefetch', 'SignedExchange']);
const BINARY = new Set(['Image', 'Media', 'Font']);

/** Whether the browser's own view of a hop may come: not for one answered from a cache. */
function hasExtra(hop: Hop): boolean {
  return hop.extra !== false && !hop.cached;
}

/** URLs that go nowhere over the network: an image or font inlined as `data:`, an extension's files. */
function offNetwork(url: string, type: string | undefined): boolean {
  if (/^(chrome-extension|devtools|chrome):/.test(url)) return true;
  return url.startsWith('data:') && type !== 'Fetch' && type !== 'XHR';
}

/** As the SDK names them. */
function initiatorOf(type: string | undefined): NetworkInitiator {
  switch (type) {
    case 'XHR':
      return 'xhr';
    case 'Fetch':
      return 'fetch';
    case 'Image':
      return 'image';
    case 'EventSource':
      return 'eventsource';
    case 'Ping':
      return 'beacon';
    default:
      return 'other';
  }
}

/**
 * Reads what Chrome reports of a tab's requests, its frames' and workers' alike, and tells it as the SDK would, with
 * what only the browser knows on top: every hop of a redirect, the preflight, the headers that really went over the
 * wire, the cookies it sent or held back. The ids are Chrome's, unique in a tab.
 */
export class ChromeNetwork {
  private readonly chains = new Map<string, Chain>();
  /** The browser's own view of requests not seen yet: it may come before `requestWillBeSent`. */
  private readonly orphans = new Map<string, { requests: RequestExtra[]; responses: ResponseExtra[] }>();
  private readonly preflights = new Map<string, Preflight>();
  private readonly sockets = new Map<string, Socket>();
  private readonly eventSources = new Map<string, EventSourceState>();
  /** Bodies read only when asked: the request, its target, and its content type. */
  private readonly lazy = new Map<string, { sessionId: string; contentType?: string; size?: number }>();
  private readonly urls = new Map<string, string>();
  /** Mock rules applied to requests not told of yet: a request is paused before or after the browser tells of it. */
  private readonly mocks = new Map<string, Array<Omit<NetworkMockPayload, 'id'>>>();
  private disposed = false;
  /** Requests the page is having sent for Capybara. */
  readonly expected = new ExpectedRequests();
  /** What the headers the app hides held, to send them again. */
  private readonly hiddenHeaders = new Map<string, Record<string, string>>();

  constructor(private readonly host: NetworkHost) {}

  /** Of each origin the page asked lately, one address. */
  addresses(): string[] {
    const origins = new Map<string, string>();
    for (const url of this.urls.keys()) if (/^https?:/.test(url)) origins.set(new URL(url).origin, url);
    return [...origins.values()];
  }

  /** A header of a recorded request whose value the session does not have. */
  hidden(id: string, name: string): string | undefined {
    return this.hiddenHeaders.get(id)?.[name];
  }

  /** Sends an event as the app would have recorded it: headers it hides hidden, bodies cut where it cuts them. */
  private emit<K extends EventKind>(kind: K, payload: EventPayloads[K], ts?: number): void {
    const { redacted, maxBody } = this.host;
    if (!redacted?.size && maxBody === undefined) {
      this.host.emit(kind, payload, ts);
      return;
    }
    const headers = (record: Record<string, string> | undefined) =>
      record && redacted?.size ? Object.fromEntries(Object.entries(record).map(([name, value]) => [name, redacted.has(name.toLowerCase()) ? REDACTED : value])) : record;
    const cookies = (list: NetworkCookie[] | undefined) => (list && redacted?.has('cookie') ? list.map((cookie) => ({ ...cookie, value: '[redacted]' })) : list);
    const lines = (list: NetworkSetCookie[] | undefined) =>
      list && redacted?.has('set-cookie') ? list.map((line) => ({ ...line, line: line.line.replace(/^([^=;]*=)[^;]*/, '$1[redacted]') })) : list;
    const body = (preview: BodyPreview | undefined) =>
      preview?.text !== undefined && maxBody !== undefined && preview.text.length > maxBody ? { ...preview, text: preview.text.slice(0, maxBody), truncated: true } : preview;
    const p = payload as Record<string, any>;
    let out: Record<string, any> = p;
    switch (kind) {
      case 'network.request':
      case 'network.response':
        out = { ...p, headers: headers(p.headers), ...(p.body && { body: body(p.body) }) };
        break;
      case 'network.redirect':
        out = { ...p, hop: { ...p.hop, requestHeaders: headers(p.hop.requestHeaders), responseHeaders: headers(p.hop.responseHeaders), cookies: cookies(p.hop.cookies), setCookies: lines(p.hop.setCookies) } };
        break;
      case 'network.extra':
        out = { ...p, requestHeaders: headers(p.requestHeaders), responseHeaders: headers(p.responseHeaders), cookies: cookies(p.cookies), setCookies: lines(p.setCookies) };
        break;
      case 'network.preflight':
        out = { ...p, requestHeaders: headers(p.requestHeaders), responseHeaders: headers(p.responseHeaders) };
        break;
    }
    // Fields the payload did not have stay out.
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
    if (out.hop) for (const key of Object.keys(out.hop)) if (out.hop[key] === undefined) delete out.hop[key];
    this.host.emit(kind, out as EventPayloads[K], ts);
  }

  /** A `Network.*` event of the tab's page, or of a frame or worker under it; `bridged` for a request the SDK left to it. */
  async onEvent(method: string, params: unknown, sessionId: string, bridged = false): Promise<void> {
    if (this.disposed) return;
    switch (method) {
      case 'Network.requestWillBeSent':
        return this.requestWillBeSent(params as RequestWillBeSent, sessionId, bridged);
      case 'Network.requestWillBeSentExtraInfo':
        return this.extraInfo(params as RequestExtra, 'request');
      case 'Network.responseReceivedExtraInfo':
        return this.extraInfo(params as ResponseExtra, 'response');
      case 'Network.requestServedFromCache': {
        const hop = this.chains.get((params as { requestId: string }).requestId)?.hops.at(-1);
        if (hop) hop.cached = true;
        return;
      }
      case 'Network.responseReceived':
        return this.responseReceived(params as { requestId: string; timestamp: number; type?: string; response: CdpResponse; hasExtraInfo?: boolean });
      case 'Network.dataReceived':
        return this.dataReceived(params as { requestId: string; timestamp: number; dataLength: number; data?: string });
      case 'Network.loadingFinished':
        return this.loadingFinished(params as { requestId: string; timestamp: number; encodedDataLength?: number });
      case 'Network.loadingFailed':
        return this.loadingFailed(
          params as {
            requestId: string;
            timestamp: number;
            errorText?: string;
            canceled?: boolean;
            blockedReason?: string;
            corsErrorStatus?: { corsError: string; failedParameter?: string };
          },
        );
      case 'Network.eventSourceMessageReceived':
        return this.eventSourceMessage(params as { requestId: string; timestamp: number; eventName?: string; eventId?: string; data?: string });
      case 'Network.webSocketCreated':
      case 'Network.webSocketWillSendHandshakeRequest':
      case 'Network.webSocketHandshakeResponseReceived':
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived':
      case 'Network.webSocketFrameError':
      case 'Network.webSocketClosed':
        return this.webSocket(method, params as { requestId: string; timestamp?: number }, sessionId, bridged);
    }
  }

  /** Reads a body left unread, as a page's script, while the browser still has it. */
  async body(id: string): Promise<BodyPreview | undefined> {
    const lazy = this.lazy.get(id);
    if (!lazy) return undefined;
    if (lazy.size !== undefined && lazy.size > MAX_BODY_FETCH) {
      return { kind: 'unknown', contentType: lazy.contentType, size: lazy.size, summary: 'Too large to capture' };
    }
    const result = await this.host.call<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: id }, lazy.sessionId);
    return responseBody(result, lazy.contentType) ?? { kind: 'text', text: '', size: 0, contentType: lazy.contentType };
  }

  /** A mock rule changed what a request gets, or could not. */
  mark(id: string, mock: Omit<NetworkMockPayload, 'id'>): void {
    const chain = this.chains.get(id);
    if (this.disposed || chain?.ignored) return;
    if (chain?.sent) this.emit('network.mock', { id: chain.entry, ...mock });
    else {
      this.mocks.set(id, [...(this.mocks.get(id) ?? []), mock]);
      if (this.mocks.size > MAX_ORPHANS) this.mocks.delete(this.mocks.keys().next().value!);
    }
  }

  /** The latest request with this URL, for a browser message that names it. */
  requestFor(url: string): string | undefined {
    return this.urls.get(url);
  }

  /** A frame or worker went away: its requests still waiting will not end, so they end here. */
  sessionClosed(sessionId: string): void {
    for (const chain of this.chains.values()) {
      if (chain.sessionId !== sessionId || chain.ended) continue;
      if (chain.sse) {
        this.closeEventSource(chain.sse, true);
        this.end(chain);
        continue;
      }
      if (!chain.ignored) {
        this.emit('network.error', {
          id: chain.id,
          message: 'The frame or worker that made it went away before it ended',
          duration: 0,
          aborted: true,
        });
      }
      this.end(chain);
    }
    for (const socket of this.sockets.values()) {
      if (socket.sessionId !== sessionId) continue;
      this.emit('ws.close', { id: socket.id, duration: Math.max(0, Date.now() - socket.start) });
      this.sockets.delete(socket.id);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const chain of this.chains.values()) this.stopTimers(chain);
    for (const preflight of this.preflights.values()) clearTimeout(preflight.dropTimer);
    for (const source of this.eventSources.values()) clearTimeout(source.timer);
    this.chains.clear();
    this.preflights.clear();
    this.orphans.clear();
    this.lazy.clear();
    this.urls.clear();
    this.mocks.clear();
  }

  private async requestWillBeSent(params: RequestWillBeSent, sessionId: string, bridged: boolean): Promise<void> {
    const { requestId, request, timestamp } = params;
    if (params.initiator?.type === 'preflight') {
      this.preflightStarted(params);
      return;
    }
    const url = request.url + (request.urlFragment ?? '');
    const hop: Hop = { url, method: request.method, headers: request.headers ?? {}, start: timestamp };
    const known = this.chains.get(requestId);
    if (known && params.redirectResponse) {
      this.redirected(known, params, hop);
      return;
    }
    if (known) return;
    const chain: Chain = {
      id: requestId,
      entry: requestId,
      sessionId,
      type: params.type,
      ignored: offNetwork(url, params.type) || this.host.ignore(url) || this.host.skip?.(params.type, bridged) === true,
      sent: false,
      hops: [hop],
      requestExtras: [],
      responseExtras: [],
      clock: params.wallTime ? params.wallTime * 1000 - timestamp * 1000 : Date.now() - timestamp * 1000,
      received: 0,
    };
    const early = this.orphans.get(requestId);
    if (early) {
      this.orphans.delete(requestId);
      chain.requestExtras.push(...early.requests);
      chain.responseExtras.push(...early.responses);
    }
    this.chains.set(requestId, chain);
    const resent = params.type === 'Fetch' ? this.expected.claim(requestId, request.method, url, !chain.ignored) : undefined;
    if (chain.ignored) return;
    if (params.type === 'EventSource') {
      this.eventSourceStarted(chain, params);
      this.sync(chain);
      return;
    }
    const site = resent ? undefined : this.host.site(params.initiator?.stack?.callFrames);
    const secret = Object.entries(hop.headers).filter(([name]) => this.host.redacted?.has(name.toLowerCase()));
    if (secret.length > 0) {
      this.hiddenHeaders.set(requestId, Object.fromEntries(secret.map(([name, value]) => [name.toLowerCase(), value])));
      if (this.hiddenHeaders.size > MAX_HIDDEN) this.hiddenHeaders.delete(this.hiddenHeaders.keys().next().value!);
    }
    const body = await this.requestBody(chain, request);
    if (this.disposed) return;
    this.emit(
      'network.request',
      {
        id: requestId,
        initiator: initiatorOf(params.type),
        method: request.method,
        url,
        headers: hop.headers,
        ...(body && { body }),
        ...(site !== undefined && { site }),
        resource: RESOURCES[params.type ?? ''] ?? 'other',
        ...(request.initialPriority && { priority: request.initialPriority }),
        ...(resent && { resent }),
      },
      Math.round(chain.clock + timestamp * 1000),
    );
    chain.sent = true;
    for (const mock of this.mocks.get(requestId) ?? []) this.mark(requestId, mock);
    this.mocks.delete(requestId);
    this.urls.delete(url);
    this.urls.set(url, requestId);
    if (this.urls.size > MAX_URLS) this.urls.delete(this.urls.keys().next().value!);
    this.sync(chain);
    const preflight = [...this.preflights.values()].find((item) => item.for === requestId && item.ended && !item.sent);
    if (preflight) this.sendPreflight(preflight);
  }

  /** The page's own view of what it sends; the browser keeps a body that has files or is large, asked for here. */
  private async requestBody(chain: Chain, request: CdpRequest): Promise<BodyPreview | undefined> {
    const contentType = headerValue(request.headers ?? {}, 'content-type');
    let text = request.postData;
    let base64 = false;
    if (text === undefined && request.hasPostData) {
      const asked = await this.host
        .call<{ postData: string; base64Encoded?: boolean }>('Network.getRequestPostData', { requestId: chain.id }, chain.sessionId)
        .catch(() => undefined);
      // A file picked from disk alone as the body: Chrome has none of it.
      if (!asked) return { kind: 'unknown', contentType, summary: 'The browser does not show this body' };
      text = asked.postData;
      base64 = asked.base64Encoded === true;
    }
    if (text === undefined) return undefined;
    if (base64) {
      const bytes = Buffer.from(text, 'base64');
      return { kind: 'binary', contentType, size: bytes.length, summary: contentType ?? 'Binary' };
    }
    if (contentType && /^multipart\/form-data/i.test(contentType)) return formBody(text, contentType);
    return textBody(text, contentType);
  }

  private redirected(chain: Chain, params: RequestWillBeSent, next: Hop): void {
    const index = chain.hops.length - 1;
    const hop = chain.hops[index]!;
    const response = params.redirectResponse!;
    hop.extra = params.redirectHasExtraInfo === true && !hop.cached;
    if (chain.sse) {
      chain.hops.push(next);
      return;
    }
    if (!chain.ignored && chain.sent) {
      const { request, response: wire } = this.assigned(chain, index);
      hop.sentRequest = request;
      hop.sentResponse = wire;
      hop.redirected = true;
      const payload: NetworkHop = {
        url: hop.url,
        method: hop.method,
        status: response.status,
        ...(response.statusText && { statusText: response.statusText }),
        location: next.url,
        requestHeaders: request?.headers ?? hop.headers,
        responseHeaders: wire?.headers ?? response.headers ?? {},
        duration: ms(next.start - hop.start),
        ...(request && { cookies: sentCookies(request) }),
        ...(wire && { setCookies: setCookies(wire) }),
      };
      this.emit('network.redirect', { id: chain.id, hop: payload }, Math.round(chain.clock + next.start * 1000));
    }
    chain.hops.push(next);
    this.sync(chain);
  }

  private requestWire(id: string, extra: RequestExtra): NetworkExtraPayload {
    const rule = extra.appliedNetworkConditionsId;
    return {
      id,
      ...(extra.headers && { requestHeaders: extra.headers }),
      cookies: sentCookies(extra),
      ...(rule && this.host.throttles?.(rule) && { throttled: true as const }),
    };
  }

  private extraInfo(params: RequestExtra | ResponseExtra, kind: 'request' | 'response'): void {
    const id = params.requestId;
    if (kind === 'response' && setCookies(params as ResponseExtra).some((line) => !line.blocked)) this.host.onCookies?.();
    const preflight = this.preflights.get(id);
    if (preflight) {
      if (kind === 'request') preflight.requestExtra = params as RequestExtra;
      else preflight.responseExtra = params as ResponseExtra;
      if (preflight.sent) this.sendPreflight(preflight);
      return;
    }
    const socket = this.sockets.get(id);
    if (socket) {
      this.emit('network.extra', kind === 'request' ? this.requestWire(id, params as RequestExtra) : responseWire(id, params as ResponseExtra));
      return;
    }
    const chain = this.chains.get(id);
    if (!chain) {
      let early = this.orphans.get(id);
      if (!early) {
        early = { requests: [], responses: [] };
        this.orphans.set(id, early);
        if (this.orphans.size > MAX_ORPHANS) this.orphans.delete(this.orphans.keys().next().value!);
      }
      if (kind === 'request') early.requests.push(params as RequestExtra);
      else early.responses.push(params as ResponseExtra);
      return;
    }
    if (kind === 'request') chain.requestExtras.push(params as RequestExtra);
    else chain.responseExtras.push(params as ResponseExtra);
    this.sync(chain);
    if (chain.ended && this.complete(chain)) this.drop(chain);
  }

  /** The browser's own view of a hop: the n-th of the hops that have one gets the n-th that came. */
  private assigned(chain: Chain, index: number): { request?: RequestExtra; response?: ResponseExtra } {
    let n = 0;
    for (let i = 0; i < index; i++) if (hasExtra(chain.hops[i]!)) n++;
    if (!hasExtra(chain.hops[index]!)) return {};
    return { request: chain.requestExtras[n], response: chain.responseExtras[n] };
  }

  /** Sends what came of the browser's own view since last time, for the hops whose request went out. */
  private sync(chain: Chain): void {
    if (!chain.sent || chain.ignored) return;
    const last = chain.hops.length - 1;
    chain.hops.forEach((hop, index) => {
      if (index < last && !hop.redirected) return;
      const { request, response } = this.assigned(chain, index);
      // The request's half waits for the answer's, so both go as one event.
      if (index === last && !response && !chain.response && !chain.ended && !chain.wireDue) {
        if (request && !chain.wireTimer) {
          chain.wireTimer = setTimeout(() => {
            chain.wireDue = true;
            this.sync(chain);
          }, WIRE_HOLD_MS);
          chain.wireTimer.unref?.();
        }
        return;
      }
      const fresh: Partial<NetworkExtraPayload> = {};
      if (request && request !== hop.sentRequest) Object.assign(fresh, this.requestWire(chain.id, request));
      if (response && response !== hop.sentResponse) Object.assign(fresh, responseWire(chain.id, response));
      hop.sentRequest = request ?? hop.sentRequest;
      hop.sentResponse = response ?? hop.sentResponse;
      if (Object.keys(fresh).length === 0) return;
      this.emit('network.extra', { ...fresh, id: chain.entry, ...(index < last && { hop: index }) });
    });
  }

  private responseReceived(params: { requestId: string; timestamp: number; type?: string; response: CdpResponse; hasExtraInfo?: boolean }): void {
    const preflight = this.preflights.get(params.requestId);
    if (preflight) {
      preflight.response = params.response;
      return;
    }
    const chain = this.chains.get(params.requestId);
    if (!chain || chain.ended) return;
    const hop = chain.hops.at(-1)!;
    hop.extra = params.hasExtraInfo === true && !hop.cached;
    chain.response = params.response;
    chain.responseAt = params.timestamp;
    if (chain.ignored) return;
    if (chain.sse) {
      this.eventSourceAnswered(chain, params.response, params.timestamp);
      this.sync(chain);
      return;
    }
    this.sync(chain);
    const contentType = contentTypeOf(params.response);
    // As the SDK: events and NDJSON lines are sent as they come, other text only once it is slow.
    const format = streamFormat(contentType);
    if (format !== 'text' && isTextual(contentType)) {
      void this.startStream(chain, format === 'ndjson', false);
      return;
    }
    if (!isTextual(contentType) || LAZY.has(chain.type ?? '') || BINARY.has(chain.type ?? '')) return;
    chain.streamTimer = setTimeout(() => void this.startStream(chain, true, true), STREAM_AFTER_MS);
    chain.streamTimer.unref?.();
  }

  /** Sends the body in parts from here on, as the SDK does for an event stream at once, and for other text that is slow. */
  private async startStream(chain: Chain, keep: boolean, settles: boolean): Promise<void> {
    if (chain.ended || chain.stream || this.disposed) return;
    const stream: Stream = {
      decoder: new TextDecoder(),
      early: [],
      kept: '',
      keep,
      settles,
      truncated: false,
      bytes: 0,
      part: { text: '', size: 0, skipped: 0 },
      sent: Number.NEGATIVE_INFINITY,
    };
    chain.stream = stream;
    this.respondHeaders(chain);
    const started = await this.host
      .call<{ bufferedData?: string }>('Network.streamResourceContent', { requestId: chain.id }, chain.sessionId)
      .catch((error: unknown) => {
        debug(`Could not stream the body of ${chain.hops[0]!.url} in ${this.host.label()}`, error);
        return undefined;
      });
    if (chain.stream !== stream) return;
    const early = stream.early ?? [];
    stream.early = undefined;
    if (started?.bufferedData) this.streamData(chain, Buffer.from(started.bufferedData, 'base64'), Date.now());
    for (const part of early) this.streamData(chain, part.bytes, part.at);
    this.quiet(chain);
  }

  /** Waits for the next part of a body that settles, and ends it when none comes. */
  private quiet(chain: Chain): void {
    const stream = chain.stream;
    if (!stream?.settles || stream.early) return;
    clearTimeout(stream.quiet);
    stream.quiet = setTimeout(() => {
      if (chain.ended || chain.stream !== stream || !chain.response) return;
      const response = chain.response;
      const body = this.streamedBody(chain, contentTypeOf(response));
      this.emit('network.response', {
        id: chain.id,
        status: response.status,
        ...(response.statusText && { statusText: response.statusText }),
        headers: response.headers ?? {},
        body,
        duration: ms((chain.responseAt ?? chain.hops[0]!.start) - chain.hops[0]!.start),
      });
      this.end(chain);
    }, SETTLE_MS);
    stream.quiet.unref?.();
  }

  private respondHeaders(chain: Chain): void {
    if (chain.streaming || !chain.response) return;
    chain.streaming = true;
    const response = chain.response;
    this.emit('network.response', {
      id: chain.id,
      status: response.status,
      ...(response.statusText && { statusText: response.statusText }),
      headers: response.headers ?? {},
      duration: ms((chain.responseAt ?? chain.hops[0]!.start) - chain.hops[0]!.start),
      streaming: true,
    });
  }

  private dataReceived(params: { requestId: string; timestamp: number; dataLength: number; data?: string }): void {
    const chain = this.chains.get(params.requestId);
    if (!chain || chain.ignored) return;
    chain.received += params.dataLength ?? 0;
    if (!chain.stream || !params.data) return;
    const bytes = Buffer.from(params.data, 'base64');
    const at = Math.round(chain.clock + params.timestamp * 1000);
    if (chain.stream.early) chain.stream.early.push({ bytes, at });
    else {
      this.streamData(chain, bytes, at);
      this.quiet(chain);
    }
  }

  private streamData(chain: Chain, bytes: Uint8Array, at: number): void {
    const stream = chain.stream!;
    if (bytes.byteLength === 0) return;
    stream.bytes += bytes.byteLength;
    const text = stream.decoder.decode(bytes, { stream: true });
    if (stream.keep && !stream.truncated) {
      const room = MAX_BODY_SIZE - stream.kept.length;
      stream.kept += text.slice(0, Math.max(0, room));
      if (text.length > room) stream.truncated = true;
    }
    const part = stream.part;
    part.first ??= at;
    const fits = MAX_STREAM_CHUNK - part.text.length;
    if (text.length <= fits) {
      part.text += text;
      part.size += bytes.byteLength;
    } else {
      const kept = text.slice(0, Math.max(0, fits));
      const keptBytes = Buffer.byteLength(kept);
      part.text += kept;
      part.size += keptBytes;
      part.skipped += Math.max(0, bytes.byteLength - keptBytes);
    }
    const wait = stream.sent + STREAM_BATCH_MS - Date.now();
    if (wait <= 0) this.flushStream(chain);
    else if (!stream.timer) {
      stream.timer = setTimeout(() => this.flushStream(chain), wait);
      stream.timer.unref?.();
    }
  }

  private flushStream(chain: Chain): void {
    const stream = chain.stream;
    if (!stream) return;
    clearTimeout(stream.timer);
    stream.timer = undefined;
    stream.sent = Date.now();
    const { text, size, skipped, first } = stream.part;
    if (text === '' && skipped === 0) return;
    this.emit('network.chunk', { id: chain.id, text, size, ...(skipped > 0 && { skipped }) }, first);
    stream.part = { text: '', size: 0, skipped: 0 };
  }

  private async loadingFinished(params: { requestId: string; timestamp: number; encodedDataLength?: number }): Promise<void> {
    const preflight = this.preflights.get(params.requestId);
    if (preflight) {
      this.preflightEnded(preflight, params.timestamp);
      return;
    }
    const chain = this.chains.get(params.requestId);
    if (!chain || chain.ended) return;
    clearTimeout(chain.streamTimer);
    if (chain.ignored) {
      this.end(chain);
      return;
    }
    if (chain.sse) {
      // The server closed it: the browser connects again.
      this.eventSourceDropped(chain.sse, 0);
      this.end(chain);
      return;
    }
    const response = chain.response;
    if (!response) {
      this.emit('network.error', { id: chain.id, message: 'The browser reported no response', duration: ms(params.timestamp - chain.hops[0]!.start) });
      this.end(chain);
      return;
    }
    const contentType = contentTypeOf(response);
    let body: BodyPreview | undefined;
    if (chain.stream) {
      body = this.streamedBody(chain, contentType);
    } else {
      body = await this.readBody(chain, contentType, params.encodedDataLength);
    }
    if (this.disposed) return;
    this.emit('network.response', {
      id: chain.id,
      status: response.status,
      ...(response.statusText && { statusText: response.statusText }),
      headers: response.headers ?? {},
      ...(body && { body }),
      duration: ms((chain.responseAt ?? params.timestamp) - chain.hops[0]!.start),
    });
    this.emit('network.timing', timingOf(chain, response, params.timestamp));
    this.end(chain);
  }

  private streamedBody(chain: Chain, contentType: string | undefined): BodyPreview {
    const stream = chain.stream!;
    const early = stream.early ?? [];
    stream.early = undefined;
    for (const part of early) this.streamData(chain, part.bytes, part.at);
    const rest = stream.decoder.decode();
    if (rest) {
      stream.part.text += rest;
      if (stream.keep && !stream.truncated) stream.kept += rest.slice(0, Math.max(0, MAX_BODY_SIZE - stream.kept.length));
    }
    this.flushStream(chain);
    if (!stream.keep) return { kind: 'stream', contentType, size: stream.bytes, summary: 'Event stream' };
    return { kind: 'text', text: stream.kept, size: stream.bytes, truncated: stream.truncated, contentType };
  }

  private async readBody(chain: Chain, contentType: string | undefined, encoded: number | undefined): Promise<BodyPreview | undefined> {
    const size = chain.received || encoded;
    const type = chain.type ?? '';
    if (LAZY.has(type)) {
      this.lazy.set(chain.id, { sessionId: chain.sessionId, contentType, size });
      return { kind: 'unknown', contentType, size, summary: 'Not read yet', lazy: true };
    }
    if (BINARY.has(type) || !isTextual(contentType)) return { kind: 'binary', contentType, size, summary: contentType ?? 'Binary' };
    if (size !== undefined && size > MAX_BODY_FETCH) return { kind: 'unknown', contentType, size, summary: 'Too large to capture' };
    if (chain.received === 0 && (chain.response?.status === 204 || chain.response?.status === 304)) return undefined;
    const result = await this.host
      .call<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: chain.id }, chain.sessionId)
      .catch((error: unknown) => {
        debug(`No body for ${chain.hops[0]!.url} in ${this.host.label()}`, error);
        return undefined;
      });
    if (!result) return { kind: 'unknown', contentType, size, summary: 'The browser no longer has it' };
    return responseBody(result, contentType);
  }

  private loadingFailed(params: {
    requestId: string;
    timestamp: number;
    errorText?: string;
    canceled?: boolean;
    blockedReason?: string;
    corsErrorStatus?: { corsError: string; failedParameter?: string };
  }): void {
    const preflight = this.preflights.get(params.requestId);
    if (preflight) {
      this.preflightEnded(preflight, params.timestamp, params.errorText || 'Failed');
      return;
    }
    const chain = this.chains.get(params.requestId);
    if (!chain || chain.ended) return;
    clearTimeout(chain.streamTimer);
    if (chain.ignored) {
      this.end(chain);
      return;
    }
    if (chain.sse) {
      if (params.canceled) this.closeEventSource(chain.sse, true);
      else this.eventSourceDropped(chain.sse, 0);
      this.end(chain);
      return;
    }
    const duration = ms(params.timestamp - chain.hops[0]!.start);
    const response = chain.response;
    chain.wireDue = true;
    this.sync(chain);
    // A subresource answered 204 or 205 ends this way: it got what it asked for.
    if (response && (response.status === 204 || response.status === 205) && !chain.stream) {
      this.emit('network.response', {
        id: chain.id,
        status: response.status,
        ...(response.statusText && { statusText: response.statusText }),
        headers: response.headers ?? {},
        duration: ms((chain.responseAt ?? params.timestamp) - chain.hops[0]!.start),
      });
      this.end(chain);
      return;
    }
    // The answer came and its body stopped: the request keeps what came, marked cut, as the SDK reports it.
    if (response) {
      const contentType = contentTypeOf(response);
      const body = chain.stream ? this.streamedBody(chain, contentType) : undefined;
      this.emit('network.response', {
        id: chain.id,
        status: response.status,
        ...(response.statusText && { statusText: response.statusText }),
        headers: response.headers ?? {},
        ...(body && { body }),
        duration: ms((chain.responseAt ?? params.timestamp) - chain.hops[0]!.start),
        cut: { reason: params.canceled ? 'aborted' : 'failed', ...(params.errorText && { message: params.errorText }), after: duration },
      });
      this.end(chain);
      return;
    }
    this.emit('network.error', { id: chain.id, ...failure(params), duration });
    this.end(chain);
  }

  /** Done with a request; what the browser still owes of its own view may come for a while. */
  private end(chain: Chain): void {
    chain.ended = true;
    this.stopTimers(chain);
    // What was held for an answer that will not come.
    this.sync(chain);
    if (chain.stream) {
      this.flushStream(chain);
      chain.stream = undefined;
    }
    if (this.complete(chain)) {
      this.drop(chain);
      return;
    }
    chain.dropTimer = setTimeout(() => this.drop(chain), EXTRA_WAIT_MS);
    chain.dropTimer.unref?.();
  }

  /** Every hop that has the browser's own view has it. */
  private complete(chain: Chain): boolean {
    if (chain.ignored) return true;
    const wanted = chain.hops.filter(hasExtra).length;
    return chain.requestExtras.length >= wanted && chain.responseExtras.length >= wanted;
  }

  private drop(chain: Chain): void {
    this.stopTimers(chain);
    if (this.chains.get(chain.id) === chain) this.chains.delete(chain.id);
  }

  private stopTimers(chain: Chain): void {
    clearTimeout(chain.streamTimer);
    clearTimeout(chain.dropTimer);
    clearTimeout(chain.wireTimer);
    if (chain.stream) {
      clearTimeout(chain.stream.timer);
      clearTimeout(chain.stream.quiet);
    }
  }

  private preflightStarted(params: RequestWillBeSent): void {
    const target = params.initiator?.requestId;
    if (!target) return;
    const preflight: Preflight = {
      id: params.requestId,
      for: target,
      start: params.timestamp,
      requestHeaders: params.request.headers ?? {},
    };
    const early = this.orphans.get(params.requestId);
    if (early) {
      this.orphans.delete(params.requestId);
      preflight.requestExtra = early.requests[0];
      preflight.responseExtra = early.responses[0];
    }
    this.preflights.set(params.requestId, preflight);
  }

  private preflightEnded(preflight: Preflight, at: number, error?: string): void {
    preflight.ended = { at, ...(error && { error }) };
    if (this.chains.get(preflight.for)?.sent) this.sendPreflight(preflight);
    // Its ExtraInfo may still come; after that it is of no more use.
    preflight.dropTimer = setTimeout(() => this.preflights.delete(preflight.id), EXTRA_WAIT_MS);
    preflight.dropTimer.unref?.();
  }

  private sendPreflight(preflight: Preflight): void {
    const chain = this.chains.get(preflight.for);
    if (!preflight.ended || !chain?.sent || chain.ignored) return;
    preflight.sent = true;
    const response = preflight.response;
    const payload: NetworkPreflightPayload = {
      id: preflight.for,
      ...(preflight.responseExtra?.statusCode !== undefined
        ? { status: preflight.responseExtra.statusCode }
        : response && { status: response.status }),
      ...(response?.statusText && { statusText: response.statusText }),
      requestHeaders: preflight.requestExtra?.headers ?? preflight.requestHeaders,
      ...((preflight.responseExtra?.headers ?? response?.headers) && { responseHeaders: preflight.responseExtra?.headers ?? response?.headers }),
      duration: ms(preflight.ended.at - preflight.start),
      ...(preflight.ended.error && { error: preflight.ended.error }),
    };
    this.emit('network.preflight', payload);
  }

  private eventSourceStarted(chain: Chain, params: RequestWillBeSent): void {
    const url = chain.hops[0]!.url;
    // The browser connects again under a new request: it is the same EventSource to the page.
    const again = [...this.eventSources.values()].find((source) => source.url === url && source.retrying);
    const now = Math.round(chain.clock + params.timestamp * 1000);
    if (again) {
      again.retrying = false;
      chain.sse = again.id;
      chain.entry = again.id;
      chain.sent = true;
      return;
    }
    const site = this.host.site(params.initiator?.stack?.callFrames);
    const source: EventSourceState = { id: chain.id, url, since: now, retrying: false, batch: [], chars: 0, skipped: 0, sent: Number.NEGATIVE_INFINITY };
    this.eventSources.set(chain.id, source);
    chain.sse = chain.id;
    chain.sent = true;
    this.emit('sse.connect', { id: chain.id, url, ...(site !== undefined && { site }) }, now);
  }

  private eventSourceAnswered(chain: Chain, response: CdpResponse, at: number): void {
    const source = this.eventSources.get(chain.sse!);
    if (!source) return;
    const contentType = contentTypeOf(response) ?? '';
    // Anything but a 200 event stream makes the browser give up, without connecting again.
    if (response.status !== 200 || !/^text\/event-stream/i.test(contentType)) {
      this.eventSourceDropped(source.id, 2);
      return;
    }
    const now = Math.round(chain.clock + at * 1000);
    this.emit('sse.open', { id: source.id, duration: Math.max(0, now - source.since) });
  }

  private eventSourceMessage(params: { requestId: string; timestamp: number; eventName?: string; eventId?: string; data?: string }): void {
    const chain = this.chains.get(params.requestId);
    const source = chain?.sse ? this.eventSources.get(chain.sse) : undefined;
    if (!chain || !source) return;
    const event = { event: params.eventName || 'message', data: params.data ?? '', lastEventId: params.eventId ?? '', at: Math.round(chain.clock + params.timestamp * 1000) };
    const size = event.data.length + event.event.length;
    if (source.batch.length > 0 && source.chars + size > MAX_STREAM_CHUNK) source.skipped++;
    else {
      source.batch.push(size > MAX_STREAM_CHUNK ? { ...event, data: event.data.slice(0, MAX_STREAM_CHUNK) } : event);
      source.chars += size;
    }
    const wait = source.sent + STREAM_BATCH_MS - Date.now();
    if (wait <= 0) this.flushEvents(source);
    else if (!source.timer) {
      source.timer = setTimeout(() => this.flushEvents(source), wait);
      source.timer.unref?.();
    }
  }

  private flushEvents(source: EventSourceState): void {
    clearTimeout(source.timer);
    source.timer = undefined;
    source.sent = Date.now();
    if (source.batch.length === 0 && source.skipped === 0) return;
    this.emit('sse.events', { id: source.id, events: source.batch, ...(source.skipped > 0 && { skipped: source.skipped }) });
    source.batch = [];
    source.chars = 0;
    source.skipped = 0;
  }

  private eventSourceDropped(id: string, readyState: 0 | 2): void {
    const source = this.eventSources.get(id);
    if (!source) return;
    this.flushEvents(source);
    this.emit('sse.error', { id, readyState });
    source.since = Date.now();
    source.retrying = readyState === 0;
    if (readyState === 2) this.eventSources.delete(id);
  }

  private closeEventSource(id: string, closed: boolean): void {
    const source = this.eventSources.get(id);
    if (!source) return;
    this.flushEvents(source);
    if (closed) this.emit('sse.close', { id });
    this.eventSources.delete(id);
  }

  private webSocket(method: string, params: { requestId: string; timestamp?: number } & Record<string, any>, sessionId: string, bridged: boolean): void {
    const id = params.requestId;
    if (method === 'Network.webSocketCreated') {
      const url = String(params.url ?? '');
      if (this.host.ignore(url) || this.host.skip?.('WebSocket', bridged)) return;
      const now = Date.now();
      const site = this.host.site(params.initiator?.stack?.callFrames);
      this.sockets.set(id, { id, sessionId, start: now, clock: 0 });
      this.emit('ws.connect', { id, url, ...(site !== undefined && { site }) });
      return;
    }
    const socket = this.sockets.get(id);
    if (!socket) return;
    const at = (timestamp: number | undefined) => (typeof timestamp === 'number' && socket.clock ? Math.round(socket.clock + timestamp * 1000) : Date.now());
    switch (method) {
      case 'Network.webSocketWillSendHandshakeRequest': {
        if (typeof params.wallTime === 'number' && typeof params.timestamp === 'number') {
          socket.clock = params.wallTime * 1000 - params.timestamp * 1000;
          socket.start = at(params.timestamp);
        }
        const headers = params.request?.headers as Record<string, string> | undefined;
        if (headers) this.emit('network.extra', { id, requestHeaders: headers });
        return;
      }
      case 'Network.webSocketHandshakeResponseReceived': {
        const response = params.response as { status: number; headers?: Record<string, string> };
        const headers = response.headers ?? {};
        this.emit('network.extra', { id, responseHeaders: headers, status: response.status });
        if (response.status !== 101) return;
        this.emit('ws.open', {
          id,
          ...(headerValue(headers, 'sec-websocket-protocol') && { protocol: headerValue(headers, 'sec-websocket-protocol') }),
          ...(headerValue(headers, 'sec-websocket-extensions') && { extensions: headerValue(headers, 'sec-websocket-extensions') }),
          duration: Math.max(0, at(params.timestamp) - socket.start),
        });
        return;
      }
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived': {
        const frame = params.response as { opcode: number; payloadData?: string };
        if (frame.opcode !== 1 && frame.opcode !== 2) return;
        const data: BodyPreview =
          frame.opcode === 1
            ? socketText(frame.payloadData ?? '')
            : { kind: 'binary', size: Buffer.from(frame.payloadData ?? '', 'base64').length, summary: 'Binary' };
        this.emit('ws.message', { id, direction: method === 'Network.webSocketFrameSent' ? 'sent' : 'received', data }, at(params.timestamp));
        return;
      }
      case 'Network.webSocketFrameError':
        this.emit('ws.error', { id, message: String(params.errorMessage ?? 'WebSocket error') });
        return;
      case 'Network.webSocketClosed':
        // CDP gives neither the code nor the reason.
        this.emit('ws.close', { id, duration: Math.max(0, at(params.timestamp) - socket.start) });
        this.sockets.delete(id);
        return;
    }
  }
}

function socketText(text: string): BodyPreview {
  const truncated = text.length > MAX_SOCKET_MESSAGE_SIZE;
  return { kind: 'text', text: truncated ? text.slice(0, MAX_SOCKET_MESSAGE_SIZE) : text, size: Buffer.byteLength(text), truncated };
}

function contentTypeOf(response: CdpResponse): string | undefined {
  return headerValue(response.headers ?? {}, 'content-type') || response.mimeType || undefined;
}



function responseWire(id: string, extra: ResponseExtra): NetworkExtraPayload {
  return {
    id,
    ...(extra.headers && { responseHeaders: extra.headers }),
    ...(typeof extra.statusCode === 'number' && { status: extra.statusCode }),
    setCookies: setCookies(extra),
  };
}

function sentCookies(extra: RequestExtra): NetworkCookie[] {
  return (extra.associatedCookies ?? []).map(({ cookie, blockedReasons }) => ({
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain && { domain: cookie.domain }),
    ...(cookie.path && { path: cookie.path }),
    ...(cookie.httpOnly && { httpOnly: true }),
    ...(cookie.secure && { secure: true }),
    ...(cookie.sameSite && { sameSite: cookie.sameSite }),
    ...(blockedReasons && blockedReasons.length > 0 && { blocked: blockedReasons }),
  }));
}

/** The `Set-Cookie` lines of an answer, each stored or refused; the browser joins them with newlines. */
function setCookies(extra: ResponseExtra): NetworkSetCookie[] {
  const value = headerValue(extra.headers ?? {}, 'set-cookie');
  const lines = value ? value.split('\n').filter((line) => line.trim() !== '') : [];
  const blocked = extra.blockedCookies ?? [];
  const out: NetworkSetCookie[] = lines.map((line) => {
    const refused = blocked.find((item) => item.cookieLine === line);
    return { line, ...(cookieName(line) && { name: cookieName(line) }), ...(refused?.blockedReasons?.length && { blocked: refused.blockedReasons }) };
  });
  for (const item of blocked) {
    if (!item.cookieLine || lines.includes(item.cookieLine)) continue;
    out.push({ line: item.cookieLine, ...(cookieName(item.cookieLine) && { name: cookieName(item.cookieLine) }), ...(item.blockedReasons?.length && { blocked: item.blockedReasons }) });
  }
  return out;
}

function cookieName(line: string): string | undefined {
  const pair = line.split(';')[0] ?? '';
  const equals = pair.indexOf('=');
  const name = (equals >= 0 ? pair.slice(0, equals) : '').trim();
  return name || undefined;
}

/** What made a request fail before an answer came, in the words the SDK uses, with Chrome's own reason added. */
function failure(params: {
  errorText?: string;
  canceled?: boolean;
  blockedReason?: string;
  corsErrorStatus?: { corsError: string; failedParameter?: string };
}): Omit<NetworkErrorPayload, 'id' | 'duration'> {
  const netError = params.errorText?.startsWith('net::') ? params.errorText : undefined;
  const base = { ...(netError && { netError }), ...(params.canceled && { aborted: true }) };
  const cors = params.corsErrorStatus;
  if (cors?.corsError) {
    return {
      ...base,
      message: `Blocked by CORS: ${corsReason(cors.corsError, cors.failedParameter || undefined)}`,
      cause: 'cross-origin',
      corsError: cors.corsError,
    };
  }
  switch (params.blockedReason) {
    case undefined:
      return { ...base, message: params.errorText || 'Request failed' };
    case 'csp':
      return { ...base, message: "Blocked by the page's Content-Security-Policy", cause: 'csp', blockedReason: 'csp' };
    case 'mixed-content':
      return { ...base, message: 'Blocked as mixed content: an https page cannot call http', cause: 'mixed-content', blockedReason: 'mixed-content' };
    default:
      return { ...base, message: `Blocked by the browser: ${humanize(params.blockedReason)}`, blockedReason: params.blockedReason };
  }
}

/** Chrome's timing of the last request of a chain, in the steps the SDK reports from Resource Timing. */
function timingOf(chain: Chain, response: CdpResponse, finishedAt: number): NetworkTimingPayload {
  const last = chain.hops.at(-1)!;
  const total = ms(finishedAt - chain.hops[0]!.start);
  const cached = response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache || last.cached;
  const base = { id: chain.id, total, ...(response.protocol && { protocol: response.protocol }), ...(cached && { cached: true }) };
  const t = response.timing;
  if (!t || cached) return base;
  const span = (start: number, end: number) => (start >= 0 && end >= start ? round(end - start) : undefined);
  const firstStep = [t.dnsStart, t.connectStart, t.sendStart].find((value) => value >= 0) ?? 0;
  const headersAt = t.receiveHeadersStart !== undefined && t.receiveHeadersStart > 0 ? t.receiveHeadersStart : t.receiveHeadersEnd;
  const dns = span(t.dnsStart, t.dnsEnd);
  const connect = span(t.connectStart, t.connectEnd);
  const tls = span(t.sslStart, t.sslEnd);
  const sent = span(t.sendStart, t.sendEnd);
  const waiting = span(t.sendEnd, headersAt);
  return {
    ...base,
    queued: round(Math.max(0, (t.requestTime - last.start) * 1000 + firstStep)),
    ...(dns !== undefined && { dns }),
    ...(connect !== undefined && { connect }),
    ...(tls !== undefined && { tls }),
    ...(sent !== undefined && { sent }),
    ...(waiting !== undefined && { waiting }),
    download: round(Math.max(0, (finishedAt - t.requestTime) * 1000 - t.receiveHeadersEnd)),
  };
}

/** A multipart body as the SDK shows a FormData: a line per field, files by name. */
export function formBody(text: string, contentType: string): BodyPreview {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const marker = boundary ? `--${(boundary[1] ?? boundary[2])!.trim()}` : undefined;
  if (!marker) return textBody(text, contentType);
  const lines: string[] = [];
  let emptyFiles = false;
  for (const part of text.split(marker).slice(1)) {
    if (part.startsWith('--')) break;
    const split = part.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const head = part.slice(0, split);
    const value = part.slice(split + 4).replace(/\r\n$/, '');
    const name = /name="([^"]*)"/i.exec(head)?.[1] ?? '';
    const file = /filename="([^"]*)"/i.exec(head)?.[1];
    if (file === undefined) {
      lines.push(`${name}=${value}`);
      continue;
    }
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim();
    // A file picked from disk comes without its content: its size is not known.
    if (value === '') emptyFiles = true;
    lines.push(`${name}=[file ${file || 'blob'}${type ? `, ${type}` : ''}${value === '' ? '' : `, ${Buffer.byteLength(value)} B`}]`);
  }
  const preview = textBody(lines.join('\n'), 'multipart/form-data');
  return {
    ...preview,
    kind: 'form',
    size: Buffer.byteLength(text),
    ...(emptyFiles && { summary: 'The browser does not show the content of files picked from disk' }),
  };
}

function ms(seconds: number): number {
  return Math.max(0, Math.round(seconds * 1000));
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
