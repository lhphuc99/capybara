import type {
  BodyPreview,
  CapybaraEvent,
  CodeSiteMappedPayload,
  LogPayload,
  NetworkCookie,
  NetworkCut,
  NetworkErrorPayload,
  NetworkHop,
  NetworkInitiator,
  NetworkMockPayload,
  NetworkPreflightPayload,
  NetworkResource,
  NetworkServerPayload,
  NetworkSetCookie,
  NetworkTimingPayload,
  RequestHandler,
  ThreadInfo,
} from './index.js';
import { MAX_CALL_SITES, MAX_STREAM_EVENTS } from './limits.js';
import { operationOf, type Operation } from './operation.js';
import { applyPerfEvent, emptyPerfSlice, type PerfLimits, type PerfSlice } from './perf-model.js';
import { finishLines, newSseState, parseLines, parseSse, streamFormat, type SseState, type StreamEvent, type StreamFormat } from './sse.js';
import { applyStateEvent, emptyStateSlice, type StateLimits, type StateSlice } from './state-model.js';

// What a session's events add up to, as the UI shows it and `capybara mcp` reports it.

export interface LogEntry extends LogPayload {
  seq: number;
  ts: number;
  /** The worker that logged it: a key of `SessionModel.threads`. */
  thread?: string;
}

export interface NetworkEntry {
  id: string;
  seq: number;
  ts: number;
  initiator: NetworkInitiator | 'websocket';
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody?: BodyPreview;
  /** The GraphQL or JSON-RPC operation the request runs, read from its URL and body. */
  operation?: Operation;
  /** `open` is only used by WebSockets and EventSources. */
  state: 'pending' | 'open' | 'done' | 'failed';
  /** Still pending, with its response headers in and its body arriving. */
  streaming?: true;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: BodyPreview;
  /** For WebSockets, how long the connection lasted. */
  duration?: number;
  /** An XHR's time to its response headers; for other requests `duration` is that. */
  headersAt?: number;
  error?: string;
  /** What the app could tell about why the request failed, and what Chrome said for a page read through it. */
  failure?: Pick<NetworkErrorPayload, 'cause' | 'credentials' | 'aborted' | 'timeout' | 'corsError' | 'blockedReason' | 'netError'>;
  /** How long each step took, when the app or Chrome reported it. */
  timing?: Omit<NetworkTimingPayload, 'id'>;
  socket?: SocketInfo;
  /** A body that came in parts, and an EventSource's events: what came, as it came. */
  stream?: StreamInfo;
  /** The body stopped before its end, after the headers came. */
  cut?: NetworkCut;
  /** sendBeacon: no response comes. */
  oneWay?: true;
  /** What sendBeacon returned. */
  queued?: boolean;
  keepalive?: true;
  /** Seen only through a component's events: no headers or body. */
  observed?: 'events';
  /** Loaded, its status not known. */
  loaded?: true;
  /** Where in the app's code it was made: a key of `SessionModel.sites`. */
  site?: number;
  /** What the browser loads it as; pages read through Chrome. */
  resource?: NetworkResource;
  /** The browser's priority for it. */
  priority?: string;
  /** Redirects before the last answer, in order. */
  redirects?: NetworkHop[];
  /** The preflight before it, when the browser sent one and said so. */
  preflight?: Omit<NetworkPreflightPayload, 'id'>;
  /** The headers as they went over the wire and came back, as the browser told; the page's own view is in `requestHeaders`. */
  wireRequestHeaders?: Record<string, string>;
  wireResponseHeaders?: Record<string, string>;
  /** The status the server sent, when the browser told: of an answer CORS kept from the page, or a 304. */
  wireStatus?: number;
  /** The cookies the browser sent with it or held back, with why. */
  cookies?: NetworkCookie[];
  /** The `Set-Cookie` of its answer, stored or refused, with why. */
  setCookies?: NetworkSetCookie[];
  /** The browser slowed it down as Capybara asked. */
  throttled?: true;
  /** A mock rule changed what the app got, or could not. */
  mock?: Omit<NetworkMockPayload, 'id'>;
  /** A server's: a request it was asked. */
  incoming?: true;
  /** A server's: the incoming request it made this one for. */
  during?: string;
  linkId?: string;
  /** Asked for with the cookies of another origin. */
  credentials?: 'include';
  /** Capybara had the app make it, from the request `of` when it was one. */
  resent?: { of?: string };
  /** The worker that made it: a key of `SessionModel.threads`. */
  thread?: string;
  /** What in the server answered it. */
  handler?: RequestHandler;
  cache?: NetworkServerPayload['cache'];
}

