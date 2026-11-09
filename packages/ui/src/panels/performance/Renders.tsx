import { topComponents, type ComponentTotals, type PerfCommitEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import { commitSearchText, formatAt, formatMs, targetLabel } from '../../perf';
import { Duration, HBar } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection } from './sections';
import { DetailHead, KeyValues, Split, clockOf, filtered, type PerfContext } from './shared';

export type RenderMode = 'commits' | 'components';

export const commitKey = (entry: PerfCommitEntry) => `${entry.seq}:${entry.start}`;
export const componentKey = (entry: ComponentTotals) => entry.name;

/** Why there are no render times, when React was seen but did not give them. */
export function renderNote(ctx: PerfContext): string | undefined {
  const react = ctx.env?.react;
  if (!react || react.profiling) return undefined;
  const note = ctx.env?.notes?.find((text) => text.startsWith('React reports render times'));
  if (note) return note;
  return ctx.env?.build === 'production'
    ? 'React render times come from development builds of React; this is a production build.'
    : 'React did not report render times for this page.';
}

export function RendersView({
  ctx,
  mode,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  mode: RenderMode;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.commits;
  const commits = useMemo(() => filtered(all, ctx.matcher, commitSearchText), [all, ctx.matcher]);
  const components = useMemo(() => {
    const totals = topComponents(commits, 500);
    return ctx.matcher ? totals.filter((total) => ctx.matcher!.test(total.name)) : totals;
  }, [commits, ctx.matcher]);
  const maxSelf = components[0]?.self ?? 0;
  const skipped = ctx.slice.skipped.commits;
  const note = renderNote(ctx);
  const empty = (
    <EmptyMessage title={all.length > 0 ? 'No renders match' : note ? 'No render times' : 'No React renders yet'}>
      <p>
        {all.length > 0
          ? 'Change the filter to see the others.'
          : (note ?? 'Capybara times what React renders in development builds of React. Commits quicker than 1 ms are left out.')}
      </p>
    </EmptyMessage>
  );
  const strip = (
    <div className="pf-strip">
      <span className="pf-ellipsis">
        {all.length === 1 ? '1 commit' : `${all.length} commits`} · {formatMs(all.reduce((sum, commit) => sum + commit.duration, 0))} rendering
        {skipped ? ` · ${skipped} skipped by the rate limit` : ''}
      </span>
    </div>
  );

  if (mode === 'components') {
    const selected = selectedKey === null ? undefined : components.find((entry) => componentKey(entry) === selectedKey);
    const list = (
      <PerfList
        items={components}
        rowKey={componentKey}
        columns="pf-co"
        label="Components"
        strip={strip}
        selectedKey={selectedKey}
        onSelect={onSelect}
        head={
          <>
            <span>Component</span>
            <span className="num">Renders</span>
            <span className="num">Commits</span>
            <span>Self time</span>
            <span className="num">Total</span>
          </>
        }
        row={(entry) => (
          <>
            <span>{entry.name}</span>
            <span className="num pf-muted">{entry.count.toLocaleString('en-US')}</span>
            <span className="num pf-muted">{entry.commits}</span>
            <span className="pf-hbar-cell">
              <HBar value={entry.self} max={maxSelf} width={60} />
              {formatMs(entry.self)}
            </span>
            <span className="num pf-muted">{formatMs(entry.total)}</span>
          </>
        )}
        empty={empty}
      />
    );
    return <Split list={list} detail={selected && <ComponentDetail ctx={ctx} component={selected} onClose={() => onSelect(null)} />} />;
  }

  const selected = selectedKey === null ? undefined : all.find((entry) => commitKey(entry) === selectedKey);
  const list = (
    <PerfList
      items={commits}
      rowKey={commitKey}
      columns="pf-cm"
      label="React commits"
      strip={strip}
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>Most time in</span>
          <span className="num">Rendered</span>
          <span className="num">Duration</span>
        </>
      }
      row={(entry) => (
        <>
          <span className="pf-t">{formatAt(entry.start)}</span>
          <span>
            {entry.components
              .slice(0, 3)
              .map((component) => component.name)
              .join(', ') || <span className="pf-faint">—</span>}
          </span>
          <span className="num pf-muted">{entry.components.reduce((sum, component) => sum + component.count, 0).toLocaleString('en-US')}</span>
          <Duration value={entry.duration} />
        </>
      )}
      empty={empty}
    />
  );
  return <Split list={list} detail={selected && <CommitDetail ctx={ctx} commit={selected} onClose={() => onSelect(null)} />} />;
}

