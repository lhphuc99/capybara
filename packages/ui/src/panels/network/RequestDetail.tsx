import type { ReactNode } from 'react';
import { Around } from '../../components/Around';
import { CopyButton } from '../../components/CopyButton';
import { formatDuration, formatTime, requestType, responseErrors, toCurl } from '../../format';
import { ownServerSide, type BodyPreview, type ServerSide } from '@capybara-devtools/protocol';
import { ofSession, useKept } from '../../keep';
import { isMockable, useMocks, useSidePane } from '../../mocks';
import { mayResend, sendFormOf, useResend } from '../../resend';
import { isServerSession, useServerSide } from '../../servers';
import { useStore, type NetworkEntry, type SessionState } from '../../store';
import { LazyBody, PreflightSection, RedirectsSection } from './BrowserSections';
import { CookiesTab } from './CookiesTab';
import { BodyView, KeyValues } from './DetailSections';
import { FailureView } from './FailureView';
import { InitiatorTab } from './InitiatorTab';
import { MockLine, ResentLine } from './MockMarks';
import { MockMenu } from './MockMenu';
import { GraphqlRequest, OperationErrors, queryRows } from './OperationView';
import { threadTitle } from '../../threads';
import { ServerTab } from './ServerTab';
import { NoStreamEvents, StreamEvents, StreamResponse, type StreamEntry } from './StreamEvents';
import { TimingTab } from './TimingTab';

type DetailTab = 'events' | 'headers' | 'cookies' | 'request' | 'response' | 'server' | 'timing' | 'initiator' | 'around';

const TAB_LABELS: Record<DetailTab, string> = {
  events: 'Events',
  headers: 'Headers',
  cookies: 'Cookies',
  request: 'Request',
  response: 'Response',
  server: 'Server',
  timing: 'Timing',
  initiator: 'Initiator',
  around: 'Around',
};

/**
 * An EventSource has events and no body; a beacon has no response; a body that streamed has events first. An image
 * React Native's native code loaded has no initiator in the app's code.
 */
function tabsOf(entry: NetworkEntry, side: ServerSide | undefined, server: boolean): DetailTab[] {
  const served: DetailTab[] = side ? ['server'] : [];
  // Node tells of a server's requests without their bodies, or where in the code they were made.
  if (server) return entry.incoming ? ['server', 'headers', 'around'] : ['headers', ...served, 'around'];
  // Only the browser tells which cookies went with a request: pages read through Chrome.
  const headers: DetailTab[] = entry.cookies?.length || entry.setCookies?.length ? ['headers', 'cookies'] : ['headers'];
  if (entry.initiator === 'eventsource') return ['events', ...headers, 'initiator', 'around'];
  if (entry.observed === 'events') return ['headers', 'response', 'around'];
  if (entry.oneWay) return [...headers, 'request', 'initiator', 'around'];
  const streamed = entry.stream !== undefined || entry.responseBody?.kind === 'stream';
  return [...(streamed ? (['events'] as const) : []), ...headers, 'request', 'response', ...served, 'timing', 'initiator', 'around'];
}

