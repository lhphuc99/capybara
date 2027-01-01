import { overlapping, perfRowKey, rendererName, type PerfTimingEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import { JsonTree } from '../../components/JsonTree';
import { formatAt, formatMs, timingSearchText } from '../../perf';
import { Duration, HBar } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection } from './sections';
import { DetailHead, KeyValues, Split, clockOf, filtered, type PerfContext } from './shared';

export type TimingFilter = 'all' | 'mark' | 'measure';

export const timingKey = perfRowKey.timings;

export function TimingsView({
  ctx,
  filter,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  filter: TimingFilter;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.timings;
  const items = useMemo(
    () => filtered(all, ctx.matcher, timingSearchText).filter((entry) => filter === 'all' || entry.kind === filter),
    [all, ctx.matcher, filter],
  );
  const max = useMemo(() => items.reduce((longest, entry) => Math.max(longest, entry.duration ?? 0), 0), [items]);
  const selected = selectedKey === null ? undefined : all.find((entry) => timingKey(entry) === selectedKey);
  const skipped = ctx.slice.skipped.timings;

  const list = (
    <PerfList
      ctx={ctx}
      list="timings"
      items={items}
      rowKey={timingKey}
      columns="pf-tm"
      label="Marks and measures"
      strip={
        skipped ? (
          <div className="pf-strip">
            <span className="pf-ellipsis">{skipped} skipped by the rate limit</span>
          </div>
        ) : undefined
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>Name</span>
          <span>Kind</span>
          <span className="num">Duration</span>
        </>
      }
      row={(entry) => (
        <>
          <span className="pf-t">{formatAt(entry.start)}</span>
          <span className="pf-hbar-cell" title={entry.name}>
            <span className="pf-ellipsis">{entry.name}</span>
            {entry.duration !== undefined && max > 0 && <HBar value={entry.duration} max={max} width={60} color="n" />}
          </span>
          <span className="pf-ev pf-sans">{entry.kind}</span>
          {entry.duration === undefined ? <span className="num pf-faint">—</span> : <Duration value={entry.duration} />}
        </>
      )}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No marks or measures' : 'None match'}>
          <p>
            {all.length === 0 ? (
              <>
                Calls to <code>performance.mark()</code> and <code>performance.measure()</code> in the page show up here.
              </>
            ) : (
              'Change the filter to see the others.'
            )}
          </p>
        </EmptyMessage>
      }
    />
  );

  return <Split list={list} detail={selected && <TimingDetail ctx={ctx} entry={selected} onClose={() => onSelect(null)} />} />;
}

function TimingDetail({ ctx, entry, onClose }: { ctx: PerfContext; entry: PerfTimingEntry; onClose: () => void }) {
  const clock = clockOf(ctx, entry);
  const commits = useMemo(
    () => (entry.duration ? overlapping(ctx.slice, entry.start, entry.start + entry.duration).commits : []),
    [ctx.slice, entry],
  );
  return (
    <>
      <DetailHead title={entry.name} note={entry.kind} onClose={onClose} />
      <div className="detail-body">
        <section className="section">
          <h3>{entry.kind === 'mark' ? 'Mark' : 'Measure'}</h3>
          <KeyValues
            rows={[
              ['Name', entry.name],
              ['Started', clock ? `${formatAt(entry.start)} after load · ${clock}` : `${formatAt(entry.start)} after load`],
              entry.duration !== undefined && ['Duration', formatMs(entry.duration)],
            ]}
          />
        </section>
        {entry.detail !== undefined && (
          <section className="section">
            <h3>Detail</h3>
            <JsonTree value={entry.detail} expandDepth={2} />
          </section>
        )}
        {commits.length > 0 && <ComponentsSection commits={commits} title={`${rendererName(commits)} rendered meanwhile`} />}
      </div>
    </>
  );
}
