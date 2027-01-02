import { frameworkName, missingRenders, perfRowKey, rendererName, topComponents, type ComponentTotals, type PerfCommitEntry, type PerfRenderWhy, type PropChangeKind } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import { commitSearchText, formatAt, formatMs, targetLabel } from '../../perf';
import { Duration, HBar } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection, WhyLabel } from './sections';
import { DetailHead, KeyValues, Split, clockOf, filtered, type PerfContext } from './shared';

export type RenderMode = 'commits' | 'components';

export const commitKey = perfRowKey.renders;
export const componentKey = (entry: ComponentTotals) => entry.name;

/** Why there are no render times, when a framework was seen but did not give them. */
export const renderNote = (ctx: PerfContext): string | undefined => missingRenders(ctx.env);

/** What the page renders with, as far as it has said. */
export const rendererOf = (ctx: PerfContext): string =>
  ctx.env?.react ? 'React' : rendererName((ctx.env?.frameworks ?? []).map(({ name }) => ({ framework: name })));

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
    <EmptyMessage title={all.length > 0 ? 'No renders match' : note ? 'No render times' : `No ${rendererOf(ctx)} renders yet`}>
      <p>
        {all.length > 0
          ? 'Change the filter to see the others.'
          : (note ?? `Capybara times what ${rendererOf(ctx)} renders in development builds of ${rendererOf(ctx)}. Commits quicker than 1 ms are left out.`)}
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
        ctx={ctx}
      list="components"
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
            <span>
              {entry.name}
              <WhyLabel why={entry.why} />
            </span>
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
      ctx={ctx}
      list="renders"
      items={commits}
      rowKey={commitKey}
      columns="pf-cm"
      label={`${rendererName(commits)} commits`}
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
  const clock = clockOf(ctx, commit);
  const interaction = useMemo(() => {
    const end = commit.start + commit.duration;
    return ctx.lists.interactions.find((entry) => entry.start <= end && entry.start + entry.duration >= commit.start);
  }, [ctx.lists.interactions, commit]);
  return (
    <>
      <DetailHead title={`${frameworkName(commit.framework)} commit · ${formatMs(commit.duration)}`} note={clock ? `${formatAt(commit.start)} · ${clock}` : formatAt(commit.start)} onClose={onClose} />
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
          <p className="note">The slowest 10 components of each commit are kept; times are from {frameworkName(commit.framework)}’s development build, which runs slower than production.</p>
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
      <DetailHead title={component.name} note={component.commits === 1 ? '1 commit' : `${component.commits} commits`} onClose={onClose} />
      <div className="detail-body">
        <section className="section">
          <h3>Component</h3>
          <KeyValues
            rows={[
              ['Self time', `${formatMs(component.self)} in all`],
              ['Total', `${formatMs(component.total)}, children included`],
              ['Renders', `${component.count.toLocaleString('en-US')} instances in ${component.commits === 1 ? '1 commit' : `${component.commits} commits`}`],
              component.mounts > 0 && ['Mounts', component.mounts.toLocaleString('en-US')],
            ]}
          />
        </section>
        {component.why && <WhySections why={component.why} />}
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

const REASONS: Array<{ key: 'parent' | 'props' | 'state' | 'context'; label: (why: PerfRenderWhy) => string }> = [
  { key: 'parent', label: (why) => `Same props; ${why.by ?? 'a component above'} rendered` },
  { key: 'props', label: () => 'Props changed' },
  { key: 'state', label: () => 'Own state, or a store it reads' },
  { key: 'context', label: () => 'A context it reads changed' },
];

const KIND_TEXT: Record<PropChangeKind, string> = {
  function: 'a new function',
  object: 'a new object or array',
  children: 'new child elements',
  value: 'a new value',
};

function WhySections({ why }: { why: PerfRenderWhy }) {
  const rows = REASONS.map((reason) => ({ label: reason.label(why), count: why[reason.key] }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  return (
    <>
      <section className="section">
        <h3>
          Why it rendered <span className="pf-h3note">{why.sampled.toLocaleString('en-US')} updates looked at</span>
        </h3>
        <div className="pf-ctable">
          <div className="pf-crow pf-reason pf-chead">
            <span>Reason</span>
            <span>Share</span>
            <span className="num">Updates</span>
          </div>
          {rows.map((row) => (
            <div key={row.label} className="pf-crow pf-reason">
              <span title={row.label}>{row.label}</span>
              <span className="pf-hbar-cell">
                <HBar value={row.count} max={why.sampled} width={70} />
                {Math.round((row.count / why.sampled) * 100)}%
              </span>
              <span className="num pf-muted">{row.count.toLocaleString('en-US')}</span>
            </div>
          ))}
        </div>
        <p className="note">Up to 50 updates of a component in each commit are compared with its render before; mounts are left out. Props are compared by identity, without reading what they hold.</p>
      </section>
      {why.changed && why.changed.length > 0 && (
        <section className="section">
          <h3>Props that changed</h3>
          <div className="pf-ctable">
            <div className="pf-crow pf-reason pf-chead">
              <span>Prop</span>
              <span>Each time</span>
              <span className="num">Updates</span>
            </div>
            {why.changed.map((prop) => (
              <div key={`${prop.kind} ${prop.name}`} className="pf-crow pf-reason">
                <span title={prop.name}>{prop.name}</span>
                <span className="pf-muted">{KIND_TEXT[prop.kind]}</span>
                <span className="num pf-muted">{prop.count.toLocaleString('en-US')}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