export function RequestDetail({
  entry,
  session,
  onClose,
  resize,
}: {
  entry: NetworkEntry;
  session: SessionState;
  onClose: () => void;
  resize: ReactNode;
}) {
  const found = useServerSide(entry);
  const side = found ?? ownServerSide(entry, session);
  const ofServer = isServerSession(session);
  const tabs = tabsOf(entry, side, ofServer);
  const [chosen, setTab] = useKept<DetailTab>(ofSession(session.meta.info.id, `network:tab:${entry.id}`), () => (tabs.includes('events') ? 'events' : entry.oneWay ? 'request' : ofServer ? tabs[0]! : 'response'));
  const tab = tabs.includes(chosen) ? chosen : tabs[0]!;
  const serverVersion = useStore((s) => s.server?.version);
  const mockable = isMockable(entry, useMocks(session));
  const resendable = mayResend(entry, session);
  const { refused } = useResend(session);
  const [, setSidePane] = useSidePane();

  return (
    <aside className="detail">
      {resize}
      <div className={`detail-head${tabs.length + (mockable ? 1 : 0) + (resendable ? 1 : 0) > 6 ? ' crowded' : ''}`}>
        <div className="subtabs" role="tablist">
          {tabs.map((id) => (
            <button key={id} type="button" role="tab" className="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
              {id === 'server' && ofServer && entry.incoming ? 'Work' : TAB_LABELS[id]}
            </button>
          ))}
        </div>
        <div className="pane-actions">
          {resendable && (
            <button type="button" className="btn small" disabled={refused !== undefined} title={refused ?? 'Have the app send this request again, as it is or changed'} onClick={() => setSidePane({ send: sendFormOf(entry, session) })}>
              Resend
            </button>
          )}
          {mockable && <MockMenu entry={entry} session={session} />}
          <CopyButton
            className="btn small"
            label="Copy as a cURL command"
            text={() => toCurl(entry).command}
            toast={() => toCurl(entry).note ?? 'Copied to clipboard'}
          >
            <span className="copy-curl">Copy cURL</span>
          </CopyButton>
          <button type="button" className="btn small icon" onClick={onClose} aria-label="Close details">
            ✕
          </button>
        </div>
      </div>
      {entry.resent && <ResentLine resent={entry.resent} session={session} />}
      {entry.mock && <MockLine mock={entry.mock} session={session} />}
      {tab === 'events' &&
        (entry.stream ? <StreamEvents entry={entry as StreamEntry} /> : <NoStreamEvents session={session} serverVersion={serverVersion} />)}
      <div className="detail-body" hidden={tab === 'events'}>
        {tab === 'headers' && <HeadersTab entry={entry} thread={entry.thread === undefined ? undefined : threadTitle(session.threads[entry.thread])} />}
        {tab === 'cookies' && <CookiesTab entry={entry} />}
        {tab === 'request' &&
          (entry.operation?.kind === 'graphql' ? (
            <GraphqlRequest entry={entry} operation={entry.operation} />
          ) : (
            <BodyView body={entry.requestBody} empty="No request body" />
          ))}
        {tab === 'response' &&
          (entry.state === 'failed' ? (
            <FailureView entry={entry} session={session} />
          ) : entry.state === 'pending' && !entry.streaming ? (
            <p className="note">Waiting for the response…</p>
          ) : entry.responseBody?.lazy ? (
            <LazyBody entry={entry} session={session} />
          ) : (
            <>
              {entry.streaming && <p className="note">Still arriving; this is what has come so far.</p>}
              {entry.operation && <OperationErrors errors={responseErrors(entry)} operation={entry.operation} status={entry.status} />}
              {entry.stream && <StreamResponse entry={entry as StreamEntry} />}
              {/* An event stream's body is its events, shown above and in the Events tab. */}
              {!(entry.stream && entry.responseBody?.kind === 'stream') && (
                <BodyView body={entry.responseBody ?? arrivedSoFar(entry)} empty={entry.streaming ? 'Nothing has arrived yet' : 'No response body'} copyable />
              )}
            </>
          ))}
        {tab === 'server' && side && <ServerTab entry={entry} side={side} sessionId={session.meta.info.id} />}
        {tab === 'timing' && <TimingTab entry={entry} session={session} />}
        {tab === 'initiator' && <InitiatorTab entry={entry} session={session} />}
        {tab === 'around' && <Around sessionId={session.meta.info.id} anchor={{ tab: 'network', key: entry.id }} />}
      </div>
    </aside>
  );
}

/** The text a body still arriving has brought so far, from its parts, until the last response carries all of it. */
function arrivedSoFar(entry: NetworkEntry): BodyPreview | undefined {
  const stream = entry.stream;
  if (!entry.streaming || !stream || stream.format === 'sse' || stream.events.length === 0) return undefined;
  const text = stream.events.map((event) => event.data).join(stream.format === 'ndjson' ? '\n' : '');
  return { kind: 'text', text, size: stream.bytes, contentType: entry.responseHeaders?.['content-type'] ?? entry.responseHeaders?.['Content-Type'] };
}

