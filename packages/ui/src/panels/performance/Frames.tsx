import { describeScript, overlapping, perfRowKey, rendererName, type PerfFrameEntry, type PerfInteractionEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { AroundFold } from '../../components/Around';
import { EmptyMessage } from '../../components/EmptyMessage';
import { fileOf, formatAt, formatMs, frameParts, frameSearchText, largestPart, readableName, scriptLabel, targetLabel } from '../../perf';
import { BigBar, Duration, Legend } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection, ScriptsSection, useScripts } from './sections';
import { DetailHead, KeyValues, Split, clockOf, filtered, supports, type PerfContext } from './shared';
import { FunctionsSection } from './Functions';

export type FrameOrder = 'longest' | 'time';

export const frameKey = perfRowKey.frames;

/** The interaction a frame held up or ran for, if any. */
export function interactionDuring(frame: PerfFrameEntry, interactions: readonly PerfInteractionEntry[]): PerfInteractionEntry | undefined {
  const end = frame.start + frame.duration;
  let found: PerfInteractionEntry | undefined;
  for (const entry of interactions) {
    if (entry.start < end && entry.start + entry.duration > frame.start && (!found || entry.duration > found.duration)) found = entry;
  }
  return found;
}

/**
 * What a frame was doing, in a few words: the interaction it was in, else its longest script, said to be part of the
 * page load when it came before the load event.
 */
export function frameDuring(ctx: PerfContext, frame: PerfFrameEntry): string | undefined {
  const interaction = interactionDuring(frame, ctx.lists.interactions);
  if (interaction) return `${interaction.type} on ${targetLabel(interaction.target)}`;
  const loaded = loadEnd(ctx);
  const loading = loaded !== undefined && frame.start < loaded;
  if (frame.type !== 'loaf') return loading ? 'page load' : undefined;
  const script = [...frame.scripts].sort((a, b) => b.duration - a.duration)[0];
  let what: string | undefined;
  if (script) {
    const label = scriptLabel(script, describeScript(script), ctx.env?.build === 'production');
    const file = fileOf(script.url);
    what = file && label !== 'React event dispatch' ? `${label} · ${file}` : label;
  }
  if (loading) return what ? `page load · ${what}` : 'page load';
  return what;
}

/** When the page load's load event ended, as a page time; route changes have none. */
export function loadEnd(ctx: PerfContext): number | undefined {
  const { navigation } = ctx;
  const load = navigation?.timing?.load;
  return load === undefined ? undefined : (navigation?.start ?? 0) + load;
}

export function FramesView({
  ctx,
  order,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  order: FrameOrder;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.frames;
  const items = useMemo(() => {
    const shown = [...filtered(all, ctx.matcher, frameSearchText)];
    return order === 'longest' ? shown.sort((a, b) => b.duration - a.duration || a.start - b.start) : shown;
  }, [all, ctx.matcher, order]);
  const selected = selectedKey === null ? undefined : all.find((entry) => frameKey(entry) === selectedKey);
  const skipped = ctx.slice.skipped.frames;
  const blocking = all.reduce((sum, frame) => sum + (frame.type === 'loaf' ? frame.blocking : Math.max(0, frame.duration - 50)), 0);

  const list = (
    <PerfList
      ctx={ctx}
      list="frames"
      items={items}
      rowKey={frameKey}
      columns="pf-fr"
      label="Long frames"
      strip={
        <div className="pf-strip">
          <strong>{all.length === 1 ? '1 long frame' : `${all.length} long frames`}</strong>
          <span className="pf-ellipsis">
            {formatMs(blocking)} blocking in all{skipped ? ` · ${skipped} skipped by the rate limit` : ''}
          </span>
        </div>
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>During</span>
          <span className="num">Blocking</span>
          <span className="num">Duration</span>
        </>
      }
      row={(frame) => (
        <>
          <span className="pf-t">{formatAt(frame.start)}</span>
          <span className="pf-sans">{frameDuring(ctx, frame) ?? <span className="pf-faint">—</span>}</span>
          <span className="num pf-muted">{frame.type === 'loaf' ? formatMs(frame.blocking) : '—'}</span>
          <Duration value={frame.duration} />
        </>
      )}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No long frames' : 'No long frames match'}>
          <p>
            {all.length > 0
              ? 'Change the filter to see the others.'
              : supports(ctx, 'long-animation-frame')
                ? 'Frames that take longer than 50 ms, and keep the page from responding, show up here.'
                : 'This browser does not report long animation frames; Chrome and Edge do, from version 123.'}
          </p>
        </EmptyMessage>
      }
    />
  );

  return <Split list={list} detail={selected && <FrameDetail ctx={ctx} frame={selected} onClose={() => onSelect(null)} />} />;
}

