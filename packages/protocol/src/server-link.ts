import type { NetworkRequestPayload, SessionInfo, SessionMeta } from './index.js';
import type { LogEntry, NetworkEntry, SessionModel } from './session-model.js';
import { formatLogMessage } from './values.js';

// What a server did to answer a request of a page: two sessions of Capybara, the page's and the server's, put together.

/** The metric of `Server-Timing` by which a server's SDK gives an answer the id it recorded the request under. */
export const SERVER_LINK_METRIC = 'capy';

/** A server's session, and what it recorded. */
export type ServerSession = Pick<SessionModel, 'logs' | 'network'> & { meta: Pick<SessionMeta, 'info'> };

export interface ServerWork {
  at: number;
  log?: LogEntry;
  request?: NetworkEntry;
}

export interface ServerSide {
  /** The server's session. */
  session: string;
  /** The request as the server was asked it. */
  incoming: NetworkEntry;
  /** What it logged and asked others for it, oldest first. */
  work: ServerWork[];
  /** Told by address and time alone: most likely the same request, not surely. */
  approximate?: true;
}

const isServer = (info: Pick<SessionInfo, 'platform'>) => info.platform === 'node';

/** The servers among the sessions, the newest first. */
export function serverSessions<T extends { meta: Pick<SessionMeta, 'info'> }>(sessions: Iterable<T>): T[] {
  return [...sessions].filter(({ meta }) => isServer(meta.info)).sort((a, b) => b.meta.info.startedAt - a.meta.info.startedAt);
}

/** Whether `server` was asked at the address the page is from. */
export function serves(server: Pick<SessionInfo, 'platform' | 'serves'>, page: Pick<SessionInfo, 'platform' | 'url'>): boolean {
  if (!isServer(server) || isServer(page)) return false;
  const origin = originOf(page.url);
  return origin !== undefined && server.serves?.includes(origin) === true;
}

