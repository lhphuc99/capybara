import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef, type ReactNode } from 'react';
import { useFollow } from '../../follow';
import { formatBytes } from '../../format';
import { useListKeys } from '../../listKeys';

const ROW_HEIGHT = 24;

export interface MessageRowContent {
  className?: string;
  /** A direction arrow, or an event's name. */
  lead: ReactNode;
  preview: string;
  size?: number;
  time: string;
}

/**
 * A long list of messages, as a WebSocket's or a stream's: one line each, virtualized, following the newest while the
 * view is at the bottom, with the keys of a listbox. Only rows in view are built, by `rowAt`.
 */
export function MessageList({
  keys,
  rowAt,
  label,
  selected,
  onSelect,
  className,
}: {
  /** Stable keys of the rows, in order. */
  keys: number[];
  rowAt: (index: number) => MessageRowContent;
  label: string;
  selected: number | null;
  onSelect: (key: number | null) => void;
  className?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: keys.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
    getItemKey: (index) => keys[index]!,
    useFlushSync: false,
  });
  const { onScroll, onWheel } = useFollow(listRef, virtualizer.getTotalSize(), ROW_HEIGHT);
  const onRowKey = useListKeys({
    listRef,
    keys,
    scrollToIndex: (index) => virtualizer.scrollToIndex(index),
    onMove: onSelect,
    onActivate: (key) => onSelect(selected === key ? null : key),
  });
  const tabbable = selected !== null && keys.includes(selected) ? selected : keys.at(-1);
  return (
    <div className={`ws-list${className ? ` ${className}` : ''}`} ref={listRef} role="listbox" aria-label={label} onScroll={onScroll} onWheel={onWheel}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((item) => {
          const key = keys[item.index]!;
          const row = rowAt(item.index);
          return (
            <div
              key={item.key}
              role="option"
              aria-selected={key === selected}
              tabIndex={key === tabbable ? 0 : -1}
              data-row={key}
              className={`ws-row${row.className ? ` ${row.className}` : ''}${key === selected ? ' selected' : ''}`}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${item.start}px)` }}
              onClick={() => onSelect(key === selected ? null : key)}
              onKeyDown={(event) => onRowKey(event, item.index)}
            >
              {row.lead}
              <span className="ws-preview">{row.preview.slice(0, 300)}</span>
              <span className="num muted">{row.size === undefined ? '' : formatBytes(row.size)}</span>
              <span className="num muted">{row.time}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
