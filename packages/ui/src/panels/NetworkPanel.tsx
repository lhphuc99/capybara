import {
  callSiteOf,
  CHROME_SDK,
  devModules,
  isFlutterSession,
  NETWORK_GROUPS,
  networkGroupOf,
  operationLabel,
  siteSearchText,
  type NetworkGroup,
  perfAppKey,
} from '@capybara-devtools/protocol';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isServerSession } from '../servers';
import { threadName } from '../threads';
import { BackChip } from '../components/BackChip';
import { EmptyMessage } from '../components/EmptyMessage';
import { HiddenNotice } from '../components/HiddenNotice';
import { ColumnHandle, ResizeHandle, useColumnWidth, usePaneWidth } from '../components/ResizeHandle';
import { SearchInput } from '../components/SearchInput';
import { useKeptFollow, useKeptScroll } from '../follow';
import {
  formatBytes,
  formatClock,
  formatDuration,
  isFetchOrXhr,
  makeMatcher,
  preflightFailed,
  requestType,
  responseErrors,
  responseSize,
  splitUrl,
  statusTone,
} from '../format';
import { ofSession, useKept } from '../keep';
import { useListKeys } from '../listKeys';
import { mayMock, useMockFilter, useMocks, useSidePane } from '../mocks';
import { readPref, writePref } from '../prefs';
import { forgetTrail, seekRow, useRevealed, useSoughtRow } from '../reveal';
import { clearSession, type NetworkEntry, type SessionState } from '../store';
import { MocksPane } from './network/MocksPane';
import { SendPane } from './network/SendPane';
import { MockTag, ResentTag } from './network/MockMarks';
import { RequestDetail } from './network/RequestDetail';
import { SocketDetail, type SocketEntry } from './network/SocketDetail';

type Filter = 'all' | 'fetch-xhr' | 'ws' | 'streams' | 'failed' | 'incoming' | 'outgoing' | 'pages' | 'actions' | 'routes';

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'fetch-xhr', label: 'Fetch/XHR' },
  { id: 'ws', label: 'WS' },
  { id: 'streams', label: 'Streams' },
  { id: 'failed', label: 'Failed' },
];

/** A server's: what it was asked, what it asked others, and for one that says so, what in it answered. */
const SERVER_FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'incoming', label: 'Incoming' },
  { id: 'outgoing', label: 'Outgoing' },
  { id: 'failed', label: 'Failed' },
];
const HANDLER_FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'pages', label: 'Pages' },
  { id: 'actions', label: 'Actions' },
  { id: 'routes', label: 'Routes' },
];

/** Where the browser says what each request is, the kinds are a row of their own and these two stay here. */
const TYPED_FILTERS = FILTERS.filter(({ id }) => id === 'streams' || id === 'failed');
const GROUP_KEY = 'capybara:network-group';
const DEV_KEY = 'capybara:network-dev-modules';
const NO_MODULES: ReadonlySet<string> = new Set();

function savedGroup(): NetworkGroup | 'all' {
  const saved = readPref(GROUP_KEY);
  return NETWORK_GROUPS.some(({ group }) => group === saved) ? (saved as NetworkGroup) : 'all';
}

const ROW_HEIGHT = 26;

function passes(entry: NetworkEntry, filter: Filter): boolean {
  switch (filter) {
    case 'fetch-xhr':
      return isFetchOrXhr(entry.initiator);
    case 'ws':
      return entry.initiator === 'websocket';
    case 'streams':
      return entry.stream !== undefined || entry.responseBody?.kind === 'stream';
    case 'incoming':
      return entry.incoming === true;
    case 'outgoing':
      return !entry.incoming;
    case 'pages':
      return entry.handler?.kind === 'page' || entry.handler?.kind === 'rsc' || entry.handler?.kind === 'prefetch';
    case 'actions':
      return entry.handler?.kind === 'action';
    case 'routes':
      return entry.handler?.kind === 'route';
    case 'failed':
      // Like get_network's errors: a GraphQL or JSON-RPC answer holding errors under a 200 counts.
      return ['error', 'warn'].includes(statusTone(entry));
    default:
      return true;
  }
}