/** A place in the app's code that logged or made requests, as the session's events tell it. */
export interface SiteInfo {
  id: number;
  /** As the engine wrote it; empty when only the server's mapping of it is still kept. */
  stack: string;
  /** Once the server has mapped it. */
  mapped?: CodeSiteMappedPayload;
}

export interface StreamInfo {
  format: StreamFormat;
  /** The newest events, lines or parts. */
  events: StreamEvent[];
  /** Oldest events dropped to bound memory. */
  dropped: number;
  /** Events in all, those dropped and those the SDK left out included. */
  received: number;
  /** Bytes of the body that came. */
  bytes: number;
  /** Bytes the SDK left out, past what one part carries. */
  skippedBytes?: number;
  /** EventSource events the SDK left out. */
  skippedEvents?: number;
  lastEventId?: string;
  /** EventSource: times the browser connected again after an error. */
  reconnects?: number;
  /** Where the parser of the body is; not for showing. */
  parser?: SseState | { line: string };
}

export interface SocketMessage {
  seq: number;
  ts: number;
  direction: 'sent' | 'received';
  data: BodyPreview;
}

export interface SocketInfo {
  protocols?: string[];
  protocol?: string;
  extensions?: string;
  /** Already open when first seen, so earlier messages are missing. */
  existing?: boolean;
  handshake?: number;
  messages: SocketMessage[];
  /** Oldest messages dropped to bound memory. */
  dropped: number;
  sent: number;
  received: number;
  bytes: number;
  closeCode?: number;
  closeReason?: string;
  wasClean?: boolean;
}

export interface SessionModel {
  /** Events at or below it were applied already, and are skipped. */
  lastSeq: number;
  logs: LogEntry[];
  network: NetworkEntry[];
  /** Bumped per storage adapter whenever the app reports a write. */
  storageVersions: Record<string, number>;
  state: StateSlice;
  perf: PerfSlice;
  /** Call sites by id, oldest first. Not to be changed in place: each update that adds to it copies it. */
  sites: Map<number, SiteInfo>;
  /** The page's workers, oldest first. */
  threads: Record<string, ThreadView>;
}

/** A worker of the page that Capybara reads. */
export interface ThreadView extends ThreadInfo {
  started: number;
  ended?: number;
}

/** How much is kept, oldest dropped first: the UI's defaults bound its memory. */
export interface SessionLimits extends StateLimits, PerfLimits {
  logs?: number;
  requests?: number;
  socketMessages?: number;
  streamEvents?: number;
  sites?: number;
}

export const MAX_LOGS = 10_000;
export const MAX_REQUESTS = 5_000;
export const MAX_SOCKET_MESSAGES = 2_000;
/** The SDK keeps fewer at a time, but gives a new id to a site it forgot and meets again: older logs keep their own. */
export const MAX_SITES = 2 * MAX_CALL_SITES;

export function emptySessionModel(): SessionModel {
  return { lastSeq: 0, logs: [], network: [], storageVersions: {}, state: emptyStateSlice(), perf: emptyPerfSlice(), sites: new Map(), threads: {} };
}

/** The call site a log or request came from, as far as the session's events tell it. */
export function callSiteOf(model: Pick<SessionModel, 'sites'>, entry: { site?: number }): SiteInfo | undefined {
  return typeof entry.site === 'number' ? model.sites.get(entry.site) : undefined;
}

