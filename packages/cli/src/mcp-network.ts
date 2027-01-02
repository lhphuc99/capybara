import {
  assembleText,
  cookieReason,
  corsReason,
  formatBytes,
  graphqlSocketLabel,
  handlerLabel,
  operationErrors,
  operationLabel,
  STREAM_PROTOCOL_TITLES,
  streamLabel,
  streamStats,
  type BodyPreview,
  type NetworkCut,
  type NetworkDiagnosis,
  type NetworkEntry,
  type NetworkHop,
  type NetworkResource,
  type SocketMessage,
  type StreamEvent,
  type StreamInfo,
  type SiteInfo,
} from '@capybara-devtools/protocol';
import { HIDDEN, type Redactor } from './mcp-redact.js';
import { calledFromLines } from './mcp-sites.js';
import { clock, duration, indent, parseJson, searchMatcher, truncate } from './mcp-text.js';

export interface NetworkQuery {
  search?: string;
  /** Match `search` against headers, bodies and WebSocket messages too. */
  inContent?: boolean;
  method?: string;
  status?: string;
  errors?: boolean;
  /** Those a mock rule was for. */
  mocked?: boolean;
  /** `stream`: responses whose body streamed, and EventSources. What the browser loaded it as, for pages read through Chrome. */
  type?: NetworkEntry['initiator'] | NetworkResource | 'stream' | 'incoming';
  minDuration?: number;
  after?: number;
  before?: number;
}

export function filterRequests(requests: NetworkEntry[], query: NetworkQuery, redact: Redactor, inThread: (entry: NetworkEntry) => boolean = () => true): NetworkEntry[] {
  const matcher = searchMatcher(query.search);
  const status = statusFilter(query.status);
  return requests.filter((entry) => {
    if (query.method && entry.method.toUpperCase() !== query.method.toUpperCase()) return false;
    if (query.type && !isOfType(entry, query.type)) return false;
    if (query.errors && !isError(entry)) return false;
    if (query.mocked && !entry.mock) return false;
    if (!inThread(entry)) return false;
    if (status && !status(entry)) return false;
    if (query.minDuration !== undefined && (entry.duration ?? 0) < query.minDuration) return false;
    if (query.after !== undefined && entry.seq <= query.after) return false;
    if (query.before !== undefined && entry.seq >= query.before) return false;
    if (!matcher) return true;
    const label = entry.operation ? ` ${operationLabel(entry.operation)}` : '';
    return matcher.test(`${entry.method} ${redact.url(entry.url)}${label}`) || (query.inContent === true && matcher.test(contentText(entry, redact)));
  });
}

/** What a content search reads of a request, with credentials hidden as they are when shown. */
function contentText(entry: NetworkEntry, redact: Redactor): string {
  const headers = (record: Record<string, string> | undefined) => Object.entries(redact.headers(record)).map(([name, value]) => `${name}: ${value}`);
  const bodies = [entry.requestBody, entry.responseBody].filter((body) => body?.text !== undefined).map((body) => bodyText(body, redact, 'full'));
  const messages = entry.socket?.messages.flatMap((message) => (message.data.text === undefined ? [] : [redact.text(message.data.text)])) ?? [];
  const events = entry.stream?.events.map((event) => eventText(event, redact)) ?? [];
  return [...headers(entry.requestHeaders), ...headers(entry.responseHeaders), ...bodies, entry.error ?? '', ...messages, ...events].join('\n');
}

function isOfType(entry: NetworkEntry, type: NonNullable<NetworkQuery['type']>): boolean {
  if (type === 'stream') return isStream(entry);
  if (type === 'incoming') return entry.incoming === true;
  return entry.initiator === type || entry.resource === type;
}

/** What a request is, as the list names it: what the browser loaded it as, when that says more than what made it. */
function typeOf(entry: NetworkEntry): string {
  return entry.resource && entry.resource !== 'other' ? entry.resource : entry.initiator;
}

