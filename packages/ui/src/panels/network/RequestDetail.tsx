import { useState, type ReactNode } from 'react';
import { CopyButton } from '../../components/CopyButton';
import { formatDuration, formatTime, responseErrors, toCurl } from '../../format';
import type { NetworkEntry, SessionState } from '../../store';
import { BodyView, KeyValues } from './DetailSections';
import { FailureView } from './FailureView';
import { GraphqlRequest, OperationErrors, queryRows } from './OperationView';
import { TimingTab } from './TimingTab';

type DetailTab = 'headers' | 'request' | 'response' | 'timing';

const TAB_LABELS: Record<DetailTab, string> = { headers: 'Headers', request: 'Request', response: 'Response', timing: 'Timing' };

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
  const [tab, setTab] = useState<DetailTab>('response');

  return (
    <aside className="detail">
      {resize}
      <div className="detail-head">
        <div className="subtabs" role="tablist">
          {(Object.keys(TAB_LABELS) as DetailTab[]).map((id) => (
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
      <div className="detail-body">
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
              <BodyView body={entry.responseBody} empty={entry.streaming ? 'Nothing has arrived yet' : 'No response body'} copyable />
            </>
          ))}
        {tab === 'timing' && <TimingTab entry={entry} session={session} />}
      </div>
    </aside>
  );
}

function HeadersTab({ entry }: { entry: NetworkEntry }) {
  const general: Array<[string, string]> = [
    ['URL', entry.url],
    ['Method', entry.method],
    [
      'Status',
      entry.state === 'pending'
        ? entry.streaming
          ? `${entry.status ?? ''} ${entry.statusText ?? ''} (body still arriving)`.trim()
          : 'Pending'
        : entry.state === 'failed'
          ? `Failed: ${entry.error ?? ''}`
          : `${entry.status ?? ''} ${entry.statusText ?? ''}`.trim(),
    ],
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