/** Returns `model` with `events` applied; `model` itself is left as it was, and each list is copied once per call. */
export function applySessionEvents<T extends SessionModel>(model: T, events: CapybaraEvent[], limits: SessionLimits = {}): T {
  let { logs, network, storageVersions, lastSeq, state: stateSlice, perf: perfSlice, sites, threads } = model;
  const maxSocketMessages = limits.socketMessages ?? MAX_SOCKET_MESSAGES;
  const maxStreamEvents = limits.streamEvents ?? MAX_STREAM_EVENTS;
  const stateOwned = new WeakSet<object>();
  const perfOwned = new WeakSet<object>();
  let logsCopied = false;
  let networkCopied = false;
  let versionsCopied = false;
  let sitesCopied = false;
  const editableSites = () => {
    if (!sitesCopied) {
      sites = new Map(sites);
      sitesCopied = true;
    }
    return sites;
  };
  const editableNetwork = () => {
    if (!networkCopied) {
      network = network.slice();
      networkCopied = true;
    }
    return network;
  };
  // Busy sockets send many messages per batch: look each one up once and copy its message list once.
  const located = new Map<string, number>();
  const locate = (id: string) => {
    const cached = located.get(id);
    if (cached !== undefined && network[cached]?.id === id) return cached;
    const index = findRequest(network, id);
    if (index >= 0) located.set(id, index);
    return index;
  };
  const ownedSockets = new Set<string>();
  const editableSocket = (index: number): NetworkEntry & { socket: SocketInfo } => {
    const list = editableNetwork();
    const entry = list[index]!;
    if (!ownedSockets.has(entry.id)) {
      list[index] = { ...entry, socket: { ...entry.socket!, messages: entry.socket!.messages.slice() } };
      ownedSockets.add(entry.id);
    }
    return list[index] as NetworkEntry & { socket: SocketInfo };
  };
  const ownedStreams = new Set<string>();
  /** The entry at `index` with a stream of its own to change, started from its content type when it has none. */
  const editableStream = (index: number): NetworkEntry & { stream: StreamInfo } => {
    const list = editableNetwork();
    const entry = list[index]!;
    if (!ownedStreams.has(entry.id)) {
      const format = entry.stream?.format ?? (entry.initiator === 'eventsource' ? 'sse' : streamFormat(contentTypeOf(entry.responseHeaders)));
      const stream: StreamInfo = entry.stream
        ? { ...entry.stream, events: entry.stream.events.slice(), ...(entry.stream.parser && { parser: copyParser(entry.stream.parser) }) }
        : { format, events: [], dropped: 0, received: 0, bytes: 0 };
      list[index] = { ...entry, stream };
      ownedStreams.add(entry.id);
    }
    return list[index] as NetworkEntry & { stream: StreamInfo };
  };
  const addStreamEvents = (stream: StreamInfo, added: StreamEvent[]) => {
    if (added.length === 0) return;
    stream.events.push(...added);
    stream.received += added.length;
    if (stream.events.length > maxStreamEvents) {
      const extra = stream.events.length - maxStreamEvents;
      stream.events.splice(0, extra);
      stream.dropped += extra;
    }
  };

  for (const event of events) {
    if (event.seq <= lastSeq) continue;
    lastSeq = event.seq;
    switch (event.kind) {
      case 'log':
        if (!logsCopied) {
          logs = logs.slice();
          logsCopied = true;
        }
        logs.push({ seq: event.seq, ts: event.ts, ...event.payload, ...(event.thread && { thread: event.thread }) });
        break;
      case 'network.request': {
        const p = event.payload;
        const operation = operationOf({ method: p.method, url: p.url, requestBody: p.body });
        editableNetwork().push({
          id: p.id,
          seq: event.seq,
          ts: event.ts,
          initiator: p.initiator,
          method: p.method,
          url: p.url,
          requestHeaders: p.headers,
          requestBody: p.body,
          ...(operation && { operation }),
          // Nothing follows a request the app sends one way.
          state: p.oneWay ? 'done' : 'pending',
          ...(p.oneWay && { oneWay: true as const }),
          ...(p.queued !== undefined && { queued: p.queued }),
          ...(p.keepalive && { keepalive: true as const }),
          ...(p.observed && { observed: p.observed }),
          ...(typeof p.site === 'number' && { site: p.site }),
          ...(p.resource && { resource: p.resource }),
          ...(p.priority && { priority: p.priority }),
          ...(event.thread && { thread: event.thread }),
          ...(p.incoming && { incoming: true as const }),
          ...(p.during && { during: p.during }),
          ...(p.linkId && { linkId: p.linkId }),
          ...(p.credentials && { credentials: p.credentials }),
          ...(p.resent && { resent: p.resent }),
        });
        break;
      }
      case 'network.redirect': {
        const p = event.payload;
        const index = findRequest(network, p.id);
        if (index < 0 || !p.hop) break;
        const list = editableNetwork();
        // What the browser told of the request so far was of this hop, which the hop now carries.
        const { wireRequestHeaders: _sent, wireResponseHeaders: _received, wireStatus: _status, cookies: _cookies, setCookies: _set, ...entry } = list[index]!;
        list[index] = { ...entry, redirects: [...(entry.redirects ?? []), p.hop] };
        break;
      }
      case 'network.server': {
        const { id, ...told } = event.payload;
        const index = findRequest(network, id);
        if (index < 0) break;
        const list = editableNetwork();
        list[index] = { ...list[index]!, ...told };
        break;
      }
      case 'network.mock': {
        const { id, ...mock } = event.payload;
        const index = findRequest(network, id);
        if (index < 0) break;
        const list = editableNetwork();
        list[index] = { ...list[index]!, mock };
        break;
      }
      case 'network.preflight': {
        const { id, ...preflight } = event.payload;
        const index = findRequest(network, id);
        if (index < 0) break;
        const list = editableNetwork();
        list[index] = { ...list[index]!, preflight };
        break;
      }
      case 'network.extra': {
        const { id, hop, requestHeaders, responseHeaders, status, cookies, setCookies, throttled } = event.payload;
        const index = findRequest(network, id);
        if (index < 0) break;
        const list = editableNetwork();
        const entry = list[index]!;
        if (typeof hop === 'number') {
          const redirects = entry.redirects?.slice();
          const target = redirects?.[hop];
          if (!redirects || !target) break;
          redirects[hop] = {
            ...target,
            ...(requestHeaders && { requestHeaders }),
            ...(responseHeaders && { responseHeaders }),
            ...(cookies && { cookies }),
            ...(setCookies && { setCookies }),
          };
          list[index] = { ...entry, redirects };
        } else {
          list[index] = {
            ...entry,
            ...(requestHeaders && { wireRequestHeaders: requestHeaders }),
            ...(responseHeaders && { wireResponseHeaders: responseHeaders }),
            ...(typeof status === 'number' && { wireStatus: status }),
            ...(cookies && { cookies }),
            ...(setCookies && { setCookies }),
            ...(throttled === true && { throttled: true as const }),
          };
        }
        break;
      }
      case 'network.response': {
        const p = event.payload;
        const index = findRequest(network, p.id);
        // The request may have been trimmed from the server's buffer; a lone response says little.
        if (index < 0) break;
        const list = editableNetwork();
        const { streaming: _, ...entry } = list[index]!;
        list[index] = {
          ...entry,
          state: p.streaming ? 'pending' : 'done',
          ...(p.streaming && { streaming: true }),
          status: p.status,
          statusText: p.statusText,
          responseHeaders: p.headers,
          responseBody: p.body,
          duration: p.duration,
          ...(p.headersAt !== undefined && { headersAt: p.headersAt }),
          ...(p.cut && { cut: p.cut }),
          ...(p.initiator && { initiator: p.initiator }),
          ...(p.loaded && { loaded: true as const }),
        };
        // A last line without a newline still counts once the body is in.
        if (!p.streaming && entry.stream?.format === 'ndjson' && entry.stream.parser) {
          const { stream } = editableStream(index);
          addStreamEvents(stream, finishLines(stream.parser as { line: string }, event.ts));
          delete stream.parser;
        }
        break;
      }
      case 'network.chunk': {
        const p = event.payload;
        const index = locate(p.id);
        if (index < 0 || typeof p.text !== 'string') break;
        const { stream } = editableStream(index);
        stream.bytes += p.size ?? 0;
        if (p.skipped) stream.skippedBytes = (stream.skippedBytes ?? 0) + p.skipped;
        if (stream.format === 'sse') {
          const parser = (stream.parser ??= newSseState()) as SseState;
          addStreamEvents(stream, parseSse(parser, p.text, event.ts));
          if (parser.hasId) stream.lastEventId = parser.id;
        } else if (stream.format === 'ndjson') {
          addStreamEvents(stream, parseLines((stream.parser ??= { line: '' }) as { line: string }, p.text, event.ts));
        } else if (p.text !== '') {
          addStreamEvents(stream, [{ ts: event.ts, data: p.text }]);
        }
        break;
      }
      case 'sse.connect': {
        const p = event.payload;
        editableNetwork().push({
          id: p.id,
          seq: event.seq,
          ts: event.ts,
          initiator: 'eventsource',
          method: 'GET',
          url: p.url,
          requestHeaders: {},
          state: 'pending',
          stream: { format: 'sse', events: [], dropped: 0, received: 0, bytes: 0 },
          ...(typeof p.site === 'number' && { site: p.site }),
        });
        ownedStreams.add(p.id);
        break;
      }
      case 'sse.open': {
        const index = locate(event.payload.id);
        if (index < 0 || network[index]!.initiator !== 'eventsource') break;
        const entry = editableStream(index);
        entry.state = 'open';
        delete entry.error;
        entry.duration = event.payload.duration;
        break;
      }
      case 'sse.events': {
        const p = event.payload;
        const index = locate(p.id);
        if (index < 0 || network[index]!.initiator !== 'eventsource' || !Array.isArray(p.events)) break;
        const { stream } = editableStream(index);
        addStreamEvents(
          stream,
          p.events.map((item) => ({
            ts: item.at,
            ...(item.event && item.event !== 'message' && { event: item.event }),
            data: item.data,
            ...(item.lastEventId && { id: item.lastEventId }),
          })),
        );
        const last = p.events.at(-1);
        if (last?.lastEventId) stream.lastEventId = last.lastEventId;
        if (p.skipped) {
          stream.skippedEvents = (stream.skippedEvents ?? 0) + p.skipped;
          stream.received += p.skipped;
        }
        break;
      }
      case 'sse.error': {
        const index = locate(event.payload.id);
        if (index < 0 || network[index]!.initiator !== 'eventsource') break;
        const entry = editableStream(index);
        if (event.payload.readyState === 2) {
          entry.state = 'failed';
          entry.error = 'The browser gave up on it';
        } else {
          entry.state = 'pending';
          entry.stream.reconnects = (entry.stream.reconnects ?? 0) + 1;
        }
        break;
      }
      case 'sse.close': {
        const index = locate(event.payload.id);
        if (index < 0 || network[index]!.initiator !== 'eventsource') break;
        const entry = editableStream(index);
        if (entry.state !== 'failed') entry.state = 'done';
        break;
      }
      case 'network.error': {
        const p = event.payload;
        const index = findRequest(network, p.id);
        if (index < 0) break;
        const list = editableNetwork();
        list[index] = {
          ...list[index]!,
          state: 'failed',
          error: p.message,
          duration: p.duration,
          failure: {
            cause: p.cause,
            credentials: p.credentials,
            aborted: p.aborted,
            timeout: p.timeout,
            ...(p.corsError && { corsError: p.corsError }),
            ...(p.blockedReason && { blockedReason: p.blockedReason }),
            ...(p.netError && { netError: p.netError }),
          },
          ...(p.status !== undefined && { status: p.status }),
          ...(p.headers && { responseHeaders: p.headers }),
        };
        break;
      }
      case 'network.timing': {
        const { id, ...timing } = event.payload;
        const index = findRequest(network, id);
        if (index < 0) break;
        const list = editableNetwork();
        list[index] = { ...list[index]!, timing };
        break;
      }
      case 'thread.start': {
        const { id, name, url } = event.payload;
        threads = { ...threads, [id]: { id, name, url, started: event.ts } };
        break;
      }
      case 'thread.end': {
        const thread = threads[event.payload.id];
        if (thread) threads = { ...threads, [thread.id]: { ...thread, ended: event.ts } };
        break;
      }
      case 'ws.connect': {
        const p = event.payload;
        editableNetwork().push({
          id: p.id,
          seq: event.seq,
          ts: event.ts,
          ...(event.thread && { thread: event.thread }),
          initiator: 'websocket',
          method: 'WS',
          url: p.url,
          requestHeaders: {},
          state: 'pending',
          socket: { protocols: p.protocols, existing: p.existing, messages: [], dropped: 0, sent: 0, received: 0, bytes: 0 },
          ...(typeof p.site === 'number' && { site: p.site }),
        });
        ownedSockets.add(p.id);
        break;
      }
      case 'ws.open': {
        const p = event.payload;
        const index = locate(p.id);
        if (index < 0 || !network[index]!.socket) break;
        const entry = editableSocket(index);
        entry.state = 'open';
        entry.status = 101;
        entry.statusText = 'Switching Protocols';
        entry.socket.protocol = p.protocol;
        entry.socket.extensions = p.extensions;
        entry.socket.handshake = p.duration;
        break;
      }
      case 'ws.message': {
        const p = event.payload;
        const index = locate(p.id);
        if (index < 0 || !network[index]!.socket) break;
        const { socket } = editableSocket(index);
        socket.messages.push({ seq: event.seq, ts: event.ts, direction: p.direction, data: p.data });
        if (p.direction === 'sent') socket.sent++;
        else socket.received++;
        socket.bytes += p.data.size ?? 0;
        if (socket.messages.length > maxSocketMessages) {
          const extra = socket.messages.length - maxSocketMessages;
          socket.messages.splice(0, extra);
          socket.dropped += extra;
        }
        break;
      }
      case 'ws.error': {
        const index = locate(event.payload.id);
        if (index < 0 || !network[index]!.socket) break;
        editableSocket(index).error = event.payload.message;
        break;
      }
      case 'ws.close': {
        const p = event.payload;
        const index = locate(p.id);
        if (index < 0 || !network[index]!.socket) break;
        const entry = editableSocket(index);
        // 1006 means the connection dropped without a close frame.
        entry.state = entry.state === 'open' && p.code !== 1006 && !entry.error ? 'done' : 'failed';
        entry.duration = p.duration;
        entry.socket.closeCode = p.code;
        entry.socket.closeReason = p.reason;
        entry.socket.wasClean = p.wasClean;
        if (entry.state === 'failed' && !entry.error) entry.error = p.reason || `Closed with code ${p.code ?? 'unknown'}`;
        break;
      }
      case 'code.site': {
        const p = event.payload;
        if (typeof p?.id !== 'number' || typeof p.stack !== 'string') break;
        const known = sites.get(p.id);
        editableSites().set(p.id, { id: p.id, stack: p.stack, ...(known?.mapped && { mapped: known.mapped }) });
        break;
      }
      case 'code.site.mapped': {
        const p = event.payload;
        if (typeof p?.id !== 'number' || !Array.isArray(p.frames)) break;
        editableSites().set(p.id, { id: p.id, stack: sites.get(p.id)?.stack ?? '', mapped: p });
        break;
      }
      case 'storage.change':
        if (!versionsCopied) {
          storageVersions = { ...storageVersions };
          versionsCopied = true;
        }
        storageVersions[event.payload.adapter] = (storageVersions[event.payload.adapter] ?? 0) + 1;
        break;
      case 'state.store':
      case 'state.change':
      case 'state.entries':
        stateSlice = applyStateEvent(stateSlice, event, stateOwned, limits);
        break;
      case 'perf.env':
      case 'perf.navigation':
      case 'perf.metric':
      case 'perf.interaction':
      case 'perf.shift':
      case 'perf.frame':
      case 'perf.resources':
      case 'perf.timing':
      case 'perf.task':
      case 'perf.recording':
      case 'perf.render':
      case 'perf.samples':
      case 'perf.profile':
      case 'perf.page':
      case 'perf.presses':
        perfSlice = applyPerfEvent(perfSlice, event, perfOwned, limits);
        break;
    }
  }

  const maxLogs = limits.logs ?? MAX_LOGS;
  const maxRequests = limits.requests ?? MAX_REQUESTS;
  const maxSites = limits.sites ?? MAX_SITES;
  if (logs.length > maxLogs) logs = logs.slice(-maxLogs);
  if (network.length > maxRequests) network = network.slice(-maxRequests);
  if (sites.size > maxSites) {
    const list = editableSites();
    for (const id of list.keys()) {
      if (list.size <= maxSites) break;
      list.delete(id);
    }
  }
  return { ...model, logs, network, storageVersions, lastSeq, state: stateSlice, perf: perfSlice, sites, threads };
}

function contentTypeOf(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() === 'content-type') return value;
  return undefined;
}

function copyParser(parser: SseState | { line: string }): SseState | { line: string } {
  return 'data' in parser ? { ...parser, data: parser.data.slice() } : { ...parser };
}

/** Responses usually belong to recent requests, so search from the end. */
function findRequest(network: NetworkEntry[], id: string): number {
  for (let i = network.length - 1; i >= 0; i--) if (network[i]!.id === id) return i;
  return -1;
}