function isStream(entry: NetworkEntry): boolean {
  return entry.stream !== undefined || entry.responseBody?.kind === 'stream';
}

function isError(entry: NetworkEntry): boolean {
  return (
    entry.state === 'failed' ||
    (!entry.socket && (entry.status ?? 0) >= 400) ||
    answerErrors(entry).length > 0 ||
    entry.cut?.reason === 'failed' ||
    entry.queued === false
  );
}

/** Errors a GraphQL or JSON-RPC API answered with under a 2xx status. */
function answerErrors(entry: NetworkEntry): string[] {
  return entry.state === 'done' ? operationErrors(entry.operation, entry.responseBody) : [];
}

const ERRORS_OF = { graphql: 'GraphQL', 'json-rpc': 'JSON-RPC' } as const;

function statusFilter(spec: string | undefined): ((entry: NetworkEntry) => boolean) | undefined {
  const value = spec?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'failed') return (entry) => entry.state === 'failed';
  if (value === 'pending') return (entry) => entry.state === 'pending';
  const range = /^([1-5])xx$/.exec(value);
  // A socket's 101 is not a response status anyone filters for.
  if (range) return (entry) => !entry.socket && Math.floor((entry.status ?? 0) / 100) === Number(range[1]);
  if (/^\d{3}$/.test(value)) return (entry) => !entry.socket && entry.status === Number(value);
  throw new Error(`Unknown status filter "${spec}". Use a status such as 404, a class such as 4xx or 5xx, "failed" or "pending".`);
}

/** `worker`: the name of the page's worker that made it. */
export function requestLine(entry: NetworkEntry, redact: Redactor, worker?: string): string {
  const columns = [
    entry.id,
    clock(entry.ts),
    entry.method.padEnd(6),
    statusLabel(entry).padEnd(8),
    duration(entry.duration).padStart(8),
    typeOf(entry).padEnd(9),
    redact.url(entry.url),
  ];
  const operation = entry.operation ? `  [${operationLabel(entry.operation)}]` : '';
  return columns.join('  ') + operation + (worker ? `  {in the worker ${worker}}` : '') + requestTags(entry) + requestNote(entry, redact);
}

const SOCKET_STATES: Record<NetworkEntry['state'], string> = { pending: 'connecting', open: 'open', done: 'closed', failed: 'failed' };

function statusLabel(entry: NetworkEntry): string {
  if (entry.oneWay) return entry.queued === false ? 'not queued' : 'sent';
  if (entry.initiator === 'eventsource') return SOCKET_STATES[entry.state];
  if (entry.socket) {
    const state = SOCKET_STATES[entry.state];
    return entry.socket.closeCode !== undefined ? `${state} ${entry.socket.closeCode}` : state;
  }
  if (entry.loaded) return 'loaded';
  // An image that failed with a status, as a 403.
  if (entry.state === 'failed' && entry.status !== undefined) return String(entry.status);
  if (entry.state === 'failed') return entry.failure?.aborted ? 'aborted' : entry.failure?.timeout ? 'timeout' : 'failed';
  if (entry.streaming) return `${entry.status} streaming`;
  return entry.status === undefined ? 'pending' : String(entry.status);
}

const MOCKED = { respond: 'answered by a mock', modify: 'changed by a mock', delay: 'delayed by a mock', fail: 'failed by a mock', block: 'blocked by a mock', skipped: 'a mock did not apply' } as const;

