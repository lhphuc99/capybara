import type { PerfTarget, SerializedValue, StateEntrySummary } from './index.js';
import { perfRow, perfRowKey, type PerfRow, type PerfRowList, type RowRef } from './keys.js';
import { devModules, isDevConnection } from './network-groups.js';
import { graphqlSocketLabel, isGraphqlSocket, operationLabel } from './operation.js';
import { emptyPerfSlice, epochOf, frameworkName, pageClock, type PerfNavigationView, type PerfResourceEntry, type PerfTaskEntry } from './perf-model.js';
import { responseErrors, statusTone } from './request-status.js';
import { handlerLabel, serverSide, serverSideOfNavigation, type ServerSession, type ServerSide } from './server-link.js';
import type { LogEntry, NetworkEntry, SessionModel, SocketMessage } from './session-model.js';
import type { StateRecord, StoreView } from './state-model.js';
import { formatLogMessage, formatPath, stateChangeLabel } from './values.js';

// What else happened around one moment, from every tab, in the order it happened. Order is all it tells: an entry
// before another did not necessarily cause it.

export type MomentTab = 'logs' | 'network' | 'state' | 'performance';

/** A row of a tab, or a time in ms since the epoch. */
export type MomentAnchor = RowRef | { at: number };

export interface MomentItem {
  at: number;
  /** For what took time. */
  end?: number;
  ref: RowRef & { tab: MomentTab };
  /** What it is, in a word: a log's level, `request`, `response`, `action`, `click`, `render`… */
  label: string;
  title: string;
  note?: string;
  tone?: 'error' | 'warn';
  /** What the list was asked around. */
  anchor?: true;
  /** It began while the anchor was under way, when the anchor is something that took time. */
  during?: true;
  /** It is about the same request as the anchor. */
  same?: true;
  /** Entries this one line stands for, when more than one. */
  count?: number;
  /** What a server did to answer a request of the page: its session, which the row is in. */
  server?: string;
}

export interface Moment {
  /** When the anchor began, and ended if it took time. */
  at: number;
  end?: number;
  /** The window listed. */
  from: number;
  to: number;
  items: MomentItem[];
  /** Lines past the limit, left out from the far ends. */
  omitted: { before: number; after: number };
}

/** Hides credentials in what an item says; `capybara mcp` passes its own. */
export interface MomentRedactor {
  value(value: SerializedValue): SerializedValue;
  url(url: string): string;
  text(text: string): string;
  tokens(text: string): string;
}

export interface MomentOptions {
  /** How far to look before the anchor's start and after its end, in ms. Default 2,000 each. */
  before?: number;
  after?: number;
  /** Only what these tabs list, and the anchor. */
  tabs?: readonly MomentTab[];
  limit?: number;
  /** The servers' sessions: what one did for a request listed is listed with it. */
  servers?: readonly ServerSession[];
  /** The page's address: paths on it go without their host. */
  pageUrl?: string;
  redact?: MomentRedactor;
}

export const MOMENT_WINDOW_MS = 2_000;
export const MOMENT_MAX_WINDOW_MS = 30_000;
export const MOMENT_MAX_ITEMS = 200;

const MAX_TITLE = 160;
const NOTHING_HIDDEN: MomentRedactor = { value: (value) => value, url: (url) => url, text: (text) => text, tokens: (text) => text };

/** What comes first of what began in the same millisecond: a press before what it ran, an answer before what it led to. */
const ORDER = ['navigation', 'press', 'frame', 'answer', 'query', 'change', 'request', 'message', 'log', 'render', 'shift', 'timing', 'resource'] as const;

interface Draft extends MomentItem {
  rank: (typeof ORDER)[number];
  seq: number;
  /** Neighbours with the same one become one line. */
  fold?: string;
  /** A folded line is named after its heaviest entry. */
  weight?: number;
  /** A server's: the request it was done for. */
  handling?: string;
}

interface Reader {
  model: Pick<SessionModel, 'perf' | 'threads'>;
  redact: MomentRedactor;
  pageHost: string | undefined;
}

const shown = ({ rank: _rank, seq: _seq, fold: _fold, weight: _weight, handling: _handling, ...item }: Draft): MomentItem => item;

