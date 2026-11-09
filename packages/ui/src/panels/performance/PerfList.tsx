import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useListKeys } from '../../listKeys';

const ROW_HEIGHT = 28;

interface Props<T> {
  items: readonly T[];
  rowKey: (item: T) => string;
  /** The grid class shared by the head and the rows, e.g. `pf-ix`. */
  columns: string;
  head: ReactNode;
  row: (item: T) => ReactNode;
  label: string;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  /** Above the head, e.g. INP and the legend. */
  strip?: ReactNode;
  /** Shown instead of the rows when there are none. */
  empty: ReactNode;
}

/** A virtualized list of one kind of entry, whose rows select with a click or the arrow keys. */
export function PerfList<T>({ items, rowKey, columns, head, row, label, selectedKey, onSelect, strip, empty }: Props<T>) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const keys = useMemo(() => items.map(rowKey), [items, rowKey]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => keys[index]!,
    useFlushSync: false,
  });
  const onRowKey = useListKeys({
    listRef: bodyRef,
    keys,
    scrollToIndex: (index) => virtualizer.scrollToIndex(index),
    onMove: onSelect,
    onActivate: (key) => onSelect(key === selectedKey ? null : key),
  });
  const tabbable = selectedKey !== null && keys.includes(selectedKey) ? selectedKey : keys[0];

  return (
    <div className="pf-list">
      {strip}
      <div className={`pf-head ${columns}`}>{head}</div>
      {items.length === 0 ? (
        empty
      ) : (
        <div className="pf-body" ref={bodyRef} role="listbox" aria-label={label}>
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const key = keys[virtual.index]!;
              return (
                <Row
                  key={key}
                  rowKey={key}
                  index={virtual.index}
                  top={virtual.start}
                  columns={columns}
                  selected={key === selectedKey}
                  tabbable={key === tabbable}
                  onSelect={onSelect}
                  onKey={onRowKey}
                >
                  {row(items[virtual.index]!)}
                </Row>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function Row({
  rowKey,
  index,
  top,
  columns,
  selected,
  tabbable,
  onSelect,
  onKey,
  children,
}: {
  rowKey: string;
  index: number;
  top: number;
  columns: string;
  selected: boolean;
  tabbable: boolean;
  onSelect: (key: string | null) => void;
  onKey: (event: KeyboardEvent, index: number) => void;
  children: ReactNode;
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      data-row={rowKey}
      className={`pf-row ${columns}${selected ? ' selected' : ''}`}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      onClick={() => onSelect(selected ? null : rowKey)}
      onKeyDown={(event) => onKey(event, index)}
    >
      {children}
    </div>
  );
}