/** What the browser added to a request: the redirects it followed, the preflight it sent; and what a mock did to it. */
function requestTags(entry: NetworkEntry): string {
  const tags: string[] = [];
  if (entry.incoming) tags.push(`asked of this server${handlerLabel(entry) ? `: ${handlerLabel(entry)}` : ''}`);
  if (entry.during) tags.push(`made for ${entry.during}`);
  if (entry.cache) tags.push(`data cache: ${entry.cache.status}`);
  const hops = entry.redirects?.length ?? 0;
  if (hops > 0) tags.push(`${hops} redirect${hops === 1 ? '' : 's'}`);
  if (entry.preflight) tags.push(preflightFailed(entry) ? 'preflight failed' : 'preflight');
  if (entry.mock) tags.push(MOCKED[entry.mock.action]);
  return tags.length > 0 ? `  {${tags.join(', ')}}` : '';
}

function preflightFailed(entry: NetworkEntry): boolean {
  return Boolean(entry.preflight?.error || entry.failure?.corsError?.startsWith('Preflight') || (entry.preflight?.status !== undefined && entry.preflight.status >= 300));
}

function requestNote(entry: NetworkEntry, redact: Redactor): string {
  const errors = answerErrors(entry);
  if (errors.length > 0 && entry.operation) {
    return `  ← ${errors.length} ${ERRORS_OF[entry.operation.kind]} error${errors.length === 1 ? '' : 's'}: ${truncate(redact.text(errors[0]!), 200)}`;
  }
  if (entry.socket) {
    const { closeReason } = entry.socket;
    const parts = [`${entry.socket.messages.length} messages`, entry.error, closeReason === entry.error ? undefined : closeReason];
    return `  ← ${parts.filter(Boolean).join(', ')}`;
  }
  if (entry.state === 'failed') return `  ← ${entry.error}${entry.failure?.cause ? ` [${entry.failure.cause}]` : ''}`;
  if (entry.oneWay) return '  ← a beacon: no response';
  if (entry.stream) {
    const { stream } = entry;
    const parts = [`stream of ${stream.received} ${stream.received === 1 ? 'event' : 'events'}`, stream.reconnects && `connected again ${stream.reconnects}×`, entry.cut && cutText(entry.cut)];
    return `  ← ${parts.filter(Boolean).join(', ')}`;
  }
  return '';
}

function cutText(cut: NetworkCut): string {
  const why = cut.reason === 'cancelled' ? 'the app stopped reading' : cut.reason === 'aborted' ? 'the app aborted it' : `it failed${cut.message ? `: ${cut.message}` : ''}`;
  return `cut after ${duration(cut.after)}: ${why}`;
}

/** The parts of a stream an assistant reads first: what it came to, how it went, and how it ended. */
export function streamSummary(entry: NetworkEntry & { stream: StreamInfo }): string[] {
  const { stream } = entry;
  const stats = streamStats(stream, entry.ts);
  const format = { sse: 'server-sent events', ndjson: 'NDJSON lines', text: 'parts of text' }[stream.format];
  const facts = [
    `${stream.received} ${format}`,
    stream.bytes > 0 && formatBytes(stream.bytes),
    stats.firstAfter !== undefined && `the first after ${duration(stats.firstAfter)}`,
    stats.longestGap !== undefined && `longest wait ${duration(stats.longestGap)}`,
    stream.lastEventId && `last event id ${stream.lastEventId}`,
    stream.reconnects && `connected again ${stream.reconnects}×`,
    stream.dropped > 0 && `the oldest ${stream.dropped} not kept`,
    stream.skippedBytes && `${formatBytes(stream.skippedBytes)} left out by the SDK`,
    stream.skippedEvents && `${stream.skippedEvents} events left out by the SDK`,
    entry.streaming && 'still arriving',
  ];
  return [`Stream: ${facts.filter(Boolean).join(', ')}.`, ...(entry.cut ? [`It was ${cutText(entry.cut)}.`] : [])];
}

/** One event of a stream: its number in the stream, the time from the request start, its label and its data. */
export function streamEventLine(stream: StreamInfo, index: number, start: number, redact: Redactor, max = 600): string {
  const event: StreamEvent = stream.events[index]!;
  const id = event.id !== undefined ? ` id ${event.id}` : '';
  return `#${stream.dropped + index + 1} +${duration(event.ts - start)} ${streamLabel(event, stream.format)}${id}  ${truncate(eventText(event, redact), max)}`;
}

