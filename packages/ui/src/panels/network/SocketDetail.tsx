import { graphqlSocketLabel, isGraphqlSocket } from '@capybara-devtools/protocol';
import { useMemo, useState, type ReactNode } from 'react';
import { Around } from '../../components/Around';
import { SearchInput } from '../../components/SearchInput';
import { decodeSocketIo, formatBytes, formatDuration, formatTime, makeMatcher } from '../../format';
import { ofSession, useKept } from '../../keep';
import type { NetworkEntry, SessionState, SocketInfo, SocketMessage } from '../../store';
import { BodyView, KeyValues } from './DetailSections';
import { InitiatorTab } from './InitiatorTab';
import { MessageList, type MessageRowContent } from './MessageList';

export type SocketEntry = NetworkEntry & { socket: SocketInfo };

const SOCKET_TABS = { messages: 'Messages', general: 'General', initiator: 'Initiator', around: 'Around' } as const;

export function SocketDetail({ entry, session, onClose, resize }: { entry: SocketEntry; session: SessionState; onClose: () => void; resize: ReactNode }) {
  const [tab, setTab] = useKept<keyof typeof SOCKET_TABS>(ofSession(session.meta.info.id, `network:tab:${entry.id}`), 'messages');
  return (
    <aside className="detail">
      {resize}
      <div className="detail-head">
        <div className="subtabs" role="tablist">
          {(Object.keys(SOCKET_TABS) as Array<keyof typeof SOCKET_TABS>).map((id) => (
            <button key={id} type="button" role="tab" className="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
              {SOCKET_TABS[id]}
            </button>
          ))}
        </div>
        <div className="pane-actions">
          <button type="button" className="btn small icon" onClick={onClose} aria-label="Close details">
            ✕
          </button>
        </div>
      </div>
      {tab === 'messages' ? (
        <SocketMessages entry={entry} />
      ) : (
        <div className="detail-body">
          {tab === 'general' && <SocketGeneral entry={entry} />}
          {tab === 'initiator' && <InitiatorTab entry={entry} session={session} />}
          {tab === 'around' && <Around sessionId={session.meta.info.id} anchor={{ tab: 'network', key: entry.id }} />}
        </div>
      )}
    </aside>
  );
}

function SocketMessages({ entry }: { entry: SocketEntry }) {
  const { socket } = entry;
  const [direction, setDirection] = useState<'all' | 'sent' | 'received'>('all');
  const [query, setQuery] = useState('');
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const socketIo = entry.url.includes('/socket.io/');
  const graphql = isGraphqlSocket(socket.protocol);
  const matcher = useMemo(() => makeMatcher(query), [query]);
  const visible = useMemo(
    () =>
      socket.messages.filter(
        (message) =>
          (direction === 'all' || message.direction === direction) &&
          (!matcher || matcher.test(`${(graphql && graphqlSocketLabel(message.data.text)) || ''} ${message.data.text ?? message.data.summary ?? ''}`)),
      ),
    [socket.messages, direction, matcher, graphql],
  );
  const selected = selectedSeq === null ? undefined : socket.messages.find((message) => message.seq === selectedSeq);
  const keys = useMemo(() => visible.map((message) => message.seq), [visible]);
  const rowAt = (index: number) => messageRow(visible[index]!, socketIo, graphql);

  return (
    <div className="ws-pane">
      <div className="ws-toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder="Filter messages" invalid={matcher?.invalid} />
        <div className="chips">
          {(['all', 'sent', 'received'] as const).map((id) => (
            <button key={id} type="button" className="chip" aria-pressed={direction === id} onClick={() => setDirection(id)}>
              {id === 'all' ? 'All' : id === 'sent' ? '↑ Sent' : '↓ Received'}
            </button>
          ))}
        </div>
      </div>
      <div className="ws-summary note">
        {socket.sent} sent · {socket.received} received · {formatBytes(socket.bytes)}
        {socket.dropped > 0 && ` · ${socket.dropped} oldest not kept`}
      </div>
      {entry.state === 'failed' && (
        <div className="callout error inline">
          <strong>Connection failed</strong>
          <p>{entry.error}</p>
        </div>
      )}
      {socket.existing && <p className="callout inline">Already open when Capybara attached, so earlier messages are missing.</p>}
      {visible.length === 0 ? (
        <div className="empty small">
          <strong>{socket.messages.length === 0 ? 'No messages yet' : 'No matching messages'}</strong>
        </div>
      ) : (
        <MessageList keys={keys} rowAt={rowAt} label="Messages" selected={selectedSeq} onSelect={setSelectedSeq} />
      )}
      {selected && <MessageView key={selected.seq} message={selected} socketIo={socketIo} />}
    </div>
  );
}

function messageRow(message: SocketMessage, socketIo: boolean, graphql: boolean): MessageRowContent {
  const { data } = message;
  const decoded = socketIo && data.text !== undefined ? decodeSocketIo(data.text) : undefined;
  const operation = graphql ? graphqlSocketLabel(data.text) : undefined;
  const preview =
    data.text === undefined
      ? `${data.summary ?? data.kind} message`
      : decoded
        ? `${decoded.label}${decoded.payload ? ` ${decoded.payload}` : ''}`
        : operation
          ? `${operation}  ${data.text}`
          : data.text;
  return {
    className: message.direction,
    lead: (
      <span className="ws-dir" role="img" aria-label={message.direction}>
        {message.direction === 'sent' ? '↑' : '↓'}
      </span>
    ),
    preview,
    size: data.size,
    time: formatTime(message.ts),
  };
}

function MessageView({ message, socketIo }: { message: SocketMessage; socketIo: boolean }) {
  const { data } = message;
  const decoded = socketIo && data.text !== undefined ? decodeSocketIo(data.text) : undefined;
  const body = decoded ? { ...data, text: decoded.payload ?? '', contentType: `socket.io ${decoded.label}` } : data;
  return (
    <div className="ws-message">
      <p className="note">
        {message.direction === 'sent' ? 'Sent' : 'Received'} at {formatTime(message.ts)}
      </p>
      <BodyView body={body} empty="Empty message" copyable />
    </div>
  );
}

function SocketGeneral({ entry }: { entry: SocketEntry }) {
  const { socket } = entry;
  const closed = `${socket.closeCode !== undefined ? ` with code ${socket.closeCode}` : ''}${socket.closeReason ? `: ${socket.closeReason}` : ''}`;
  const status =
    entry.state === 'pending'
      ? 'Connecting'
      : entry.state === 'open'
        ? 'Open (101 Switching Protocols)'
        : entry.state === 'done'
          ? `Closed${closed}`
          : `Failed: ${entry.error ?? ''}${socket.closeCode !== undefined ? ` (code ${socket.closeCode})` : ''}`;
  const rows: Array<[string, string]> = [
    ['URL', entry.url],
    ['Status', status],
    ['Requested subprotocols', socket.protocols?.join(', ') || 'None'],
    ['Subprotocol', socket.protocol || 'None'],
    ['Extensions', socket.extensions || 'None'],
    ['Started', formatTime(entry.ts)],
    ['Handshake', formatDuration(socket.handshake)],
    ['Duration', entry.state === 'open' || entry.state === 'pending' ? 'Still open' : formatDuration(entry.duration)],
    ['Messages', `${socket.sent} sent, ${socket.received} received, ${formatBytes(socket.bytes)}`],
  ];
  return (
    <>
      <KeyValues title="General" rows={rows} />
      {socket.existing && <p className="note">Already open when Capybara attached; its start time is when Capybara first saw it.</p>}
    </>
  );
}
