import { handlerLabel, serverSideItems, type LogEntry, type MomentItem, type RowRef, type ServerSide } from '@capybara-devtools/protocol';
import { useMemo, useRef } from 'react';
import { JsonTree } from '../../components/JsonTree';
import { SessionIdContext } from '../../components/JsStack';
import { formatDuration, isExpandable } from '../../format';
import { useListKeys } from '../../listKeys';
import { reveal } from '../../reveal';
import { SourceLink } from '../../source/Source';
import type { NetworkEntry } from '../../store';

const isError = (log: LogEntry) => log.level === 'error' && log.args.some((arg) => typeof arg === 'object' && arg !== null && '$t' in arg && arg.$t === 'error');

/**
 * What a server did to answer a request: what in it answered, how long that took, its logs and its requests. Of a
 * request of a page, or, in the server's own session, of the one it was asked.
 */
export function ServerTab({ entry, side, sessionId }: { entry: NetworkEntry; side: ServerSide; sessionId: string }) {
  const { incoming } = side;
  const own = entry === incoming;
  const waited = own ? undefined : (entry.headersAt ?? entry.duration);
  const took = incoming.headersAt ?? incoming.duration;
  const from: RowRef = { tab: 'network', key: entry.id };
  const show = (ref: RowRef) => reveal(side.session, ref, from, sessionId);
  return (
    <div className="server-side">
      {side.approximate && (
        <p className="callout inline">Matched by time: the answer does not say which of the server’s requests it was, and this is the only one to the same address while the page waited.</p>
      )}
      <ServerHead side={side} onShow={own ? undefined : () => show({ tab: 'network', key: incoming.id })} />
      {own && took !== undefined && <p className="note">Answered after {formatDuration(took)}.{wentOn(incoming)}</p>}
      {took !== undefined && waited !== undefined && (
        <div className="server-time">
          <div className="server-bar" aria-hidden>
            <i style={{ width: `${Math.min(100, Math.max(1, (took / Math.max(waited, took, 0.1)) * 100))}%` }} />
          </div>
          <p className="note">
            The server answered after <b>{formatDuration(took)}</b> of the <b>{formatDuration(waited)}</b> the page waited{rest(waited - took)}.{wentOn(incoming)}
          </p>
        </div>
      )}
      {incoming.state === 'pending' && <p className="note">The server has not answered yet.</p>}
      <ServerWorkList side={side} onShow={show} />
    </div>
  );
}

/** A page that streams: its headers go out first, and what takes longer follows. */
const wentOn = ({ headersAt, duration }: NetworkEntry) =>
  headersAt !== undefined && duration !== undefined && duration - headersAt > 5 ? ` It went on sending for ${formatDuration(duration - headersAt)} more.` : '';

const rest = (ms: number) => (ms >= 1 ? `; the other ${formatDuration(ms)} went to the way there and back, and to the dev server` : '');

/** What answered, and where it is in the code. */
function ServerHead({ side, onShow }: { side: ServerSide; onShow?: () => void }) {
  const { handler } = side.incoming;
  const label = handlerLabel(side.incoming);
  return (
    <div className="server-head">
      <b>{label ? `${label[0]!.toUpperCase()}${label.slice(1)}` : 'Answered by the server'}</b>
      {handler?.name && handler.route && <span className="note">on {handler.route}</span>}
      {handler?.file && <SourceLink sessionId={side.session} position={{ file: handler.file, line: 1, column: 1 }} fileOnly />}
      {onShow && (
        <>
          <span className="spacer" />
          <button type="button" className="link-button" onClick={onShow}>
            Show in the server’s requests →
          </button>
        </>
      )}
    </div>
  );
}

/** What the server logged and asked others for one request, oldest first. Each line leads to its own row. */
export function ServerWorkList({ side, onShow }: { side: ServerSide; onShow: (ref: RowRef) => void }) {
  const listRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => serverSideItems(side), [side]);
  const keys = useMemo(() => items.map((_, index) => index), [items]);
  const go = (index: number) => {
    const item = items[index];
    if (item) onShow(item.ref);
  };
  const onKey = useListKeys({ listRef, keys, onMove: () => {}, onActivate: go });
  const errors = side.work.flatMap(({ log }) => (log && isError(log) ? [log] : []));
  if (items.length === 0) return <p className="note">It logged nothing and made no requests for it.</p>;
  return (
    <div className="around">
      <div className="around-list" ref={listRef} role="listbox" aria-label="What the server did for this request, oldest first">
        {items.map((item, index) => (
          <ServerWorkRow key={`${item.ref.tab}:${item.ref.key}`} item={item} start={side.incoming.ts} index={index} onGo={() => go(index)} onKey={onKey} />
        ))}
      </div>
      {errors.length > 0 && (
        <SessionIdContext.Provider value={side.session}>
          {errors.map((log) => (
            <div key={log.seq} className="server-error">
              {log.args.filter(isExpandable).map((arg, index) => (
                <JsonTree key={index} value={arg} expandDepth={1} />
              ))}
            </div>
          ))}
        </SessionIdContext.Provider>
      )}
    </div>
  );
}

function ServerWorkRow({ item, start, index, onGo, onKey }: { item: MomentItem; start: number; index: number; onGo: () => void; onKey: ReturnType<typeof useListKeys> }) {
  return (
    <div
      role="option"
      aria-selected={false}
      tabIndex={index === 0 ? 0 : -1}
      data-row={index}
      className={`around-item leads of-${item.ref.tab}${item.tone ? ` tone-${item.tone}` : ''}`}
      title={`Show in the server’s ${item.ref.tab === 'logs' ? 'logs' : 'requests'}`}
      onClick={onGo}
      onKeyDown={(event) => onKey(event, index)}
    >
      <span className="around-when">+{formatDuration(Math.max(0, item.at - start))}</span>
      <i className="around-dot" />
      <span className="around-label">
        {item.label}
        {item.count !== undefined && ` ×${item.count}`}
      </span>
      <span className="around-what">{item.title}</span>
      <span className="around-note">{item.note}</span>
      <span className="around-go">→</span>
    </div>
  );
}
