import { useState, type ReactNode } from 'react';
import { CopyButton } from '../../components/CopyButton';
import { formatDuration, formatTime, responseErrors, toCurl } from '../../format';
import { useStore, type NetworkEntry, type SessionState } from '../../store';
import { BodyView, KeyValues } from './DetailSections';
import { FailureView } from './FailureView';
import { GraphqlRequest, OperationErrors, queryRows } from './OperationView';
import { NoStreamEvents, StreamEvents, StreamResponse, type StreamEntry } from './StreamEvents';
import { TimingTab } from './TimingTab';

type DetailTab = 'events' | 'headers' | 'request' | 'response' | 'timing';

const TAB_LABELS: Record<DetailTab, string> = { events: 'Events', headers: 'Headers', request: 'Request', response: 'Response', timing: 'Timing' };

/** An EventSource has events and no body; a beacon has no response; a body that streamed has events first. */
function tabsOf(entry: NetworkEntry): DetailTab[] {
  if (entry.initiator === 'eventsource') return ['events', 'headers'];
  if (entry.oneWay) return ['headers', 'request'];
  const streamed = entry.stream !== undefined || entry.responseBody?.kind === 'stream';
  return streamed ? ['events', 'headers', 'request', 'response', 'timing'] : ['headers', 'request', 'response', 'timing'];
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
  const tabs = tabsOf(entry);
  const [chosen, setTab] = useState<DetailTab>(() => (tabs.includes('events') ? 'events' : entry.oneWay ? 'request' : 'response'));
  const tab = tabs.includes(chosen) ? chosen : tabs[0]!;
  const serverVersion = useStore((s) => s.server?.version);

  return (
    <aside className="detail">
      {resize}
      <div className="detail-head">
        <div className="subtabs" role="tablist">
          {tabs.map((id) => (
            <button key={id} type="button" role="tab" className="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
              {TAB_LABELS[id]}
            </button>
          ))}
        </div>
        <div className="pane-actions">
          <CopyButton
            className="btn small"
            label="Copy as a cURL command"
            text={() => toCurl(entry).command}
            toast={() => toCurl(entry).note ?? 'Copied to clipboard'}
          >
            Copy cURL
          </CopyButton>
          <button type="button" className="btn small icon" onClick={onClose} aria-label="Close details">
            ✕
          </button>
        </div>
      </div>
      {tab === 'events' &&
        (entry.stream ? <StreamEvents entry={entry as StreamEntry} /> : <NoStreamEvents session={session} serverVersion={serverVersion} />)}
      <div className="detail-body" hidden={tab === 'events'}>
        {tab === 'headers' && <HeadersTab entry={entry} />}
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
          ) : (
            <>
              {entry.streaming && <p className="note">Still arriving; this is what has come so far.</p>}
              {entry.operation && <OperationErrors errors={responseErrors(entry)} operation={entry.operation} status={entry.status} />}
              {entry.stream && <StreamResponse entry={entry as StreamEntry} />}
              {/* An event stream's body is its events, shown above and in the Events tab. */}
              {!(entry.stream && entry.responseBody?.kind === 'stream') && (
                <BodyView body={entry.responseBody} empty={entry.streaming ? 'Nothing has arrived yet' : 'No response body'} copyable />
              )}
            </>
          ))}
        {tab === 'timing' && <TimingTab entry={entry} session={session} />}
      </div>
    </aside>
  );
}

function statusText(entry: NetworkEntry): string {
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

function HeadersTab({ entry }: { entry: NetworkEntry }) {
  const general: Array<[string, string]> = [
    ['URL', entry.url],
    ['Method', entry.method],
    ['Status', statusText(entry)],
    ['Started', formatTime(entry.ts)],
    ['Duration', formatDuration(entry.duration)],
    ['Initiator', entry.initiator],
  ];
  const params = queryRows(entry.url);
  return (
    <>
      <KeyValues title="General" rows={general} />
      {params.length > 0 && <KeyValues title="Query parameters" rows={params} />}
      {entry.responseHeaders && <KeyValues title="Response headers" rows={Object.entries(entry.responseHeaders)} />}
      <KeyValues title="Request headers" rows={Object.entries(entry.requestHeaders)} empty="No headers set by the app" />
    </>
  );
}
