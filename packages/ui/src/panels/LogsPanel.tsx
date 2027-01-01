import { callSiteOf, handlerLabel, isFlutterSession, isPubPackage, originalOf, siteLabel, siteLines, siteSearchText, type LogLevel, type Matcher, type SiteFrame, type SiteInfo, type ThreadView } from '@capybara-devtools/protocol';
import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Around, AroundFold } from '../components/Around';
import { BackChip } from '../components/BackChip';
import { CopyButton } from '../components/CopyButton';
import { DartPackagesContext } from '../components/DartStack';
import { EmptyMessage } from '../components/EmptyMessage';
import { HiddenNotice } from '../components/HiddenNotice';
import { JsonTree, treeKeyDown } from '../components/JsonTree';
import { JsStackRows, SessionIdContext } from '../components/JsStack';
import { LogTable } from '../components/LogTable';
import { SearchInput } from '../components/SearchInput';
import { SiteLabelView } from '../components/SiteLabel';
import { keptSizes, useKeptFollow, useKeptScroll } from '../follow';
import { ofSession, useKept } from '../keep';
import { useListKeys } from '../listKeys';
import { forgetTrail, reveal, seekRow, useRevealed, useSoughtRow } from '../reveal';
import { formatLogMessage, formatTime, splitUrl, isExpandable, LOG_SOURCE_LABELS, logEntryText, makeMatcher } from '../format';
import { isServerSession, useServers } from '../servers';
import { PAGE_THREAD, threadName, threadNames, threadTitle } from '../threads';
import { open } from '../source/Source';
import { canOpenFiles, clearSession, useStore, type LogEntry, type SessionState } from '../store';

const LEVELS: Array<{ level: LogLevel; label: string }> = [
  { level: 'error', label: 'Errors' },
  { level: 'warn', label: 'Warnings' },
  { level: 'info', label: 'Info' },
  { level: 'log', label: 'Logs' },
  { level: 'debug', label: 'Debug' },
];

const isGroup = (entry: LogEntry) => entry.method === 'group' || entry.method === 'groupCollapsed';
/** The groups an entry is in, the innermost first: the ones a jump to it opens. */
function groupsOf(logs: readonly LogEntry[], index: number): LogEntry[] {
  const groups: LogEntry[] = [];
  let depth = logs[index]?.depth ?? 0;
  for (let i = index - 1; i >= 0 && depth > 0; i--) {
    const entry = logs[i]!;
    if (!isGroup(entry) || (entry.depth ?? 0) >= depth) continue;
    groups.push(entry);
    depth = entry.depth ?? 0;
  }
  return groups;
}
/** `toggled` holds the groups opened or closed by hand; console.groupCollapsed() starts closed. */
const groupOpen = (entry: LogEntry, toggled: ReadonlySet<number>) => (entry.method === 'group') !== toggled.has(entry.seq);
/** A group opens its entries, other entries their objects, where they were called from, and what a server logged them for; a table shows its data already. */
const canExpand = (entry: LogEntry, site: SiteInfo | undefined) =>
  isGroup(entry) || site !== undefined || entry.during !== undefined || entry.env !== undefined || (entry.method !== 'table' && entry.args.some(isExpandable));

// Entries are immutable, so the text used for filtering is built once per entry.
const searchTexts = new WeakMap<LogEntry, string>();
const NONE: ReadonlySet<never> = new Set();
function searchText(entry: LogEntry): string {
  let text = searchTexts.get(entry);
  if (text === undefined) {
    text = `${formatLogMessage(entry.args)}\n${JSON.stringify(entry.args)}`;
    searchTexts.set(entry, text);
  }
  return text;
}

/** A filter also finds what was logged from a file or function: `CartPage.tsx`, `addToCart`. */
const matches = (entry: LogEntry, matcher: Matcher | null, sites: SessionState['sites']) =>
  !matcher || matcher.test(searchText(entry)) || matcher.test(siteSearchText(callSiteOf({ sites }, entry)));