function statusText(entry: NetworkEntry): string {
  if (entry.loaded) return 'Loaded; React Native does not tell the status';
  if (entry.observed === 'events' && entry.state === 'failed') return `Failed${entry.status ? ` with ${entry.status}` : ''}: ${entry.error ?? ''}`;
  if (entry.oneWay) return entry.queued === false ? 'Not queued: the browser would not take it, as past 64 KB' : 'Queued by the browser; a beacon gets no response';
  if (entry.initiator === 'eventsource') {
    if (entry.state === 'open') return 'Open';
    if (entry.state === 'pending') return entry.stream?.reconnects ? 'Connecting again' : 'Connecting';
    return entry.state === 'failed' ? `Failed: ${entry.error ?? ''}` : 'Closed';
  }
  if (entry.state === 'pending') return entry.streaming ? `${entry.status ?? ''} ${entry.statusText ?? ''} (body still arriving)`.trim() : 'Pending';
  if (entry.state === 'failed') return `Failed: ${entry.error ?? ''}`;
  return `${entry.status ?? ''} ${entry.statusText ?? ''}`.trim();
}

/** What the server sent when the page saw otherwise: an answer CORS kept from it, or a 304 the browser answered from its cache. */
function serverAnswer(entry: NetworkEntry): string | undefined {
  const status = entry.wireStatus;
  if (status === undefined) return undefined;
  if (entry.state === 'failed') return `${status}, which the browser kept from the page`;
  if (status === entry.status) return undefined;
  return status === 304 ? '304 Not Modified: the browser used its cached copy' : String(status);
}

function HeadersTab({ entry, thread }: { entry: NetworkEntry; thread: string | undefined }) {
  const answer = serverAnswer(entry);
  const general: Array<[string, string]> = [
    ['URL', entry.url],
    ['Method', entry.method],
    ['Status', statusText(entry)],
    ...(answer ? [['Server answered', answer] as [string, string]] : []),
    ['Started', formatTime(entry.ts)],
    ['Duration', entry.throttled ? `${formatDuration(entry.duration)}, slowed down by Capybara’s network throttling` : formatDuration(entry.duration)],
    // What the Initiator tab tells is where in the code; this is what kind of request it was.
    ['Type', requestType(entry)],
    ...(thread ? [['Made', thread] as [string, string]] : []),
    ...(entry.cache ? [['Data cache', `${entry.cache.status}${entry.cache.reason ? ` (${entry.cache.reason})` : ''}`] as [string, string]] : []),
    ...(entry.priority ? [['Priority', entry.priority] as [string, string]] : []),
  ];
  const params = queryRows(entry.url);
  const responseHeaders = entry.wireResponseHeaders ?? entry.responseHeaders;
  return (
    <>
      {entry.redirects && entry.redirects.length > 0 && <RedirectsSection entry={entry} />}
      {entry.preflight && <PreflightSection entry={entry} />}
      <KeyValues title="General" rows={general} />
      {entry.observed === 'events' && (
        <p className="note">
          React Native's native code loaded this image, out of reach of the SDK's fetch and XHR hooks, so Capybara saw it through the &lt;Image&gt;'s events:
          what it loaded and how it ended, without request headers or body.
        </p>
      )}
      {params.length > 0 && <KeyValues title="Query parameters" rows={params} />}
      {responseHeaders && (
        <KeyValues title="Response headers" note={entry.wireResponseHeaders && 'as received by the browser'} rows={Object.entries(responseHeaders)} />
      )}
      {entry.wireRequestHeaders ? (
        <KeyValues title="Request headers" note="as sent by the browser" rows={Object.entries(entry.wireRequestHeaders)} />
      ) : (
        <KeyValues title="Request headers" rows={Object.entries(entry.requestHeaders)} empty="No headers set by the app" />
      )}
    </>
  );
}