/** The text of an AI answer the stream carried, put together from its deltas, when its protocol is known. */
export function assembledAnswer(stream: StreamInfo, redact: Redactor, max = 4_000): string[] {
  const assembled = assembleText(stream);
  if (!assembled) return [];
  const note = assembled.partial ? ' (some events were not kept, so parts are missing)' : '';
  return [`Answer put together from its text deltas (${STREAM_PROTOCOL_TITLES[assembled.protocol]})${note}:`, indent(truncate(redact.tokens(assembled.text), max), '  ')];
}

/** An event's data as shown: credentials hidden by their key in JSON, and by their shape in any text. */
function eventText(event: StreamEvent, redact: Redactor): string {
  return redact.tokens(redact.text(event.data));
}

export interface StreamQuery {
  label?: string;
  search?: string;
  /** Only events after this number, as streamEventLine numbers them. */
  after?: number;
}

/** The indexes in `stream.events` of the events that match. */
export function filterStreamEvents(stream: StreamInfo, query: StreamQuery, redact: Redactor): number[] {
  const matcher = searchMatcher(query.search);
  const indexes: number[] = [];
  stream.events.forEach((event, index) => {
    if (query.after !== undefined && stream.dropped + index + 1 <= query.after) return;
    const label = streamLabel(event, stream.format);
    if (query.label && label !== query.label) return;
    if (matcher && !matcher.test(`${label} ${eventText(event, redact)}`)) return;
    indexes.push(index);
  });
  return indexes;
}

export type BodyMode = 'none' | 'preview' | 'full';

const BODY_PREVIEW = 4_000;