/** Each request a server made after the one it made it for, where the rest stay by time. */
function nested(network: readonly NetworkEntry[]): NetworkEntry[] {
  const made = new Map<string, NetworkEntry[]>();
  const ids = new Set(network.map((entry) => entry.id));
  const own = network.filter((entry) => {
    if (entry.during === undefined || !ids.has(entry.during)) return true;
    const list = made.get(entry.during);
    if (list) list.push(entry);
    else made.set(entry.during, [entry]);
    return false;
  });
  return own.flatMap((entry) => [entry, ...(made.get(entry.id) ?? [])]);
}

// Entries are immutable, so the headers and bodies a search reads are joined once per entry.
const contentTexts = new WeakMap<NetworkEntry, string>();
function contentText(entry: NetworkEntry): string {
  let text = contentTexts.get(entry);
  if (text === undefined) {
    const headers = (record: Record<string, string> | undefined) =>
      Object.entries(record ?? {}).map(([name, value]) => `${name}: ${value}`);
    text = [
      ...headers(entry.requestHeaders),
      ...headers(entry.responseHeaders),
      entry.requestBody?.text,
      entry.responseBody?.text,
      entry.error,
      ...(entry.socket?.messages.map((message) => message.data.text) ?? []),
      ...(entry.stream?.events.map((event) => event.data) ?? []),
    ]
      .filter(Boolean)
      .join('\n');
    contentTexts.set(entry, text);
  }
  return text;
}