function FrameDetail({ ctx, frame, onClose }: { ctx: PerfContext; frame: PerfFrameEntry; onClose: () => void }) {
  const parts = frameParts(frame);
  const commits = useMemo(() => overlapping(ctx.slice, frame.start, frame.start + frame.duration).commits, [ctx.slice, frame]);
  const interaction = interactionDuring(frame, ctx.lists.interactions);
  const clock = clockOf(ctx, frame);
  const largest = largestPart(parts);
  const frames = useMemo(() => [frame], [frame]);
  const scripts = useScripts(ctx, frames);
  const top = scripts[0];

  return (
    <>
      <DetailHead title={`Long frame · ${formatMs(frame.duration)}`} note={clock ? `${formatAt(frame.start)} · ${clock}` : formatAt(frame.start)} onClose={onClose} />
      <div className="detail-body">
        <div className="diagnosis pf-why warn">
          <div className="diagnosis-head">
            <strong>
              {formatMs(frame.duration)} frame{frame.type === 'loaf' && `, ${formatMs(frame.blocking)} of it blocking`}
            </strong>
          </div>
          <p>
            The page could not respond to input while it ran.{' '}
            {top && largest.label === 'Tasks' ? (
              <>
                Most of it went to scripts: <b>{top.label}</b> ran for <b>{formatMs(top.script.duration)}</b>.
              </>
            ) : largest.label === 'Style, layout and paint' ? (
              <>
                Most of it went to rendering: style, layout and paint took <b>{formatMs(largest.value)}</b>.
              </>
            ) : null}
          </p>
        </div>
        {frame.type === 'loaf' && (
          <section className="section">
            <h3>Where the time went</h3>
            <BigBar parts={parts} />
            <Legend parts={parts.filter((part) => part.value >= 0.05)} values />
          </section>
        )}
        <FunctionsSection ctx={ctx} from={frame.start} to={frame.start + frame.duration} />
        <ScriptsSection ctx={ctx} scripts={scripts} handler={readableName(interaction?.target?.handler, ctx.env?.build === 'production')} title="Scripts in the frame" />
        {commits.length > 0 && <ComponentsSection commits={commits} title={`${rendererName(commits)} rendered`} />}
        <AroundFold sessionId={ctx.sessionId} anchor={{ tab: 'performance', list: 'frames', key: frameKey(frame) }} />
        <section className="section">
          <h3>Frame</h3>
          <KeyValues
            rows={[
              ['Started', clock ? `${formatAt(frame.start)} after load · ${clock}` : `${formatAt(frame.start)} after load`],
              ['Duration', formatMs(frame.duration)],
              frame.type === 'loaf' && ['Blocking', formatMs(frame.blocking)],
              interaction && [
                'During',
                <button key="open" type="button" className="link-button" onClick={() => ctx.open('interactions', String(interaction.id))}>
                  {interaction.type} on {targetLabel(interaction.target)} · {formatMs(interaction.duration)} →
                </button>,
              ],
            ]}
          />
        </section>
      </div>
    </>
  );
}