const clip = (text: string) => {
  const line = text.trim().split('\n', 1)[0]!;
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE)}…` : line;
};
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const ms = (value: number) =>
  value < 1_000 ? `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} ms` : `${Number((value / 1_000).toFixed(2))} s`;
const hostOf = (url: string | undefined) => (url === undefined ? undefined : /^[a-z][\w+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1]);
// Events carry whole milliseconds, rounded down; the page's clock is finer. Rounded the same way, ties go by `ORDER`.
const whole = Math.floor;

/** When the answer reached the app: its headers. The `network.response` event itself waits for the body to be read. */
function answeredAt(entry: NetworkEntry): number | undefined {
  const after = entry.headersAt ?? entry.duration;
  if (after === undefined || entry.oneWay || entry.socket) return undefined;
  if (entry.initiator !== 'eventsource' && entry.state === 'pending' && !entry.streaming) return undefined;
  return whole(entry.ts + after);
}

/** When a request was over: its body in, cut short, or failed. */
function endOf(entry: NetworkEntry): number | undefined {
  const answered = answeredAt(entry);
  if (answered === undefined) return undefined;
  const last = entry.stream?.events.at(-1)?.ts ?? 0;
  return Math.max(answered, last, whole(entry.ts + Math.max(entry.timing?.total ?? 0, entry.cut?.after ?? 0)));
}

function closedAt(entry: NetworkEntry): number | undefined {
  return entry.socket && entry.duration !== undefined ? whole(entry.ts + entry.duration) : undefined;
}

function urlText(reader: Reader, url: string): string {
  const shown = reader.redact.url(url);
  const host = hostOf(shown);
  if (!host) return shown;
  const path = shown.slice(shown.indexOf(host) + host.length) || '/';
  return host === reader.pageHost ? path : `${host}${path}`;
}

function requestTitle(reader: Reader, entry: NetworkEntry): string {
  const url = urlText(reader, entry.url);
  // The operation says more than a query string, which a GraphQL GET fills with the whole query.
  const shown = entry.operation ? `${url.split('?')[0]} ${operationLabel(entry.operation)}` : url;
  return clip(entry.socket || entry.initiator === 'eventsource' ? shown : `${entry.method} ${shown}`);
}

/** `in the worker search`, for what the page did not do itself. */
const workerOf = (reader: Reader, entry: { thread?: string }) => (entry.thread === undefined ? undefined : `in the worker ${reader.model.threads[entry.thread]?.name ?? entry.thread}`);

function logItem(reader: Reader, entry: LogEntry): Draft {
  const title = clip(formatLogMessage(entry.args.map(reader.redact.value))) || '(empty)';
  const worker = workerOf(reader, entry);
  const tone = entry.level === 'error' || entry.level === 'warn' ? entry.level : undefined;
  return {
    at: entry.ts,
    ref: { tab: 'logs', key: String(entry.seq) },
    label: entry.level,
    title,
    ...(worker && { note: worker }),
    ...(tone && { tone }),
    rank: 'log',
    seq: entry.seq,
    fold: `log ${entry.level} ${entry.thread ?? ''} ${entry.site ?? ''} ${title}`,
    ...(entry.during && { handling: entry.during }),
  };
}

/** A request is up to three lines: sent, answered, and its body cut short when it was. */
function requestItems(reader: Reader, entry: NetworkEntry): Draft[] {
  const source = entry.initiator === 'eventsource';
  const start: Draft = {
    at: entry.ts,
    ref: { tab: 'network', key: entry.id },
    label: entry.socket ? 'socket' : source ? 'stream' : entry.oneWay ? 'beacon' : 'request',
    title: requestTitle(reader, entry),
    rank: 'request',
    seq: entry.seq,
    ...((entry.during ?? (entry.incoming && entry.id)) && { handling: entry.during ?? entry.id }),
  };
  const failed = { tone: 'error' as const };
  const worker = workerOf(reader, entry);
  const began = (note: string): Draft => ({ ...start, note: worker ? `${note} · ${worker}` : note });
  if (entry.oneWay) return [entry.queued === false ? { ...began('refused by the browser'), ...failed } : began('sent')];
  if (entry.socket) {
    const opened = entry.socket.existing ? 'already open when first seen' : entry.status === 101 ? 'opened' : 'connecting';
    const closed = closedAt(entry);
    if (closed === undefined) return [began(opened)];
    const code = entry.socket.closeCode === undefined ? '' : `, code ${entry.socket.closeCode}`;
    const broke = entry.state === 'failed';
    const why = `${broke ? reader.redact.tokens(entry.error ?? 'failed') : 'closed'}${code}`;
    return [
      began(opened),
      { ...start, at: closed, note: clip(why), rank: 'answer', ...(broke && failed) },
    ];
  }
  const answered = answeredAt(entry);
  if (answered === undefined) return [began('no answer yet')];

  const took = `after ${ms(entry.headersAt ?? entry.duration ?? 0)}`;
  const cut = entry.cut?.reason === 'failed' ? entry.cut : undefined;
  // First, as the line may be cut; most requests a server makes skip its cache, which goes without saying.
  const parts: string[] = entry.cache && entry.cache.status !== 'skip' ? [`cache ${entry.cache.status}`] : [];
  if (entry.state === 'failed') parts.push(`${entry.failure?.aborted ? 'aborted' : entry.failure?.timeout ? 'timed out' : reader.redact.tokens(entry.error ?? 'failed')} ${took}`);
  else if (source) parts.push(`open ${took}`);
  else parts.push(`${entry.loaded ? 'loaded' : `${entry.status ?? ''} ${entry.statusText ?? ''}`.trim()} ${took}`);
  const handler = handlerLabel(entry);
  if (handler) parts.push(handler);
  if (worker) parts.push(worker);
  const [error] = responseErrors(entry);
  if (error !== undefined) parts.push(reader.redact.tokens(error));
  if (entry.stream && entry.stream.received > 0) parts.push(plural(entry.stream.received, 'event'));
  // When only its body broke off later, the answer itself was fine.
  const status = cut && (entry.status ?? 0) < 400 ? 'ok' : statusTone(entry);
  const items: Draft[] = [
    { ...start, note: 'sent' },
    {
      ...start,
      at: answered,
      label: source ? 'stream' : 'response',
      note: clip(parts.join(', ')),
      ...((status === 'error' || status === 'warn') && { tone: status }),
      rank: 'answer',
    },
  ];
  if (cut) {
    const why = reader.redact.tokens(cut.message ?? 'the connection failed');
    items.push({ ...start, at: whole(entry.ts + cut.after), label: 'response', note: clip(`cut short: ${why}`), ...failed, rank: 'answer' });
  }
  return items;
}

function messageItem(reader: Reader, entry: NetworkEntry, message: SocketMessage): Draft {
  const { text, summary, kind } = message.data;
  const operation = isGraphqlSocket(entry.socket?.protocol) ? graphqlSocketLabel(text) : undefined;
  return {
    at: message.ts,
    ref: { tab: 'network', key: entry.id },
    label: 'message',
    title: requestTitle(reader, entry),
    note: clip(`${message.direction} ${operation ?? (text === undefined ? (summary ?? kind) : reader.redact.text(text))}`),
    rank: 'message',
    seq: message.seq,
  };
}

/**
 * The messages of a socket, as one line for each run with nothing else between: a busy socket sends hundreds while a
 * page does one thing. `others` are the times of everything else listed, sorted.
 */
function messageItems(reader: Reader, entry: NetworkEntry, others: readonly number[], from: number, to: number): Draft[] {
  const runs: SocketMessage[][] = [];
  let slot = -1;
  for (const message of entry.socket?.messages ?? []) {
    if (message.ts < from || message.ts > to) continue;
    let low = 0;
    let high = others.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (others[middle]! <= message.ts) low = middle + 1;
      else high = middle;
    }
    if (low === slot) runs.at(-1)!.push(message);
    else runs.push([message]);
    slot = low;
  }
  return runs.map((run) => {
    const first = messageItem(reader, entry, run[0]!);
    if (run.length === 1) return first;
    const end = run.at(-1)!.ts;
    return { ...first, end, label: 'messages', note: `${run.length} messages over ${ms(end - first.at)}`, count: run.length };
  });
}

function changeItem(store: StoreView, record: StateRecord): Draft {
  const { text } = stateChangeLabel(record);
  const paths = record.ops.slice(0, 3).map((op) => formatPath(op.path));
  const more = record.opCount - paths.length;
  // Without an action, the label already is the paths.
  const changed = record.action && paths.length > 0 ? `${paths.join(', ')}${more > 0 ? ` +${more}` : ''}` : undefined;
  return {
    at: record.ts,
    ref: { tab: 'state', list: record.store, key: String(record.seq) },
    label: record.action ? 'action' : 'change',
    title: clip(text),
    note: clip([changed, store.info.label].filter(Boolean).join(' · ')),
    rank: 'change',
    seq: record.seq,
    fold: `change ${record.store} ${text}`,
  };
}

/** A cache keeps only what each entry is now, so this is when it last settled, or for a mutation when it was sent. */
function entryItem(reader: Reader, store: StoreView, entry: StateEntrySummary): Draft | undefined {
  if (entry.updatedAt === undefined) return undefined;
  const mutation = entry.kind === 'mutation';
  const failed = entry.status === 'error';
  return {
    at: whole(entry.updatedAt),
    ref: { tab: 'state', list: store.info.id, key: entry.key },
    label: mutation ? 'mutation' : 'query',
    title: clip(reader.redact.tokens(entry.label)),
    note: clip(failed ? `error: ${reader.redact.tokens(entry.error ?? 'failed')}` : mutation ? entry.status : 'updated'),
    ...(failed && { tone: 'error' as const }),
    rank: 'query',
    seq: 0,
  };
}

const selectorEnd = (selector: string) => selector.split(' > ').at(-1) ?? selector;

function targetText(target: PerfTarget | undefined): string {
  if (!target) return 'an element no longer on the page';
  return target.text ? `“${target.text}”` : selectorEnd(target.selector);
}

function perfItem(reader: Reader, row: PerfRow): Draft | undefined {
  const epoch = epochOf(reader.model.perf, row.entry);
  if (epoch === undefined) return undefined;
  const key = (perfRowKey[row.list] as (entry: PerfRow['entry']) => string)(row.entry);
  const base = { at: whole(epoch), ref: { tab: 'performance' as const, list: row.list, key }, seq: row.entry.seq };
  const lasting = (duration: number | undefined) => (duration ? { end: whole(epoch + duration) } : {});
  switch (row.list) {
    case 'interactions': {
      const { type, target, duration } = row.entry;
      const element = target?.text ? `${selectorEnd(target.selector)} · ` : '';
      return { ...base, ...lasting(duration), label: type, title: clip(targetText(target)), note: clip(`${element}${ms(duration)} to the next paint`), rank: 'press' };
    }
    case 'frames':
      return { ...base, ...lasting(row.entry.duration), label: 'long frame', title: ms(row.entry.duration), rank: 'frame' };
    case 'renders': {
      const { components, duration } = row.entry;
      const title = clip(components.slice(0, 2).map((component) => component.name).join(', ')) || `${frameworkName(row.entry.framework)} commit`;
      return { ...base, ...lasting(duration), label: 'render', title, note: ms(duration), rank: 'render', fold: 'render', weight: duration };
    }
    case 'shifts': {
      const { sources, value } = row.entry;
      const title = clip(sources.slice(0, 2).map((source) => targetText(source.target)).join(', ')) || targetText(undefined);
      return { ...base, label: 'layout shift', title, note: `score ${Number(value.toFixed(3))}`, rank: 'shift', fold: 'shift', weight: value };
    }
    case 'timings': {
      const { kind, name, duration } = row.entry;
      return { ...base, ...lasting(duration), label: kind, title: clip(reader.redact.tokens(name)), ...(duration && { note: ms(duration) }), rank: 'timing' };
    }
    case 'resources':
      return { ...base, ...lasting(row.entry.duration), label: 'resource', title: clip(urlText(reader, row.entry.url)), note: ms(row.entry.duration), rank: 'resource' };
  }
}

function taskItem(reader: Reader, task: PerfTaskEntry): Draft | undefined {
  const epoch = epochOf(reader.model.perf, task);
  if (epoch === undefined) return undefined;
  return {
    at: whole(epoch),
    end: whole(epoch + task.duration),
    // Drawn by the Timeline, in no list.
    ref: { tab: 'performance', list: 'timeline', key: String(task.seq) },
    label: 'worker task',
    title: task.handler ?? `${task.cause} handler`,
    note: `${ms(task.duration)} ${workerOf(reader, task) ?? 'in a worker'}`,
    rank: 'frame',
    seq: task.seq,
  };
}

function navigationItem(reader: Reader, navigation: PerfNavigationView): Draft | undefined {
  const { start, origin } = navigation;
  const epoch = start === undefined ? undefined : epochOf(reader.model.perf, { start, origin });
  if (epoch === undefined) return undefined;
  return {
    at: whole(epoch),
    // No list has rows for navigations; the Timeline draws them.
    ref: { tab: 'performance', list: 'timeline', key: String(navigation.id) },
    label: navigation.type === 'soft-navigation' ? 'route' : 'page load',
    title: clip(urlText(reader, navigation.url)) || '/',
    rank: 'navigation',
    seq: navigation.seq,
  };
}

/** The anchor's own line, and the request it is when it is one. */
function anchorOf(reader: Reader, model: SessionModel, ref: RowRef): { item: Draft; request?: NetworkEntry } | undefined {
  switch (ref.tab) {
    case 'logs': {
      const entry = model.logs.find((log) => String(log.seq) === ref.key);
      return entry && { item: logItem(reader, entry) };
    }
    case 'network': {
      const entry = model.network.find((request) => request.id === ref.key);
      if (!entry) return undefined;
      const end = endOf(entry);
      return { item: { ...requestItems(reader, entry)[0]!, ...(end !== undefined && { end }) }, request: entry };
    }
    case 'state': {
      const store = ref.list === undefined ? undefined : model.state.stores[ref.list];
      if (!store) return undefined;
      const entry = store.entries.get(ref.key);
      const record = store.records.find((one) => String(one.seq) === ref.key);
      const item = entry ? entryItem(reader, store, entry) : record && changeItem(store, record);
      return item && { item };
    }
    case 'performance': {
      const row = perfRow(model.perf, ref);
      const item = row && perfItem(reader, row);
      return item && { item };
    }
    default:
      return undefined;
  }
}

/**
 * What the session recorded around a row, or around a time, the oldest first. Undefined when the row is gone, or the
 * page never said when its clock began. What the page loaded is left out, as its requests are listed already, and
 * storage, of which a session keeps only that something changed.
 */
export function momentOf(model: SessionModel, anchor: MomentAnchor, options: MomentOptions = {}): Moment | undefined {
  const reader: Reader = { model, redact: options.redact ?? NOTHING_HIDDEN, pageHost: hostOf(options.pageUrl) };
  const found = 'at' in anchor ? undefined : anchorOf(reader, model, anchor);
  const at = 'at' in anchor ? anchor.at : found?.item.at;
  if (at === undefined) return undefined;
  // A stream can stay open for hours: what matters is how it began.
  const end = found?.item.end === undefined ? undefined : Math.min(found.item.end, at + MOMENT_MAX_WINDOW_MS);
  const reach = (value: number | undefined) => Math.min(Math.max(value ?? MOMENT_WINDOW_MS, 0), MOMENT_MAX_WINDOW_MS);
  const from = at - reach(options.before);
  const to = (end ?? at) + reach(options.after);
  const near = (time: number | undefined) => time !== undefined && time >= from && time <= to;
  const wants = (tab: MomentTab) => !options.tabs || options.tabs.includes(tab);

  const items: Draft[] = [];
  const add = (item: Draft | undefined) => {
    if (item && near(item.at)) items.push(item);
  };
  const { servers = [] } = options;
  /** Once for each, though a request may be listed by its page and by its load. */
  const listed = new Set<string>();
  const addServer = (side: ServerSide | undefined, same: boolean) => {
    // One told by time alone may be another's.
    if (!side || side.approximate || listed.has(side.incoming.id)) return;
    listed.add(side.incoming.id);
    const mark = (item: Draft): Draft => ({ ...item, server: side.session, ...(item.fold && { fold: `${side.session} ${item.fold}` }), ...(same && { same: true as const }) });
    for (const { log, request } of side.work) {
      if (log && wants('logs')) add(mark(logItem(reader, log)));
      if (request && wants('network')) for (const item of requestItems(reader, request)) add(mark(item));
    }
  };
  // A dev server's hot reload, and the modules it serves by the hundred, are not what the app did.
  const modules = modulesOf(model.network, options.pageUrl);
  const tooling = (entry: NetworkEntry) => entry !== found?.request && (modules.has(entry.id) || isDevConnection(entry));
  if (wants('logs')) for (const entry of model.logs) if (near(entry.ts)) items.push(logItem(reader, entry));
  if (wants('network')) {
    for (const entry of model.network) {
      // Most requests are nowhere near: told before the work of describing them.
      if (entry.ts > to || Math.max(entry.ts, endOf(entry) ?? 0, closedAt(entry) ?? 0) < from || tooling(entry)) continue;
      for (const item of requestItems(reader, entry)) add(item);
    }
  }
  if (servers.length > 0) {
    for (const entry of model.network) {
      if (entry.ts > to || Math.max(entry.ts, endOf(entry) ?? 0) < from || tooling(entry)) continue;
      addServer(serverSide(entry, servers), entry === found?.request);
    }
    for (const navigation of model.perf.navigations) {
      const item = navigationItem(reader, navigation);
      if (item && near(item.at)) addServer(serverSideOfNavigation(navigation, servers), false);
    }
  }
  if (wants('state')) {
    for (const store of Object.values(model.state.stores)) {
      // The state a store started with is nothing the app did.
      for (const record of store.records) if (near(record.ts) && record.cause !== 'init') items.push(changeItem(store, record));
      for (const entry of store.entries.values()) if (near(entry.updatedAt)) add(entryItem(reader, store, entry));
    }
  }
  if (wants('performance')) {
    const { perf } = model;
    const each = (list: PerfRowList, entries: ReadonlyArray<PerfRow['entry']>) => {
      for (const entry of entries) if (near(epochOf(perf, entry))) add(perfItem(reader, { list, entry } as PerfRow));
    };
    each('interactions', perf.interactions);
    each('frames', perf.frames);
    each('renders', perf.commits);
    each('shifts', perf.shifts);
    each('timings', perf.timings);
    for (const task of perf.tasks) add(taskItem(reader, task));
    for (const navigation of perf.navigations) add(navigationItem(reader, navigation));
  }

  const isAnchor = ({ rank, ref, server }: Draft) =>
    found !== undefined && server === undefined && rank === found.item.rank && ref.tab === found.item.ref.tab && ref.key === found.item.ref.key && ref.list === found.item.ref.list;
  if (found && !items.some(isAnchor)) items.push(found.item);
  if (wants('network')) {
    const times = items.map((item) => item.at).sort((a, b) => a - b);
    for (const entry of model.network) if (entry.socket && !tooling(entry)) items.push(...messageItems(reader, entry, times, from, to));
  }
  items.sort((a, b) => a.at - b.at || ORDER.indexOf(a.rank) - ORDER.indexOf(b.rank) || a.seq - b.seq);

  const about = found?.request && logsAbout(model, found.request);
  // In a server's own session: everything it did for the one request.
  const handling = found?.item.handling;
  const lines: Draft[] = [];
  for (const item of items) {
    const anchored = isAnchor(item);
    const joined = anchored ? undefined : join(lines.at(-1), item);
    if (joined) {
      lines[lines.length - 1] = joined;
      continue;
    }
    const during = !anchored && end !== undefined && item.at >= at && item.at <= end;
    const same =
      !anchored &&
      (item.same === true ||
        (handling !== undefined && item.handling === handling) ||
        (about !== undefined && item.server === undefined && (item.ref.tab === 'network' ? item.ref.key === found?.request?.id : item.ref.tab === 'logs' && about.has(item.ref.key))));
    lines.push({ ...item, ...(anchored && { anchor: true as const }), ...(during && { during: true as const }), ...(same && { same: true as const }) });
  }

  const limit = options.limit ?? MOMENT_MAX_ITEMS;
  let first = 0;
  let last = lines.length;
  while (last - first > limit) {
    // The far end goes first.
    if (at - lines[first]!.at >= lines[last - 1]!.at - (end ?? at)) first++;
    else last--;
  }
  return {
    at,
    ...(end !== undefined && { end }),
    from,
    to,
    items: lines.slice(first, last).map(shown),
    omitted: { before: first, after: lines.length - last },
  };
}

/** What a server did to answer one request, a line for each log and request, oldest first. */
export function serverSideItems(side: ServerSide, options: Pick<MomentOptions, 'redact'> = {}): MomentItem[] {
  const reader: Reader = { model: { perf: emptyPerfSlice(), threads: {} }, redact: options.redact ?? NOTHING_HIDDEN, pageHost: hostOf(side.incoming.url) };
  const lines: Draft[] = [];
  for (const { log, request } of side.work) {
    const drafts = log ? [logItem(reader, log)] : request ? requestItems(reader, request) : [];
    // A request stays one line, whatever came between it and its answer.
    const [first, ...later] = drafts;
    if (!first) continue;
    const item = later.reduce((whole, next) => join(whole, next) ?? whole, first);
    const joined = log && join(lines.at(-1), item);
    if (joined) lines[lines.length - 1] = joined;
    else lines.push(item);
  }
  return lines.map((item) => ({ ...shown(item), server: side.session }));
}

// Only pages read through Chrome list their modules; the list is made anew when a request changes.
const modulesBy = new WeakMap<readonly NetworkEntry[], Set<string>>();
function modulesOf(network: readonly NetworkEntry[], pageUrl: string | undefined): Set<string> {
  let modules = modulesBy.get(network);
  if (!modules) {
    modules = network.some((entry) => entry.resource !== undefined) ? devModules(network, pageUrl) : new Set();
    modulesBy.set(network, modules);
  }
  return modules;
}

/** One line for two neighbours that say one thing: a request answered with nothing in between, or the same again. */
function join(last: Draft | undefined, item: Draft): Draft | undefined {
  if (!last || last.anchor) return undefined;
  if (last.rank === 'request' && item.rank === 'answer' && last.ref.key === item.ref.key && last.server === item.server) {
    return { ...last, end: item.at, ...(item.note && { note: item.note }), ...(item.tone && { tone: item.tone }) };
  }
  if (last.fold === undefined || last.fold !== item.fold) return undefined;
  const named = (item.weight ?? 0) > (last.weight ?? 0) ? item : last;
  return { ...last, ref: named.ref, title: named.title, ...(named.note && { note: named.note }), weight: named.weight, end: item.end ?? item.at, count: (last.count ?? 1) + 1 };
}

/** What the browser itself wrote about a request, for a page read through Chrome. */
function logsAbout(model: SessionModel, request: NetworkEntry): Set<string> {
  return new Set(model.logs.filter((entry) => entry.request === request.id).map((entry) => String(entry.seq)));
}

/** How far from the anchor something is: `−174 ms`, `+1.03 s`. */
export function offsetText(item: Pick<MomentItem, 'at'>, moment: Pick<Moment, 'at'>): string {
  const distance = item.at - moment.at;
  const size = Math.abs(distance);
  return `${distance < 0 ? '−' : '+'}${size < 1_000 ? `${Math.round(size)} ms` : `${(size / 1_000).toFixed(2)} s`}`;
}

/** A moment as text, a line an item. `name` ends each line, e.g. with the id a tool reads the item further by. */
export function momentText(moment: Moment, name?: (item: MomentItem) => string | undefined): string {
  const rows = moment.items.map((item) => ({
    when: item.anchor ? 'this' : offsetText(item, moment),
    what: `${item.label}${item.count && item.label !== 'messages' ? ` ×${item.count}` : ''}`,
    text: [
      item.server && '[server]',
      item.tone === 'error' && item.label !== 'error' && '✗',
      item.note ? `${item.title} · ${item.note}` : item.title,
      item.same ? '[same request]' : item.during && '[during]',
      name?.(item),
    ]
      .filter(Boolean)
      .join(' '),
  }));
  const when = Math.max(0, ...rows.map((row) => row.when.length));
  const what = Math.max(0, ...rows.map((row) => row.what.length));
  const { before, after } = moment.omitted;
  return [
    ...(before > 0 ? [`… ${before} earlier not shown`] : []),
    ...rows.map((row) => `${row.when.padStart(when)}  ${row.what.padEnd(what)}  ${row.text}`),
    ...(after > 0 ? [`… ${after} later not shown`] : []),
  ].join('\n');
}

/** What another tab recorded while the page ran, on the page's clock. */
export interface PageEvent {
  start: number;
  seq: number;
  title: string;
  note?: string;
  /** The row it is, to show it there. */
  ref: RowRef;
}

export interface PageEvents {
  /** Errors logged, and requests that failed before the browser timed them: those it timed are resources. */
  errors: PageEvent[];
  /** State changes, by action where they have one. */
  changes: PageEvent[];
}

/** The errors and state changes of a session, for the timeline of its page. Empty when the page's clock is unknown. */
export function pageEventsOf(model: SessionModel, options: Pick<MomentOptions, 'pageUrl' | 'redact'> = {}): PageEvents {
  const reader: Reader = { model, redact: options.redact ?? NOTHING_HIDDEN, pageHost: hostOf(options.pageUrl) };
  const pageTime = pageClock(model.perf);
  const events = (items: readonly Draft[]) =>
    items
      .flatMap(({ at, seq, title, note, ref }): PageEvent[] => {
        const start = pageTime(at);
        return start === undefined ? [] : [{ start, seq, title, ...(note && { note }), ref }];
      })
      .sort((a, b) => a.start - b.start || a.seq - b.seq);
  const timed = new Set(model.perf.resources.flatMap((resource) => requestOfResource(model, resource)?.id ?? []));
  const failed = model.network.filter((entry) => !timed.has(entry.id) && statusTone(entry) === 'error');
  return {
    errors: events([
      ...model.logs.filter((entry) => entry.level === 'error').map((entry) => logItem(reader, entry)),
      ...failed.flatMap((entry) => requestItems(reader, entry).filter((item) => item.tone === 'error').slice(0, 1)),
    ]),
    changes: events(Object.values(model.state.stores).flatMap((store) => store.records.filter((record) => record.cause !== 'init').map((record) => changeItem(store, record)))),
  };
}

/** The two clocks are rounded apart, by a millisecond each in Safari. */
const RESOURCE_SLACK_MS = 2;
/** A longer wait means the request itself was not recorded, and this one is an older one to its URL. */
const RESOURCE_MAX_MS = 1_000;

/**
 * The request a resource the page timed was: the latest one to its URL that began before the browser did, as the SDK
 * matches them for the Timing tab.
 */
export function requestOfResource(model: Pick<SessionModel, 'network' | 'perf'>, resource: PerfResourceEntry): NetworkEntry | undefined {
  const at = epochOf(model.perf, resource);
  if (at === undefined) return undefined;
  const entry = requestsTo(model.network).get(resource.url)?.filter((one) => one.ts <= at + RESOURCE_SLACK_MS).at(-1);
  return entry && at - entry.ts <= RESOURCE_MAX_MS ? entry : undefined;
}

// The list is made anew when a request changes, so each is read once.
const byUrl = new WeakMap<readonly NetworkEntry[], Map<string, NetworkEntry[]>>();
function requestsTo(network: readonly NetworkEntry[]): Map<string, NetworkEntry[]> {
  let found = byUrl.get(network);
  if (!found) {
    found = new Map();
    for (const entry of network) {
      if (entry.socket) continue;
      const known = found.get(entry.url);
      if (known) known.push(entry);
      else found.set(entry.url, [entry]);
    }
    byUrl.set(network, found);
  }
  return found;
}