/** One request in full; `site` is where in the app's code it was made. */
export function requestDetail(entry: NetworkEntry, redact: Redactor, body: BodyMode, site?: SiteInfo): string {
  const lines = [`${entry.method} ${redact.url(entry.url)}`];
  const status = entry.socket || entry.loaded
    ? statusLabel(entry)
    : entry.state === 'failed'
      ? statusLabel(entry)
      : entry.status === undefined
        ? 'pending'
        : `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ''}${entry.streaming ? ', body still arriving' : ''}`;
  lines.push(`Status: ${status} · ${duration(entry.duration)} · ${entry.initiator} · started ${clock(entry.ts)} · request id ${entry.id}`);
  if (entry.during) lines.push(`Made while answering request ${entry.during}.`);
  if (entry.cache) lines.push(`Next.js's data cache: ${entry.cache.status}${entry.cache.reason ? ` (${entry.cache.reason})` : ''}${entry.cache.status === 'hit' ? ', so it was not sent' : ''}.`);
  if (entry.throttled) lines.push('Slowed down by Capybara: the network throttling set with set_performance_conditions (or in the UI) added to its time.');
  if (entry.mock) {
    const { action, label, rule, why } = entry.mock;
    lines.push(`${MOCKED[action][0]!.toUpperCase()}${MOCKED[action].slice(1)}: ${redact.url(label)} (rule ${rule})${why ? `. ${why}` : action === 'respond' ? '. The server was not asked.' : ''}`);
  }
  lines.push(...calledFromLines(site, redact));
  if (entry.operation) {
    const { kind, batch, persisted } = entry.operation;
    lines.push(`Operation: ${operationLabel(entry.operation)} (${ERRORS_OF[kind]}${batch ? `, a batch of ${batch}` : ''}${persisted ? ', a persisted query sent by its hash' : ''})`);
    const errors = answerErrors(entry);
    if (errors.length > 0) lines.push(`${ERRORS_OF[kind]} errors under status ${entry.status}:`, ...errors.slice(0, 10).map((message) => `  - ${redact.text(message)}`));
  }
  if (!entry.socket && entry.state === 'failed') {
    const known = entry.failure?.corsError || entry.failure?.blockedReason;
    const cause = entry.failure?.cause && !known ? ` (${entry.failure.cause})` : '';
    lines.push(`Failed: ${entry.error}${cause}${entry.failure?.credentials ? '; the request sent cookies' : ''}.`);
    if (entry.failure?.netError && !entry.error?.includes(entry.failure.netError)) lines.push(`Browser error: ${entry.failure.netError}`);
    if (entry.failure?.corsError && entry.wireStatus !== undefined) {
      lines.push(`The server answered ${entry.wireStatus}; the browser kept the answer from the page because ${corsReason(entry.failure.corsError)}.`);
    }
    if (entry.failure?.cause === 'cross-origin' && !known) lines.push('Call diagnose_request with this id to find out why.');
  }
  if (entry.wireStatus !== undefined && entry.status !== undefined && entry.wireStatus !== entry.status) {
    lines.push(`The server answered ${entry.wireStatus}${entry.wireStatus === 304 ? ' (not modified): the browser used its cached copy' : ''}.`);
  }
  if (entry.redirects?.length) lines.push('', ...redirectLines(entry, redact));
  if (entry.preflight) lines.push('', ...preflightLines(entry, redact));
  if (entry.socket) {
    const socket = entry.socket;
    if (socket.protocol) lines.push(`Subprotocol: ${socket.protocol}`);
    if (entry.error) lines.push(`Error: ${entry.error}`);
    if (socket.existing) lines.push('Already open when Capybara attached, so earlier messages are missing.');
    lines.push(`${socket.messages.length} messages; call get_websocket with this id to read them.`);
    return lines.join('\n');
  }
  if (entry.oneWay) lines.push(entry.queued === false ? 'A beacon the browser would not queue, as past 64 KB: it was not sent.' : 'A beacon: the browser queued it, and the app gets no response.');
  if (entry.observed === 'events') {
    lines.push(
      "React Native's native code loaded this image, so Capybara saw it only through the <Image>'s events: what it loaded and how it ended, with no request headers or body. diagnose_request with this id asks for its URL from this computer and shows what the server answers.",
    );
    if (entry.responseHeaders && Object.keys(entry.responseHeaders).length > 0) {
      lines.push('', 'Response headers (as the error gave them):', ...headerLines(redact.headers(entry.responseHeaders)));
    }
    if (entry.loaded && entry.responseBody?.summary) lines.push(`Loaded: ${entry.responseBody.summary}.`);
    return lines.join('\n');
  }
  if (entry.initiator !== 'eventsource') {
    if (entry.wireRequestHeaders) lines.push('', 'Request headers, as the browser sent them:', ...headerLines(redact.headers(entry.wireRequestHeaders)));
    else lines.push('', 'Request headers:', ...headerLines(redact.headers(entry.requestHeaders)));
    if (body !== 'none') lines.push('', `Request body${bodyMeta(entry.requestBody)}:`, indent(bodyText(entry.requestBody, redact, body), '  '));
  }
  if (entry.cookies?.length) lines.push('', 'Cookies:', ...cookieLines(entry.cookies, redact));
  if (entry.wireResponseHeaders) lines.push('', 'Response headers, as the browser received them:', ...headerLines(redact.headers(entry.wireResponseHeaders)));
  else if (entry.responseHeaders) lines.push('', 'Response headers:', ...headerLines(redact.headers(entry.responseHeaders)));
  if (entry.setCookies?.length) lines.push('', 'Set-Cookie:', ...setCookieLines(entry.setCookies, redact));
  if (entry.stream) {
    const { stream } = entry;
    const last = stream.events.length - Math.min(STREAM_EVENTS_SHOWN, stream.events.length);
    lines.push('', ...streamSummary(entry as NetworkEntry & { stream: StreamInfo }));
    if (stream.events.length > 0) {
      lines.push(
        `The last ${stream.events.length - last} events (get_stream reads all of them, with filters):`,
        ...stream.events.slice(last).map((_, offset) => `  ${streamEventLine(stream, last + offset, entry.ts, redact, 300)}`),
      );
    }
    const answer = assembledAnswer(stream, redact);
    if (answer.length > 0) lines.push('', ...answer);
    // An event stream's body is its events.
    if (entry.responseBody?.kind === 'stream') return lines.join('\n');
  }
  if (body !== 'none' && (entry.responseHeaders || entry.responseBody)) {
    lines.push('', `Response body${bodyMeta(entry.responseBody)}:`, indent(bodyText(entry.responseBody, redact, body), '  '));
  }
  return lines.join('\n');
}

