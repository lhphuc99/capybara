import {
  assembleText,
  isNewerVersion,
  STREAM_PROTOCOL_TITLES,
  streamLabel,
  streamStats,
  type NetworkCut,
  type StreamEvent,
  type StreamInfo,
} from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import { SearchInput } from '../../components/SearchInput';
import { formatBytes, formatDuration, makeMatcher } from '../../format';
import type { NetworkEntry, SessionState } from '../../store';
import { BodyView } from './DetailSections';
import { MessageList, type MessageRowContent } from './MessageList';

export type StreamEntry = NetworkEntry & { stream: StreamInfo };

/** The first SDK that sends the parts of a streamed body; every Capybara npm package shares its version. */
const STREAM_SDK_VERSION = '0.10.0';

/** The events of a streamed response or an EventSource, as they came, with the time from the start of the request. */
export function StreamEvents({ entry }: { entry: StreamEntry }) {
  const { stream } = entry;
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const labels = useMemo(() => stream.events.map((event) => streamLabel(event, stream.format)), [stream.events, stream.format]);
  const counts = useMemo(() => {
    const byLabel = new Map<string, number>();
    for (const label of labels) byLabel.set(label, (byLabel.get(label) ?? 0) + 1);
    return [...byLabel];
  }, [labels]);
  const matcher = useMemo(() => makeMatcher(query), [query]);
  const visible = useMemo(() => {
    const indexes: number[] = [];
    for (let i = 0; i < stream.events.length; i++) {
      if (only !== null && labels[i] !== only) continue;
      if (matcher && !matcher.test(`${labels[i]} ${stream.events[i]!.data}`)) continue;
      indexes.push(i);
    }
    return indexes;
  }, [stream.events, labels, only, matcher]);
  // Positions in the whole stream, which stay as the oldest events are dropped.
  const keys = useMemo(() => visible.map((index) => stream.dropped + index), [visible, stream.dropped]);
  const rowAt = (row: number): MessageRowContent => {
    const index = visible[row]!;
    const event = stream.events[index]!;
    return {
      lead: (
        <span className="ev-label" title={labels[index]}>
          {labels[index]}
        </span>
      ),
      preview: event.data,
      size: event.data.length,
      time: `+${formatDuration(event.ts - entry.ts)}`,
    };
  };
  const chosen = selected === null ? undefined : stream.events[selected - stream.dropped];

  return (
    <div className="ws-pane">
      <div className="ws-toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder="Filter events" invalid={matcher?.invalid} />
        {counts.length > 1 && (
          <div className="chips">
            <button type="button" className="chip" aria-pressed={only === null} onClick={() => setOnly(null)}>
              All
            </button>
            {counts.slice(0, 8).map(([label, count]) => (
              <button key={label} type="button" className="chip" aria-pressed={only === label} onClick={() => setOnly(only === label ? null : label)}>
                {label}
                <span className="n">{count.toLocaleString('en-US')}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="ws-summary note">{streamSummary(entry)}</div>
      {entry.cut && <p className={`callout inline${entry.cut.reason === 'failed' ? ' error' : ''}`}>{cutText(entry.cut)}</p>}
      {stream.dropped > 0 && <p className="note ev-dropped">… {stream.dropped.toLocaleString('en-US')} earlier events not kept</p>}
      {visible.length === 0 ? (
        <div className="empty small">
          <strong>{stream.events.length === 0 ? (entry.state === 'failed' ? 'No events' : 'No events yet') : 'No matching events'}</strong>
        </div>
      ) : (
        <MessageList keys={keys} rowAt={rowAt} label="Events" selected={selected} onSelect={setSelected} className="events" />
      )}
      {chosen && selected !== null && <EventView key={selected} event={chosen} label={labels[selected - stream.dropped]!} start={entry.ts} />}
    </div>
  );
}

function EventView({ event, label, start }: { event: StreamEvent; label: string; start: number }) {
  return (
    <div className="ws-message">
      <p className="note">
        {label} at +{formatDuration(event.ts - start)}
        {event.id !== undefined && ` · id ${event.id}`}
      </p>
      <BodyView body={{ kind: 'text', text: event.data, size: event.data.length }} empty="No data" copyable />
    </div>
  );
}

function streamSummary(entry: StreamEntry): string {
  const { stream } = entry;
  const stats = streamStats(stream, entry.ts);
  const parts = [
    `${stream.received.toLocaleString('en-US')} ${stream.received === 1 ? 'event' : 'events'}`,
    stream.bytes > 0 && formatBytes(stream.bytes),
    stats.firstAfter !== undefined && `first after ${formatDuration(stats.firstAfter)}`,
    stats.longestGap !== undefined && stats.longestGap >= 1_000 && `longest wait ${formatDuration(stats.longestGap)}`,
    stream.lastEventId && `last id ${stream.lastEventId}`,
    stream.reconnects && `connected again ${stream.reconnects === 1 ? 'once' : `${stream.reconnects} times`}`,
    stream.skippedBytes && `${formatBytes(stream.skippedBytes)} left out by the SDK, past what one part carries`,
    stream.skippedEvents && `${stream.skippedEvents.toLocaleString('en-US')} events left out by the SDK`,
    entry.streaming && 'still arriving',
  ];
  return parts.filter(Boolean).join(' · ');
}

export function cutText(cut: NetworkCut): string {
  const after = formatDuration(cut.after);
  if (cut.reason === 'cancelled') return `The app stopped reading after ${after}${cut.message ? ` (${cut.message})` : ''}: what came is below.`;
  if (cut.reason === 'aborted') return `The app aborted the request after ${after}: what came is below.`;
  return `The body stopped after ${after}${cut.message ? `: ${cut.message}` : ''}. What came is below.`;
}

/** A streamed AI answer's text, put together from its deltas, above the body as it came. */
export function StreamResponse({ entry }: { entry: StreamEntry }) {
  const assembled = useMemo(() => assembleText(entry.stream), [entry.stream]);
  return (
    <>
      {entry.cut && <p className={`callout${entry.cut.reason === 'failed' ? ' error' : ''}`}>{cutText(entry.cut)}</p>}
      {assembled && (
        <div className="section">
          <h3>Answer</h3>
          <p className="note">
            Put together from the stream's text deltas ({STREAM_PROTOCOL_TITLES[assembled.protocol]})
            {assembled.partial ? '; some events were not kept, so parts are missing' : ''}.
          </p>
          <pre className="code gql-query">{assembled.text || '(no text yet)'}</pre>
        </div>
      )}
      {!assembled && entry.stream.format === 'sse' && <p className="note">Each event is in the Events tab.</p>}
    </>
  );
}

/** Why a response whose body streamed has no events: an SDK too old to send them, or reading streams turned off. */
export function NoStreamEvents({ session, serverVersion }: { session: SessionState; serverVersion?: string }) {
  const { sdk } = session.meta.info;
  const outdated = isNewerVersion(STREAM_SDK_VERSION, sdk.version) && (serverVersion === undefined || isNewerVersion(serverVersion, sdk.version));
  return (
    <div className="empty small">
      <strong>No events of this stream</strong>
      {outdated ? (
        <>
          <p>
            {sdk.name} {sdk.version} does not send them. Update it to see each event as it comes:
          </p>
          <pre className="code">npm install {sdk.name}@latest</pre>
        </>
      ) : (
        <p>Reading streams is off in this app (network: {'{ streams: false }'}), or its fetch has no stream to read.</p>
      )}
    </div>
  );
}