function CommitDetail({ ctx, commit, onClose }: { ctx: PerfContext; commit: PerfCommitEntry; onClose: () => void }) {
  const clock = clockOf(ctx, commit.start);
  const interaction = useMemo(() => {
    const end = commit.start + commit.duration;
    return ctx.lists.interactions.find((entry) => entry.start <= end && entry.start + entry.duration >= commit.start);
  }, [ctx.lists.interactions, commit]);
  return (
    <>
      <DetailHead title={`React commit · ${formatMs(commit.duration)}`} note={clock ? `${formatAt(commit.start)} · ${clock}` : formatAt(commit.start)} onClose={onClose} />
      <div className="detail-body">
        <ComponentsSection commits={[commit]} limit={10} />
        <section className="section">
          <h3>Commit</h3>
          <KeyValues
            rows={[
              ['Started', clock ? `${formatAt(commit.start)} after load · ${clock}` : `${formatAt(commit.start)} after load`],
              ['Render time', formatMs(commit.duration)],
              interaction && [
                'During',
                <button key="open" type="button" className="link-button" onClick={() => ctx.open('interactions', String(interaction.id))}>
                  {interaction.type} on {targetLabel(interaction.target)} · {formatMs(interaction.duration)} →
                </button>,
              ],
            ]}
          />
          <p className="note">The slowest 10 components of each commit are kept; times are from React's development build, which runs slower than production.</p>
        </section>
      </div>
    </>
  );
}

function ComponentDetail({ ctx, component, onClose }: { ctx: PerfContext; component: ComponentTotals; onClose: () => void }) {
  const rows = useMemo(
    () =>
      ctx.lists.commits
        .map((commit) => ({ commit, time: commit.components.find((entry) => entry.name === component.name) }))
        .filter((row) => row.time)
        .sort((a, b) => b.time!.self - a.time!.self)
        .slice(0, 50),
    [ctx.lists.commits, component.name],
  );
  const max = rows[0]?.time?.self ?? 0;
  return (
    <>
      <DetailHead title={component.name} note={`${component.commits} commits`} onClose={onClose} />
      <div className="detail-body">
        <section className="section">
          <h3>Component</h3>
          <KeyValues
            rows={[
              ['Self time', `${formatMs(component.self)} in all`],
              ['Total', `${formatMs(component.total)}, children included`],
              ['Renders', `${component.count.toLocaleString('en-US')} instances in ${component.commits} commits`],
              component.mounts > 0 && ['Mounts', component.mounts.toLocaleString('en-US')],
            ]}
          />
        </section>
        <section className="section">
          <h3>
            Commits it rendered in <span className="pf-h3note">the slowest first</span>
          </h3>
          <div className="pf-ctable">
            <div className="pf-crow pf-chead">
              <span>At</span>
              <span>Self time</span>
              <span className="num">Total</span>
              <span className="num">Renders</span>
            </div>
            {rows.map(({ commit, time }) => (
              <div key={commitKey(commit)} className="pf-crow">
                <span className="pf-muted">{formatAt(commit.start)}</span>
                <span className="pf-hbar-cell">
                  <HBar value={time!.self} max={max} width={70} />
                  {formatMs(time!.self)}
                </span>
                <span className="num pf-muted">{formatMs(time!.total)}</span>
                <span className="num pf-muted">{time!.count.toLocaleString('en-US')}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