const STREAM_EVENTS_SHOWN = 20;

function redirectLines(entry: NetworkEntry, redact: Redactor): string[] {
  const hops = entry.redirects ?? [];
  const lines = [`Redirects (${hops.length}), then the last answer below:`];
  hops.forEach((hop: NetworkHop, index) => {
    lines.push(`  ${index + 1}. ${hop.status}${hop.statusText ? ` ${hop.statusText}` : ''} ${hop.method} ${redact.url(hop.url)} → ${hop.location ? redact.url(hop.location) : '?'} (${duration(hop.duration)})`);
    const sent = hop.cookies?.filter((cookie) => !cookie.blocked?.length).length ?? 0;
    const refused = hop.setCookies?.filter((cookie) => cookie.blocked?.length).length ?? 0;
    if (sent || hop.setCookies?.length) {
      lines.push(`     cookies sent: ${sent}; Set-Cookie: ${hop.setCookies?.length ?? 0}${refused ? ` (${refused} refused)` : ''}`);
    }
  });
  return lines;
}

function preflightLines(entry: NetworkEntry, redact: Redactor): string[] {
  const preflight = entry.preflight!;
  const status = preflight.error ? `failed: ${preflight.error}` : `${preflight.status ?? '?'}${preflight.statusText ? ` ${preflight.statusText}` : ''}`;
  const lines = [`Preflight (OPTIONS the browser sent first): ${status} · ${duration(preflight.duration)}${preflightFailed(entry) ? ' · it refused the request' : ''}`];
  const sent = Object.entries(redact.headers(preflight.requestHeaders)).filter(([name]) => /^access-control-request-/i.test(name));
  const answered = Object.entries(redact.headers(preflight.responseHeaders)).filter(([name]) => /^access-control-/i.test(name));
  for (const [name, value] of sent) lines.push(`  → ${name}: ${value}`);
  for (const [name, value] of answered) lines.push(`  ← ${name}: ${value}`);
  if (answered.length === 0 && !preflight.error) lines.push('  ← no Access-Control-* headers in the answer');
  return lines;
}

function cookieLines(cookies: NonNullable<NetworkEntry['cookies']>, redact: Redactor): string[] {
  return cookies.map((cookie) => {
    const value = redact.enabled ? HIDDEN : cookie.value;
    const why = cookie.blocked?.length ? `not sent: ${cookie.blocked.map((reason) => cookieReason(reason, 'sent')).join('; ')}` : 'sent';
    return `  ${cookie.name}=${value}  ${why}`;
  });
}

function setCookieLines(cookies: NonNullable<NetworkEntry['setCookies']>, redact: Redactor): string[] {
  return cookies.map((cookie) => {
    // The value is the part before the first ";", after the name.
    const line = redact.enabled ? cookie.line.replace(/^([^=;]*=)[^;]*/, `$1${HIDDEN}`) : cookie.line;
    const why = cookie.blocked?.length ? `refused: ${cookie.blocked.map((reason) => cookieReason(reason, 'set')).join('; ')}` : 'stored';
    return `  ${line}  ${why}`;
  });
}