export function LogsPanel({ session }: { session: SessionState }) {
  const sessionId = session.meta.info.id;
  const list = ofSession(sessionId, 'logs');
  const [query, setQuery] = useKept('logs:query', '');
  const [hidden, setHidden] = useKept<ReadonlySet<LogLevel>>('logs:hidden', NONE);
  const { threads } = session;
  const names = useMemo(() => threadNames(threads), [threads]);
  const [hiddenThreads, setHiddenThreads] = useKept<ReadonlySet<string>>(`${list}:hidden-threads`, NONE);
  const inShown = useCallback((entry: LogEntry) => hiddenThreads.size === 0 || !hiddenThreads.has(threadName(threads, entry.thread) ?? PAGE_THREAD), [hiddenThreads, threads]);
  const [withoutReplayed, setWithoutReplayed] = useKept('logs:without-replayed', false);
  const [expanded, setExpanded] = useKept<ReadonlySet<number>>(`${list}:expanded`, NONE);
  const [toggledGroups, setToggledGroups] = useKept<ReadonlySet<number>>(`${list}:groups`, NONE);
  // The entry another tab asked for, listed whatever the filter says: what there is to see of it is in its row.
  const [markedSeq, setMarkedSeq] = useKept<number | null>(`${list}:marked`, null);
  const listRef = useRef<HTMLDivElement>(null);
  const { logs, sites } = session;
  const siteOf = (entry: LogEntry) => callSiteOf(session, entry);

  const matcher = useMemo(() => makeMatcher(query), [query]);
  const counts = useMemo(() => {
    const result: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, log: 0, debug: 0 };
    for (const entry of logs) result[entry.level]++;
    return result;
  }, [logs]);
  const replayed = useMemo(() => logs.filter((entry) => entry.env !== undefined).length, [logs]);
  const visible = useMemo(() => {
    const shown: LogEntry[] = [];
    // The entries after a closed group's line and deeper than it are in the group. A search shows every match.
    let closedAt: number | undefined;
    for (const entry of logs) {
      const depth = entry.depth ?? 0;
      if (closedAt !== undefined && !matcher) {
        if (depth > closedAt) continue;
        closedAt = undefined;
      }
      if (isGroup(entry) && !groupOpen(entry, toggledGroups)) closedAt = depth;
      if (entry.seq === markedSeq || (!hidden.has(entry.level) && inShown(entry) && !(withoutReplayed && entry.env !== undefined) && matches(entry, matcher, sites))) shown.push(entry);
    }
    return shown;
  }, [logs, sites, hidden, inShown, withoutReplayed, matcher, toggledGroups, markedSeq]);

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 25,
    overscan: 12,
    getItemKey: (index) => visible[index]!.seq,
    initialMeasurementsCache: useMemo(() => keptSizes(list), [list]),
    // flushSync during measurement warns under React 19.
    useFlushSync: false,
  });

  const { follow, setFollow, onScroll, onWheel } = useKeptFollow(list, listRef, virtualizer.getTotalSize(), 32);
  const keepScroll = useKeptScroll(list, listRef, virtualizer, follow);
  const seqs = useMemo(() => visible.map((entry) => entry.seq), [visible]);
  useSoughtRow('logs', listRef, seqs, (index) => virtualizer.scrollToIndex(index, { align: 'center' }));

  // The keyboard moves between the entries, and only the current one is in the tab order: its line, or for one with
  // nothing to open, its Around button.
  const [activeSeq, setActiveSeq] = useState<number | null>(null);

  const toggleLevel = (level: LogLevel) => {
    const next = new Set(hidden);
    if (next.has(level)) next.delete(level);
    else next.add(level);
    setHidden(next);
  };

  const toggleRow = (seq: number) => {
    const next = new Set(expanded);
    if (next.has(seq)) next.delete(seq);
    else next.add(seq);
    setExpanded(next);
  };

  const toggleGroup = (seq: number) =>
    setToggledGroups((current) => {
      const next = new Set(current);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });

  // Following keeps the newest entry in view as it opens, but would scroll any other one away until its first line
  // left the list. Opening those stops following and scrolls only as far as the entry needs.
  const [revealSeq, setRevealSeq] = useState<number | null>(null);
  const revealing = useRef(false);
  const toggleEntry = (entry: LogEntry) => {
    forgetTrail();
    if (entry.seq !== markedSeq) setMarkedSeq(null);
    if (!follow || entry.seq !== visible[visible.length - 1]?.seq) {
      setFollow(false);
      setRevealSeq(entry.seq);
    }
    if (isGroup(entry)) toggleGroup(entry.seq);
    else toggleRow(entry.seq);
  };
  useLayoutEffect(() => {
    const list = listRef.current;
    if (revealSeq === null || !list) return;
    setRevealSeq(null);
    const row = list.querySelector(`[data-row="${revealSeq}"]`)?.closest('.log-row');
    if (!row) return;
    const view = list.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const by = box.top < view.top ? box.top - view.top : Math.min(Math.max(0, box.bottom - view.bottom), box.top - view.top);
    if (by === 0) return;
    // The rows below have not moved down yet, so this scroll may reach the bottom without being there.
    revealing.current = true;
    list.scrollTop += by;
    requestAnimationFrame(() => {
      revealing.current = false;
    });
  }, [revealSeq]);

  const onLineKey = useListKeys({
    listRef,
    keys: seqs,
    scrollToIndex: (index) => virtualizer.scrollToIndex(index),
    onMove: setActiveSeq,
    onActivate: (seq) => {
      const entry = visible.find((candidate) => candidate.seq === seq);
      if (entry) toggleEntry(entry);
    },
  });
  const tabbable = activeSeq !== null && seqs.includes(activeSeq) ? activeSeq : seqs[0];

  // The same functions on every render, as onLineKey is, so the rows stay memoized while the list scrolls.
  const latestToggle = useRef(toggleEntry);
  useLayoutEffect(() => {
    latestToggle.current = toggleEntry;
  });
  const onToggle = useCallback((entry: LogEntry) => {
    setActiveSeq(entry.seq);
    latestToggle.current(entry);
  }, []);
  useRevealed('logs', sessionId, ({ key }, back) => {
    const index = logs.findIndex((entry) => String(entry.seq) === key);
    const entry = logs[index];
    if (!entry) return;
    setActiveSeq(entry.seq);
    seekRow('logs', entry.seq, back);
    if (back) return;
    for (const group of groupsOf(logs, index)) if (!groupOpen(group, toggledGroups)) toggleGroup(group.seq);
    if (!isGroup(entry) && canExpand(entry, siteOf(entry)) && !expanded.has(entry.seq)) setExpanded(new Set([...expanded, entry.seq]));
    setMarkedSeq(entry.seq);
  });
  const marked = markedSeq === null ? undefined : logs.find((entry) => entry.seq === markedSeq);
  const unmatched = marked !== undefined && !matches(marked, matcher, sites);
  const outside = [...(unmatched ? [`the filter “${query}”`] : []), ...(marked && hidden.has(marked.level) ? ['the levels shown'] : [])];
  const showAround = () => {
    if (!marked) return;
    if (unmatched) setQuery('');
    if (hidden.has(marked.level)) toggleLevel(marked.level);
    seekRow('logs', marked.seq);
  };

  const canEdit = useStore((state) => canOpenFiles(state, sessionId));
  const openSite = useCallback((frame: SiteFrame) => void open(sessionId, frame), [sessionId]);

  return (
    <DartPackagesContext.Provider value={session.meta.info.dartPackages}>
      <SessionIdContext.Provider value={sessionId}>
        <section className="panel">
          <div className="toolbar">
            <BackChip tab="logs" />
            <SearchInput value={query} onChange={setQuery} placeholder="Filter logs (text or /regex/)" invalid={matcher?.invalid} />
            <div className="chips">
              {LEVELS.map(({ level, label }) => (
                <button
                  key={level}
                  type="button"
                  className={`chip chip-${level}`}
                  aria-pressed={!hidden.has(level)}
                  onClick={() => toggleLevel(level)}
                >
                  {label} <span className="n">{counts[level]}</span>
                </button>
              ))}
              {names.length > 0 &&
                [PAGE_THREAD, ...names].map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="chip chip-thread"
                    aria-pressed={!hiddenThreads.has(name)}
                    title={name === PAGE_THREAD ? 'What the page itself logged' : `What the worker ${name} logged`}
                    onClick={() => {
                      const next = new Set(hiddenThreads);
                      if (!next.delete(name)) next.add(name);
                      setHiddenThreads(next);
                    }}
                  >
                    {name}
                  </button>
                ))}
              {replayed > 0 && (
                <button
                  type="button"
                  className="chip"
                  aria-pressed={!withoutReplayed}
                  title="What server components logged, which React repeats in the page"
                  onClick={() => setWithoutReplayed(!withoutReplayed)}
                >
                  From the server <span className="n">{replayed}</span>
                </button>
              )}
            </div>
            <span className="spacer" />
            <span className="note">
              {visible.length === logs.length ? `${logs.length} entries` : `${visible.length} of ${logs.length}`}
            </span>
            <CopyButton
              className="btn"
              label={visible.length === logs.length ? 'Copy all logs as text' : 'Copy the logs that match the filters as text'}
              text={() => visible.map((entry) => logEntryText(entry, siteLabel(siteOf(entry))?.where)).join('\n')}
              toast={`Copied ${visible.length} log ${visible.length === 1 ? 'entry' : 'entries'} to the clipboard`}
              disabled={visible.length === 0}
            >
              {visible.length === logs.length ? 'Copy all' : `Copy ${visible.length}`}
            </CopyButton>
            <button
              type="button"
              className="btn"
              onClick={() => clearSession(sessionId, 'logs')}
              disabled={logs.length === 0}
              title="Clear the logs; requests, state changes and performance entries stay"
            >
              Clear
            </button>
          </div>

          <HiddenNotice by={outside} action="Clear the filter" onShow={showAround}>
            The marked entry does not match
          </HiddenNotice>
          <div className="list-wrap">
            {logs.length === 0 ? (
              <EmptyMessage title="No logs yet">
                <p>
                  {isServerSession(session)
                    ? 'What the server’s code writes with the console shows up here, and its errors, each with the request it was for.'
                    : isPubPackage(session.meta.info.sdk.name)
                    ? 'What the app prints with print or debugPrint, logs with Capybara.log, and its errors show up here. developer.log does not: send a logger\'s records on with Capybara.log.'
                    : isFlutterSession(session.meta.info)
                      ? 'What the app prints with print, debugPrint or developer.log shows up here, and so do Flutter errors.'
                      : 'Anything the app writes with console.log, console.warn or console.error shows up here.'}
                </p>
              </EmptyMessage>
            ) : (
              <div
                className="log-list"
                ref={listRef}
                onScroll={() => {
                  if (!revealing.current) onScroll();
                  keepScroll();
                }}
                onWheel={onWheel}
              >
                <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                  {virtualizer.getVirtualItems().map((item) => {
                    const entry = visible[item.index]!;
                    return (
                      <div
                        key={item.key}
                        data-index={item.index}
                        ref={virtualizer.measureElement}
                        className={`log-row level-${entry.level}${entry.seq === markedSeq ? ' marked' : ''}`}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${item.start}px)`,
                          ...(entry.depth && ({ '--depth': entry.depth } as CSSProperties)),
                        }}
                      >
                        <LogRow
                          entry={entry}
                          site={siteOf(entry)}
                          thread={entry.thread === undefined ? undefined : (threads[entry.thread] ?? null)}
                          index={item.index}
                          expanded={isGroup(entry) ? groupOpen(entry, toggledGroups) : expanded.has(entry.seq)}
                          tabbable={entry.seq === tabbable}
                          onToggle={onToggle}
                          onKey={onLineKey}
                          onOpenSite={canEdit ? openSite : undefined}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {!follow && visible.length > 0 && (
              <button type="button" className="btn primary jump" onClick={() => setFollow(true)}>
                ↓ Jump to latest
              </button>
            )}
          </div>
        </section>
      </SessionIdContext.Provider>
    </DartPackagesContext.Provider>
  );
}

/** `expanded` opens a group's entries for a group, and the objects of any other entry. */
const LogRow = memo(function LogRow({
  entry,
  site,
  thread,
  index,
  expanded,
  tabbable,
  onToggle,
  onKey,
  onOpenSite,
}: {
  entry: LogEntry;
  /** Where it was logged from; a new object only when the server maps it, so rows stay memoized. */
  site: SiteInfo | undefined;
  /** The worker that logged it; null for one nothing is known of. */
  thread: ThreadView | null | undefined;
  index: number;
  expanded: boolean;
  tabbable: boolean;
  onToggle: (entry: LogEntry) => void;
  onKey: (event: KeyboardEvent, index: number) => void;
  /** Given where the server may open files in the editor. */
  onOpenSite: ((frame: SiteFrame) => void) | undefined;
}) {
  const group = isGroup(entry);
  const openable = canExpand(entry, site);
  const source = entry.env ?? LOG_SOURCE_LABELS[entry.source];
  const label = siteLabel(site, entry.siteSkipped);
  const sessionId = useContext(SessionIdContext);
  const request = entry.request;
  const line = (
    <>
      <span className="log-time">{formatTime(entry.ts)}</span>
      {openable ? <span className={`caret${expanded ? ' open' : ''}`} /> : <span className="caret-space" />}
      <span className="log-message">
        {thread !== undefined && (
          <>
            <span className="thread-tag" title={threadTitle(thread ?? undefined)}>
              {thread?.name ?? 'worker'}
            </span>{' '}
          </>
        )}
        {formatLogMessage(entry.args)}
      </span>
      {source && (
        <span className={`log-source${entry.env ? ' env' : ''}`} title={entry.env && `Logged on the server (${entry.env}); React repeats it in the page`}>
          {source}
        </span>
      )}
      {/* What the browser reported about a request: the request says more than where the page called it. */}
      {request && sessionId ? (
        <button
          type="button"
          className="log-site log-request"
          tabIndex={tabbable ? 0 : -1}
          title="Show this request in the Network tab"
          onClick={(event) => {
            event.stopPropagation();
            reveal(sessionId, { tab: 'network', key: request }, { tab: 'logs', key: String(entry.seq) });
          }}
        >
          Show request
        </button>
      ) : (
        label && <SiteLabelView label={label} tabbable={tabbable} onOpen={onOpenSite} />
      )}
      {/* An entry with nothing to open has no details for it to sit in. */}
      {!openable && sessionId && (
        <button
          type="button"
          className="log-around"
          aria-expanded={expanded}
          tabIndex={tabbable ? 0 : -1}
          data-row={entry.seq}
          title="What else happened around this entry"
          onClick={() => onToggle(entry)}
          onKeyDown={(event) => onKey(event, index)}
        >
          Around
        </button>
      )}
      <CopyButton label="Copy this log entry" text={() => logEntryText(entry, label?.where)} />
    </>
  );
  return (
    <>
      {openable ? (
        // biome-ignore lint/a11y/useSemanticElements: it holds the entry's copy button, which a <button> cannot
        <div
          className={`log-line clickable${group ? ' log-group' : ''}`}
          role="button"
          aria-expanded={expanded}
          tabIndex={tabbable ? 0 : -1}
          data-row={entry.seq}
          onClick={() => onToggle(entry)}
          onKeyDown={(event) => onKey(event, index)}
        >
          {line}
        </div>
      ) : (
        <div className="log-line">{line}</div>
      )}
      {entry.method === 'table' && (
        <div className="log-details">
          <LogTable data={entry.args[0]} columns={entry.args[1]} />
        </div>
      )}
      {expanded && !openable && sessionId && (
        <div className="log-details">
          <Around sessionId={sessionId} anchor={{ tab: 'logs', key: String(entry.seq) }} title="Around this" />
        </div>
      )}
      {expanded && openable && !group && (
        <div className="log-details">
          {entry.args.filter(isExpandable).map((arg, index) => (
            <JsonTree key={index} value={arg} expandDepth={1} />
          ))}
          {site && <CalledFrom site={site} />}
          {entry.during && sessionId && <AnsweredFor sessionId={sessionId} entry={entry} during={entry.during} />}
          {entry.env && sessionId && <Original sessionId={sessionId} entry={entry} />}
          {sessionId && <AroundFold sessionId={sessionId} anchor={{ tab: 'logs', key: String(entry.seq) }} />}
        </div>
      )}
    </>
  );
});

/** On a server: the request it logged this while answering. */
function AnsweredFor({ sessionId, entry, during }: { sessionId: string; entry: LogEntry; during: string }) {
  const request = useStore((state) => state.sessions[sessionId]?.network.find((one) => one.id === during));
  if (!request) return null;
  const handler = handlerLabel(request);
  return (
    <p className="log-link">
      While answering{' '}
      <button type="button" className="link-button" onClick={() => reveal(sessionId, { tab: 'network', key: during }, { tab: 'logs', key: String(entry.seq) })}>
        {request.method} {splitUrl(request.url).path || '/'}
      </button>
      {handler && <span className="note"> · {handler}</span>}
    </p>
  );
}

/** In a page: the same log in its server's session, which knows the request it was for and where it was written. */
function Original({ sessionId, entry }: { sessionId: string; entry: LogEntry }) {
  const servers = useServers();
  const found = useMemo(() => originalOf(entry, servers), [entry, servers]);
  if (!found) return null;
  return (
    <p className="log-link">
      Logged on the server.{' '}
      <button type="button" className="link-button" onClick={() => reveal(found.session, { tab: 'logs', key: String(found.log.seq) }, { tab: 'logs', key: String(entry.seq) }, sessionId)}>
        Show it in the server’s logs →
      </button>
    </p>
  );
}

/** Where a log was written, and the calls that led there: the app's frames open, the rest folded. */
function CalledFrom({ site }: { site: SiteInfo }) {
  const lines = siteLines(site);
  return (
    <section className="log-called" aria-label="Called from">
      <div className="log-called-head">
        Called from
        {!site.mapped && <span className="t-muted"> (finding the source files…)</span>}
      </div>
      {lines.length > 0 ? (
        <div className="tree" role="tree" tabIndex={-1} onKeyDown={treeKeyDown}>
          <JsStackRows lines={lines} depth={0} />
        </div>
      ) : (
        <div className="t-muted">The stack could not be read.</div>
      )}
    </section>
  );
}