const ORIGIN = /^[a-z][\w+.-]*:\/\/[^/?#]+/i;
const originOf = (url: string | undefined) => (url === undefined ? undefined : ORIGIN.exec(url)?.[0].toLowerCase());
const pathOf = (url: string) => url.replace(ORIGIN, '').split('#')[0] || '/';

/** One of Server-Timing's metrics holds it; of several, the last is the server the page asked, which others are behind. */
export function serverTimingId(headers: Record<string, string> | undefined): string | undefined {
  const value = header(headers, 'server-timing');
  return value === undefined ? undefined : [...value.matchAll(/(?:^|,)\s*capy\s*;\s*desc="?([\w-]+)/g)].at(-1)?.[1];
}

function header(headers: Record<string, string> | undefined, name: string): string | undefined {
  for (const key in headers) if (key.toLowerCase() === name) return headers[key];
  return undefined;
}

interface Index {
  asked: Map<string, NetworkEntry>;
  made: Map<string, NetworkEntry[]>;
}

// Both lists are made anew with each event, so what is read off one holds for as long as it does.
const requestsOf = new WeakMap<readonly NetworkEntry[], Index>();
const logsOf = new WeakMap<readonly LogEntry[], Map<string, LogEntry[]>>();

function indexOf(network: readonly NetworkEntry[]): Index {
  let index = requestsOf.get(network);
  if (!index) {
    index = { asked: new Map(), made: new Map() };
    for (const entry of network) {
      if (entry.incoming) index.asked.set(entry.id, entry);
      if (entry.during) push(index.made, entry.during, entry);
    }
    requestsOf.set(network, index);
  }
  return index;
}

function logsDuring(logs: readonly LogEntry[], id: string): LogEntry[] {
  let index = logsOf.get(logs);
  if (!index) {
    index = new Map();
    for (const entry of logs) if (entry.during) push(index, entry.during, entry);
    logsOf.set(logs, index);
  }
  return index.get(id) ?? [];
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** What the server did for a request it was asked, by the id it recorded it under. */
export function serverWork(server: Pick<SessionModel, 'logs' | 'network'>, id: string): ServerWork[] {
  const work: ServerWork[] = [
    ...logsDuring(server.logs, id).map((log) => ({ at: log.ts, log })),
    ...(indexOf(server.network).made.get(id) ?? []).map((request) => ({ at: request.ts, request })),
  ];
  return work.sort((a, b) => a.at - b.at || (a.log ?? a.request)!.seq - (b.log ?? b.request)!.seq);
}

const sideOf = (server: ServerSession, incoming: NetworkEntry, approximate = false): ServerSide => ({
  session: server.meta.info.id,
  incoming,
  work: serverWork(server, incoming.id),
  ...(approximate && { approximate: true as const }),
});

function asked(servers: readonly ServerSession[], id: string): ServerSide | undefined {
  for (const server of servers) {
    const incoming = indexOf(server.network).asked.get(id);
    if (incoming) return sideOf(server, incoming);
  }
  return undefined;
}

/** A request a server was asked, with what it did for it, in the server's own session. */
export function ownServerSide(entry: NetworkEntry, server: ServerSession): ServerSide | undefined {
  return entry.incoming ? sideOf(server, entry) : undefined;
}

/** How much later than the page's clock a request may reach its server, or earlier, as both round. */
const SLACK_MS = 50;

/**
 * What a server did to answer a request, of a page or of another server: found by the id in the answer, by the one
 * Next.js gives the request, or, for a server that says neither, by address and time if only one request fits.
 */
export function serverSide(entry: NetworkEntry, servers: readonly ServerSession[]): ServerSide | undefined {
  if (servers.length === 0 || entry.incoming || entry.socket) return undefined;
  const id = serverTimingId(entry.wireResponseHeaders) ?? serverTimingId(entry.responseHeaders);
  if (id !== undefined) return asked(servers, id);
  const linkId = header(entry.wireRequestHeaders, 'x-nextjs-request-id') ?? header(entry.requestHeaders, 'x-nextjs-request-id');
  const wait = entry.headersAt ?? entry.duration;
  return matching(servers, entry, (one) => (linkId !== undefined && one.linkId !== undefined ? one.linkId === linkId : undefined), wait === undefined ? Number.POSITIVE_INFINITY : entry.ts + wait);
}

/** The same for a page load, by the id its document came with. */
export function serverSideOfNavigation(navigation: { serverId?: string }, servers: readonly ServerSession[]): ServerSide | undefined {
  return navigation.serverId === undefined ? undefined : asked(servers, navigation.serverId);
}

/** `linked`: whether the two are surely the same or surely not; undefined when neither says. */
function matching(servers: readonly ServerSession[], request: Pick<NetworkRequestPayload, 'method' | 'url'> & { ts: number }, linked: (incoming: NetworkEntry) => boolean | undefined, until: number): ServerSide | undefined {
  const origin = originOf(request.url);
  if (origin === undefined) return undefined;
  const found: ServerSide[] = [];
  for (const server of servers) {
    if (!server.meta.info.serves?.includes(origin)) continue;
    for (const incoming of indexOf(server.network).asked.values()) {
      if (incoming.method !== request.method || pathOf(incoming.url) !== pathOf(request.url)) continue;
      const sure = linked(incoming);
      if (sure) return sideOf(server, incoming);
      if (sure === undefined && incoming.ts >= request.ts - SLACK_MS && incoming.ts <= until + SLACK_MS) found.push(sideOf(server, incoming, true));
    }
  }
  return found.length === 1 ? found[0] : undefined;
}

/** React repeats a server's log in the page once the page reads what the server rendered. */
const REPLAY_MS = 10_000;

/** As React repeats it: what was undefined in an object is gone. */
const repeated = (log: LogEntry) => formatLogMessage(log.args).replace(/(?:, )?[\w$]+: undefined/g, '').replace(/\{, /g, '{');

/** The log a server wrote that React repeated in the page. */
export function originalOf(replayed: LogEntry, servers: readonly ServerSession[]): { session: string; log: LogEntry } | undefined {
  if (replayed.env === undefined) return undefined;
  const text = repeated(replayed);
  let best: { session: string; log: LogEntry; distance: number } | undefined;
  for (const server of servers) {
    for (const log of server.logs) {
      const distance = Math.abs(replayed.ts - log.ts);
      if (log.level !== replayed.level || distance > REPLAY_MS || (best && distance >= best.distance)) continue;
      if (repeated(log) === text) best = { session: server.meta.info.id, log, distance };
    }
  }
  return best && { session: best.session, log: best.log };
}

/** What answered a request a server was asked: `page /cart`, `action reserve`. */
export function handlerLabel(entry: Pick<NetworkEntry, 'handler'>): string | undefined {
  const { handler } = entry;
  if (!handler || (handler.kind === 'other' && !handler.route)) return undefined;
  return [HANDLER_NAMES[handler.kind], handler.name ?? handler.route].filter(Boolean).join(' ');
}

const HANDLER_NAMES: Record<NonNullable<NetworkEntry['handler']>['kind'], string> = {
  page: 'page',
  rsc: 'RSC payload',
  prefetch: 'prefetch',
  action: 'server action',
  route: 'route handler',
  asset: 'image',
  other: '',
};