function headerLines(headers: Record<string, string>): string[] {
  const entries = Object.entries(headers);
  return entries.length === 0 ? ['  (none set by the app)'] : entries.map(([name, value]) => `  ${name}: ${value}`);
}

function bodyMeta(body: BodyPreview | undefined): string {
  if (!body) return '';
  const parts = [body.contentType, body.size === undefined ? undefined : formatBytes(body.size)].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function bodyText(body: BodyPreview | undefined, redact: Redactor, mode: BodyMode): string {
  if (!body) return '(none)';
  if (body.lazy) return '(not read: the browser no longer has it, or the page is gone)';
  if (body.text === undefined) return body.summary ?? `(${body.kind})`;
  const parsed = parseJson(body.text);
  const text = parsed.ok ? JSON.stringify(redact.json(parsed.value), null, 2) : redact.text(body.text);
  const cut = mode === 'preview' ? truncate(text, BODY_PREVIEW) : text;
  return body.truncated ? `${cut}\n(the app captured only the beginning of this body)` : cut;
}

export interface SocketQuery {
  direction?: 'sent' | 'received';
  search?: string;
  after?: number;
}

export function filterMessages(messages: SocketMessage[], query: SocketQuery, redact: Redactor): SocketMessage[] {
  const matcher = searchMatcher(query.search);
  return messages.filter((message) => {
    if (query.direction && message.direction !== query.direction) return false;
    if (query.after !== undefined && message.seq <= query.after) return false;
    return !matcher || matcher.test(messageText(message, redact));
  });
}

/** `graphql`: the socket speaks GraphQL over WebSocket, whose messages get their type, operation and id first. */
export function messageLine(message: SocketMessage, redact: Redactor, graphql = false): string {
  const arrow = message.direction === 'sent' ? '→ sent    ' : '← received';
  const label = graphql ? graphqlSocketLabel(message.data.text) : undefined;
  return `#${message.seq} ${clock(message.ts)} ${arrow} ${label ? `[${label}] ` : ''}${truncate(messageText(message, redact), 600)}`;
}

function messageText(message: SocketMessage, redact: Redactor): string {
  const { data } = message;
  if (data.text === undefined) return `${data.summary ?? data.kind}${data.size === undefined ? '' : ` (${formatBytes(data.size)})`}`;
  return redact.text(data.text);
}

/** What asking for a URL on its own found. */
export function urlCheckText(url: string, method: string, diagnosis: NetworkDiagnosis, redact: Redactor): string {
  const marks = { pass: '✓', fail: '✗', info: '•' } as const;
  const lines = [`${method} ${redact.url(url)}`, `Verdict: ${diagnosis.verdict}. ${diagnosis.summary}`];
  if (diagnosis.checks.length > 0) lines.push('', 'Checks:', ...diagnosis.checks.map((check) => `  ${marks[check.outcome]} ${check.label}: ${redact.tokens(check.detail)}`));
  if (diagnosis.sent.length > 0) lines.push('', 'Sent from this computer:', ...diagnosis.sent.map((line) => `  ${redact.url(line)}`));
  return lines.join('\n');
}

export function diagnosisText(entry: NetworkEntry, diagnosis: NetworkDiagnosis, redact: Redactor): string {
  const marks = { pass: '✓', fail: '✗', info: '•' } as const;
  const lines = [
    `${entry.method} ${redact.url(entry.url)}`,
    `Verdict: ${diagnosis.verdict}. ${diagnosis.summary}`,
  ];
  if (diagnosis.checks.length > 0) {
    lines.push('', 'Checks:', ...diagnosis.checks.map((check) => `  ${marks[check.outcome]} ${check.label}: ${check.detail}`));
  }
  if (diagnosis.sent.length > 0) {
    lines.push('', 'Sent from this computer, without the app\'s cookies or Authorization header:', ...diagnosis.sent.map((line) => `  ${redact.url(line)}`));
  }
  return lines.join('\n');
}