export function NetworkPanel({ session }: { session: SessionState }) {
  const { network, sites } = session;
  const sessionId = session.meta.info.id;
  const list = ofSession(sessionId, 'network');
  const [query, setQuery] = useKept('network:query', '');
  const [inContent, setInContent] = useKept('network:content', false);
  const [filter, setFilter] = useKept<Filter>('network:filter', 'all');
  const [group, setGroup] = useState<NetworkGroup | 'all'>(savedGroup);
  const [showDev, setShowDev] = useState(() => readPref(DEV_KEY) === 'shown');
  // While paused, requests after this seq wait out of the list, so it holds still.
  const [pausedAt, setPausedAt] = useKept<number | undefined>(`${list}:paused`, undefined);
  const [selectedId, setSelectedId] = useKept<string | null>(`${list}:selected`, null);
  // The request another tab asked for, which the list may leave out.
  const [jumpedId, setJumpedId] = useKept<string | null>(`${list}:jumped`, null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const pane = usePaneWidth('capybara:pane:network', 46);
  const host = useColumnWidth('capybara:column:network-host');
  const tableRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLSpanElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { info } = session.meta;
  const reactNative = (info.platform === 'ios' || info.platform === 'android') && !isFlutterSession(info);
  const upTo = useMemo(() => (pausedAt === undefined ? network : network.filter((entry) => entry.seq <= pausedAt)), [network, pausedAt]);
  // Pages read through Chrome: every kind of request the browser makes, which it names.
  const typed = useMemo(() => network.some((entry) => entry.resource !== undefined), [network]);
  const modules = useMemo(() => (typed ? devModules(network, info.url) : NO_MODULES), [typed, network, info.url]);
  const ofServer = isServerSession(session);
  const handled = useMemo(() => ofServer && network.some((entry) => entry.handler), [ofServer, network]);
  const filters = ofServer ? (handled ? [...SERVER_FILTERS.slice(0, 2), ...HANDLER_FILTERS, ...SERVER_FILTERS.slice(2)] : SERVER_FILTERS) : typed ? TYPED_FILTERS : FILTERS;
  // Chosen in another app, a filter this one has not is none.
  const shownFilter = filters.some(({ id }) => id === filter) ? filter : 'all';
  const shownGroup = typed ? group : 'all';
  const listed = useMemo(() => (ofServer ? nested(upTo) : upTo), [ofServer, upTo]);
  const mocks = useMocks(session);
  const [asked, setSidePane] = useSidePane();
  // A request of another app's, left unsent, waits for that app to be chosen again.
  const sidePane = asked !== null && typeof asked === 'object' && 'send' in asked && asked.send.app !== perfAppKey(info) ? null : asked;
  const mocking = sidePane !== null && typeof sidePane === 'object' && 'form' in sidePane;
  const [mockFilter, setMockFilter] = useMockFilter();
  const anyMocked = useMemo(() => network.some((entry) => entry.mock), [network]);
  const { threads } = session;
  const anyWorkers = useMemo(() => network.some((entry) => entry.thread), [network]);
  const [onlyWorkers, setOnlyWorkers] = useKept('network:workers', false);
  const fromWorkers = onlyWorkers && anyWorkers;

  const matcher = useMemo(() => makeMatcher(query), [query]);
  // What each part of the toolbar lets through, apart, to tell which of them hides a request.
  const lets = useMemo(
    () => ({
      group: (entry: NetworkEntry) => shownGroup === 'all' || networkGroupOf(entry) === shownGroup,
      modules: (entry: NetworkEntry) => showDev || !modules.has(entry.id),
      filter: (entry: NetworkEntry) => passes(entry, shownFilter),
      workers: (entry: NetworkEntry) => !fromWorkers || entry.thread !== undefined,
      mocked: (entry: NetworkEntry) => mockFilter === null || (mockFilter === 'all' ? entry.mock !== undefined : entry.mock?.rule === mockFilter.rule),
      query(entry: NetworkEntry) {
        if (!matcher) return true;
        const label = entry.operation ? ` ${operationLabel(entry.operation)}` : '';
        if (matcher.test(`${entry.method} ${entry.url} ${entry.status ?? ''}${label}`)) return true;
        // With headers and bodies, where in the code it was made too: `CartPage.tsx`, `loadCart`.
        return inContent && (matcher.test(contentText(entry)) || matcher.test(siteSearchText(callSiteOf({ sites }, entry))));
      },
    }),
    [sites, shownFilter, shownGroup, showDev, modules, matcher, inContent, mockFilter, fromWorkers],
  );
  const visible = useMemo(() => listed.filter((entry) => lets.group(entry) && lets.modules(entry) && lets.filter(entry) && lets.mocked(entry) && lets.workers(entry) && lets.query(entry)), [listed, lets]);
  const selected = selectedId ? network.find((entry) => entry.id === selectedId) : undefined;

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 15,
    getItemKey: (index) => visible[index]!.id,
    useFlushSync: false,
  });

  const { follow, onScroll, onWheel } = useKeptFollow(list, bodyRef, virtualizer.getTotalSize(), ROW_HEIGHT);
  const keepScroll = useKeptScroll(list, bodyRef, virtualizer, follow);
  const scrolled = () => {
    onScroll();
    keepScroll();
  };

  const keys = useMemo(() => visible.map((entry) => entry.id), [visible]);
  const shownIds = useMemo(() => new Set(keys), [keys]);
  useSoughtRow('network', bodyRef, keys, (index) => virtualizer.scrollToIndex(index, { align: 'center' }));
  const onRowKey = useListKeys({
    listRef: bodyRef,
    keys,
    scrollToIndex: (index) => virtualizer.scrollToIndex(index),
    onMove: (id) => pick(id),
    onActivate: (id) => pick(id === shownId ? null : id),
  });
  // Behind the Mocks pane, a press on the selected request brings its details back.
  const shownId = sidePane === null ? selectedId : null;
  const pick = (id: string | null) => {
    forgetTrail();
    setJumpedId(null);
    setSelectedId(id);
    setSidePane(null);
  };
  // The one row in the tab order: the selected one, else the first.
  const tabbable = selectedId !== null && keys.includes(selectedId) ? selectedId : keys[0];

  useRevealed('network', sessionId, ({ key }, back) => {
    if (!network.some((entry) => entry.id === key)) return;
    setSelectedId(key);
    if (!back) setJumpedId(key);
    setSidePane(null);
    seekRow('network', key, back);
  });
  const hides: Array<{ by: string; undo(): void }> = [];
  if (selected && jumpedId === selected.id && !keys.includes(selected.id)) {
    if (pausedAt !== undefined && selected.seq > pausedAt) hides.push({ by: 'Pause', undo: () => setPausedAt(undefined) });
    if (!lets.query(selected)) hides.push({ by: `the filter “${query}”`, undo: () => setQuery('') });
    if (!lets.filter(selected)) hides.push({ by: `the ${filters.find(({ id }) => id === shownFilter)?.label} filter`, undo: () => setFilter('all') });
    if (!lets.mocked(selected)) hides.push({ by: 'the Mocked filter', undo: () => setMockFilter(null) });
    if (!lets.workers(selected)) hides.push({ by: 'the Workers filter', undo: () => setOnlyWorkers(false) });
    if (!lets.group(selected)) hides.push({ by: `the ${NETWORK_GROUPS.find((known) => known.group === shownGroup)?.label} filter`, undo: () => setGroup('all') });
    if (!lets.modules(selected)) hides.push({ by: '“Hide the dev server’s modules”', undo: () => setShowDev(true) });
  }

  useEffect(() => writePref(GROUP_KEY, group === 'all' ? null : group), [group]);
  useEffect(() => writePref(DEV_KEY, showDev ? 'shown' : null), [showDev]);

  useEffect(() => {
    if (!selected && sidePane === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // What is being typed is not thrown away by one key.
      if (sidePane === null) setSelectedId(null);
      else if (sidePane === 'list') setSidePane(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected, setSelectedId, sidePane, setSidePane]);

  const resize = (
    <ResizeHandle
      container={layoutRef}
      width={pane.width}
      min={25}
      max={75}
      onChange={pane.setWidth}
      onCommit={pane.save}
      onReset={pane.reset}
      label="Resize the details pane"
    />
  );

  return (
    <section className="panel">
      <div className="toolbar">
        <BackChip tab="network" />
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={inContent ? 'Filter by URL, headers or body' : 'Filter by URL, method, status or operation'}
          invalid={matcher?.invalid}
        />
        <button
          type="button"
          className="chip"
          aria-pressed={inContent}
          title="Also match request and response headers, bodies and WebSocket messages"
          onClick={() => setInContent(!inContent)}
        >
          Headers &amp; bodies
        </button>
        <div className="chips">
          {typed && !ofServer
            ? filters.map(({ id, label }) => (
                <button key={id} type="button" className="chip" aria-pressed={shownFilter === id} onClick={() => setFilter(shownFilter === id ? 'all' : id)}>
                  {label}
                </button>
              ))
            : filters.map(({ id, label }) => (
                <button key={id} type="button" className="chip" aria-pressed={shownFilter === id} onClick={() => setFilter(id)}>
                  {label}
                </button>
              ))}
          {anyWorkers && (
            <button type="button" className="chip" aria-pressed={fromWorkers} title="Requests the page’s workers made" onClick={() => setOnlyWorkers(!onlyWorkers)}>
              Workers
            </button>
          )}
          {(anyMocked || mockFilter !== null) && (
            <button
              type="button"
              className="chip"
              aria-pressed={mockFilter !== null}
              title={mockFilter !== null && mockFilter !== 'all' ? `Those of ${mockFilter.label}` : 'Requests a mock rule was for'}
              onClick={() => setMockFilter(mockFilter === null ? 'all' : null)}
            >
              Mocked
            </button>
          )}
        </div>
        <span className="spacer" />
        <span className="note">
          {visible.length === listed.length ? `${listed.length} ${listed.length === 1 ? 'request' : 'requests'}` : `${visible.length} of ${listed.length}`}
          {pausedAt !== undefined && ` · paused, ${network.length - listed.length} new`}
        </span>
        {!ofServer && mayMock(session, mocks) && (
          <button
            type="button"
            className={`btn mocks-toggle${mocks.on > 0 ? ' on' : ''}`}
            aria-pressed={sidePane === 'list' || mocking}
            title="Answer, change, delay, fail or block the app’s requests"
            onClick={() => setSidePane(sidePane === 'list' || mocking ? null : 'list')}
          >
            Mocks{mocks.on > 0 && <span className="n">{mocks.on}</span>}
          </button>
        )}
        <button
          type="button"
          className="btn"
          aria-pressed={pausedAt !== undefined}
          title={pausedAt === undefined ? 'Stop adding new requests to the list' : 'Add the requests that came in meanwhile'}
          onClick={() => setPausedAt(pausedAt === undefined ? (network.at(-1)?.seq ?? 0) : undefined)}
        >
          {pausedAt === undefined ? 'Pause' : 'Resume'}
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => clearSession(sessionId, 'network')}
          disabled={network.length === 0}
          title="Clear the requests and WebSocket messages; sockets still open stay, and logs, state changes and performance entries too"
        >
          Clear
        </button>
      </div>
      {typed && (
        <div className="toolbar net-types">
          <fieldset className="chips" aria-label="Kinds of request">
            <button type="button" className="chip" aria-pressed={group === 'all'} onClick={() => setGroup('all')}>
              All
            </button>
            {NETWORK_GROUPS.map(({ group: id, label }) => (
              <button key={id} type="button" className="chip" aria-pressed={group === id} onClick={() => setGroup(id)}>
                {label}
              </button>
            ))}
          </fieldset>
          <span className="spacer" />
          {modules.size > 0 && (
            <label className="state-toggle net-dev-toggle" title="Modules the dev server serves one by one, which a production build bundles, and its hot-reload connection">
              <input type="checkbox" checked={!showDev} onChange={(event) => setShowDev(!event.target.checked)} />
              Hide the dev server’s modules <span className="n">({modules.size})</span>
            </label>
          )}
        </div>
      )}
      {session.meta.notes?.map((note) => (
        <p key={note} className="callout inline">
          {note}
        </p>
      ))}
      {session.meta.info.attachedLate && (
        <p className="callout inline">
          Capybara started reading this app at {formatClock(session.meta.info.startedAt)}, after it had started, so earlier requests
          are missing. {isFlutterSession(session.meta.info) ? 'Hot restart the app (R in flutter run)' : 'Reload the app'} to record
          them from the start.
        </p>
      )}

      <div
        ref={layoutRef}
        className={`network${selected || sidePane !== null ? ' with-detail' : ''}`}
        style={{ '--pane-width': `${pane.width}%` } as CSSProperties}
      >
        <div
          ref={tableRef}
          className="net-table"
          style={host.width ? ({ '--host-width': `${host.width}px` } as CSSProperties) : undefined}
        >
          <div className="net-head">
            <span>Status</span>
            <span>Method</span>
            <span>Path</span>
            <span ref={hostRef} className="resizable-column">
              Host
              <ColumnHandle
                target={hostRef}
                edge="start"
                inset={5}
                min={80}
                // The other columns, their gaps and a path of 160px stay.
                max={() => (tableRef.current?.clientWidth ?? 0) - 582}
                onChange={host.setWidth}
                onCommit={host.save}
                onReset={host.reset}
                value={host.width}
                label="Resize the path and host columns"
              />
            </span>
            <span>Type</span>
            <span className="num">Size</span>
            <span className="num">Time</span>
          </div>
          <HiddenNotice
            by={hides.map(({ by }) => by)}
            onShow={() => {
              for (const { undo } of hides) undo();
              seekRow('network', selectedId!);
            }}
          >
            The request shown here is hidden by
          </HiddenNotice>
          {network.length === 0 ? (
            <EmptyMessage title="No requests yet">
              {ofServer ? (
                <p>What this server is asked shows up here, and under each request what the server asked others to answer it. Requests to the dev server itself, as for its scripts, are left out.</p>
              ) : info.sdk.name === CHROME_SDK ? (
                <p>What the page loads shows up here: its documents, scripts, style sheets, images and fonts, its fetch and XHR requests, and its WebSockets.</p>
              ) : (
                <p>Requests made with fetch, XMLHttpRequest or axios, and WebSocket connections, show up here.</p>
              )}
              {reactNative &&
                (info.plugins?.includes('images') ? (
                  <p>Images that React Native's &lt;Image&gt; fails to load show up too; those that load do not.</p>
                ) : (
                  <p>Images that React Native's &lt;Image&gt; loads do not: native code loads them, and records none of them.</p>
                ))}
            </EmptyMessage>
          ) : (
            <div className="net-body" ref={bodyRef} role="listbox" aria-label="Requests" onScroll={scrolled} onWheel={onWheel}>
              <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualizer.getVirtualItems().map((item) => {
                  const entry = visible[item.index]!;
                  return (
                    <NetworkRow
                      key={item.key}
                      entry={entry}
                      thread={entry.thread === undefined ? undefined : threadName(threads, entry.thread)}
                      index={item.index}
                      top={item.start}
                      selected={entry.id === selectedId}
                      tabbable={entry.id === tabbable}
                      under={ofServer && entry.during !== undefined && shownIds.has(entry.during)}
                      onSelect={() => pick(entry.id === shownId ? null : entry.id)}
                      onKey={onRowKey}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {sidePane !== null && typeof sidePane === 'object' && 'send' in sidePane ? (
          <aside className="detail mocks" aria-label="Send a request">
            {resize}
            <SendPane
              key={sidePane.send.of}
              session={session}
              form={sidePane.send}
              onChange={(send) => setSidePane({ send })}
              onClose={() => setSidePane(null)}
              onSent={(id) => {
                setSidePane(null);
                setSelectedId(id);
                setJumpedId(id);
                seekRow('network', id);
              }}
            />
          </aside>
        ) : sidePane !== null ? (
          <MocksPane session={session} resize={resize} />
        ) : selected?.socket ? (
          <SocketDetail entry={selected as SocketEntry} session={session} onClose={() => setSelectedId(null)} resize={resize} />
        ) : (
          selected && (
            <RequestDetail key={selected.id} entry={selected} session={session} onClose={() => setSelectedId(null)} resize={resize} />
          )
        )}
      </div>
    </section>
  );
}

function NetworkRow({
  entry,
  thread,
  index,
  top,
  selected,
  tabbable,
  under,
  onSelect,
  onKey,
}: {
  entry: NetworkEntry;
  /** The worker that made it. */
  thread: string | undefined;
  index: number;
  top: number;
  selected: boolean;
  tabbable: boolean;
  /** A server made it for the request above. */
  under: boolean;
  onSelect: () => void;
  onKey: (event: ReactKeyboardEvent, index: number) => void;
}) {
  const { path, host } = splitUrl(entry.url);
  const tone = statusTone(entry);
  const errors = responseErrors(entry).length;
  // The operation says more than a query string, which a GraphQL GET fills with the whole query.
  const shownPath = entry.operation ? path.split('?')[0] : path;
  const hops = entry.redirects?.length ?? 0;
  const preflightRefused = preflightFailed(entry);
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      data-row={entry.id}
      className={`net-row tone-${tone}${selected ? ' selected' : ''}${under ? ' under' : ''}`}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      onClick={onSelect}
      onKeyDown={(event) => onKey(event, index)}
      title={entry.url}
    >
      <span className="net-status" title={entry.oneWay && entry.queued === false ? 'The browser did not queue this beacon, as past 64 KB' : undefined}>
        {statusCell(entry)}
      </span>
      <span>{entry.method}</span>
      <span className="net-path">
        {shownPath || '/'}
        {entry.operation && <span className="net-op">{operationLabel(entry.operation)}</span>}
        {entry.handler?.name && <span className="net-op">{entry.handler.name}</span>}
        {entry.cache && entry.cache.status !== 'skip' && <span className="net-tag">cache {entry.cache.status}</span>}
        {errors > 0 && <span className="net-op-errors">{errors === 1 ? '1 error' : `${errors} errors`}</span>}
        {hops > 0 && <span className="net-tag">{hops === 1 ? '1 redirect' : `${hops} redirects`}</span>}
        {entry.preflight && <span className={`net-tag${preflightRefused ? ' warn' : ''}`}>{preflightRefused ? 'preflight failed' : 'preflight'}</span>}
        {thread !== undefined && (
          <span className="net-tag" title={`Made in the worker ${thread}`}>
            {thread}
          </span>
        )}
        {entry.resent && <ResentTag />}
        {entry.mock && <MockTag mock={entry.mock} />}
        {entry.throttled && (
          <span className="net-tag slowed" title="Capybara’s network throttling added to its time">
            slowed
          </span>
        )}
      </span>
      <span className="muted">{host}</span>
      <span className="muted">{requestType(entry)}</span>
      <span className="num muted">{formatBytes(responseSize(entry))}</span>
      <span className="num">{entry.streaming ? 'streaming' : entry.state === 'open' ? 'open' : formatDuration(entry.duration)}</span>
    </div>
  );
}

/** What the Status column says: the status code, or what a request without one is doing. */
function statusCell(entry: NetworkEntry): string | number | undefined {
  // "not queued" does not fit the column; the row's title and the detail say it in full.
  if (entry.oneWay) return entry.queued === false ? 'refused' : 'sent';
  if (entry.loaded) return 'loaded';
  // An image that failed with a status, as a 403: the status says more than "failed".
  if (entry.state === 'failed') return entry.status ?? failedLabel(entry);
  if (entry.initiator === 'eventsource') return entry.state === 'open' ? 'open' : entry.state === 'pending' ? 'connecting' : 'closed';
  if (entry.state === 'pending') return entry.streaming ? entry.status : 'pending';
  return entry.status;
}

function failedLabel(entry: NetworkEntry): string {
  const { failure } = entry;
  if (failure?.aborted) return 'cancelled';
  if (failure?.timeout) return 'timeout';
  if (failure?.cause === 'offline') return 'offline';
  if (failure?.cause === 'csp' || failure?.cause === 'mixed-content') return 'blocked';
  return 'failed';
}
