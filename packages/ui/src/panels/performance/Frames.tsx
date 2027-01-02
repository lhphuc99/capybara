import { describeScript, frameBlocking, overlapping, perfRowKey, rendererName, type PerfFrameEntry, type PerfInteractionEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { AroundFold } from '../../components/Around';
import { EmptyMessage } from '../../components/EmptyMessage';
import { fileOf, formatAt, formatMs, frameParts, frameSearchText, largestPart, readableName, scriptLabel, targetLabel } from '../../perf';
import { BigBar, Duration, Legend } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection, ScriptsSection, useScripts } from './sections';
import { DetailHead, KeyValues, Split, clockOf, filtered, supports, startedText, type PerfContext } from './shared';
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
  if (frame.type === 'flutter') return `build ${formatMs(frame.build)}, raster ${formatMs(frame.raster)}`;
  const interaction = interactionDuring(frame, ctx.lists.interactions);
  if (interaction) return `${interaction.type} on ${targetLabel(interaction.target)}`;
  const loaded = loadEnd(ctx);
  const loading = loaded !== undefined && frame.start < loaded;
  if (frame.type !== 'loaf') return appStart(ctx, frame) ?? (loading ? 'page load' : undefined);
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

/** What of an app's start a task was: running its JavaScript, or its first render. */
function appStart(ctx: PerfContext, frame: PerfFrameEntry): string | undefined {
  const startup = ctx.slice.navigations.find((navigation) => navigation.startup)?.startup;
  if (!startup || frame.type !== 'longtask') return undefined;
  if (startup.ran !== undefined && frame.start < startup.ran) return 'starting its JavaScript';
  return startup.render !== undefined && frame.start < startup.render ? 'the first render' : undefined;
}

const NOUNS = { 'react-native': ['long task', 'Long task', 'Blocking'], flutter: ['late frame', 'Late frame', 'Late by'] } as const;
/** What the tab calls these, in an app or on a page. */
const nounsOf = (ctx: PerfContext) => (ctx.app ? NOUNS[ctx.app] : (['long frame', 'Long frame', 'Blocking'] as const));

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
  const blocking = all.reduce((sum, frame) => sum + frameBlocking(frame), 0);
  const [noun, Noun, over] = nounsOf(ctx);

  const list = (
    <PerfList
      ctx={ctx}
      list="frames"
      items={items}
      rowKey={frameKey}
      columns="pf-fr"
      label={`${Noun}s`}
      strip={
        <div className="pf-strip">
          <strong>{all.length === 1 ? `1 ${noun}` : `${all.length} ${noun}s`}</strong>
          <span className="pf-ellipsis">
            {ctx.app === 'flutter' ? `${formatMs(blocking)} late in all` : `${formatMs(blocking)} blocking in all`}{skipped ? ` · ${skipped} skipped by the rate limit` : ''}
          </span>
        </div>
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>{ctx.app === 'flutter' ? 'Build and raster' : 'During'}</span>
          <span className="num">{over}</span>
          <span className="num">Duration</span>
        </>
      }
      row={(frame) => (
        <>
          <span className="pf-t">{formatAt(frame.start)}</span>
          <span className="pf-sans">{frameDuring(ctx, frame) ?? <span className="pf-faint">—</span>}</span>
          <span className="num pf-muted">{formatMs(frameBlocking(frame))}</span>
          <Duration value={frame.duration} />
        </>
      )}
      empty={
        <EmptyMessage title={all.length === 0 ? `No ${noun}s` : `No ${noun}s match`}>
          <p>
            {all.length > 0
              ? 'Change the filter to see the others.'
              : ctx.app === 'flutter'
                ? 'Frames whose build or raster takes longer than the display gives one show up here.'
                : ctx.app
                  ? supports(ctx, 'longtask')
                    ? 'Times the JavaScript thread is busy for more than 50 ms, and handles no touch, show up here.'
                    : 'This React Native does not report long tasks.'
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

function flutterWhy({ build, raster, budget }: Extract<PerfFrameEntry, { type: 'flutter' }>): string {
  const part = build >= raster ? `Building it in Dart took ${formatMs(build)}` : `Drawing it on the raster thread took ${formatMs(raster)}`;
  return `${part}, where the display gives ${formatMs(budget)}: the screen showed the frame before it for longer.`;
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
  const [, Noun] = nounsOf(ctx);

  return (
    <>
      <DetailHead title={`${Noun} · ${formatMs(frame.duration)}`} note={clock ? `${formatAt(frame.start)} · ${clock}` : formatAt(frame.start)} onClose={onClose} />
      <div className="detail-body">
        <div className="diagnosis pf-why warn">
          <div className="diagnosis-head">
            <strong>
              {frame.type === 'flutter'
                ? `${formatMs(frame.duration)} frame, late by ${formatMs(frameBlocking(frame))}`
                : frame.type === 'longtask'
                  ? `${formatMs(frame.duration)} in one go`
                  : `${formatMs(frame.duration)} frame, ${formatMs(frame.blocking)} of it blocking`}
            </strong>
          </div>
          <p>
            {frame.type === 'flutter'
              ? flutterWhy(frame)
              : ctx.app
                ? 'The JavaScript thread was busy with this alone: no touch was handled until it was done. Record a trace to see which functions ran.'
                : 'The page could not respond to input while it ran.'}{' '}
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
        {frame.type !== 'longtask' && (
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
          <h3>{frame.type === 'longtask' ? 'Task' : 'Frame'}</h3>
          <KeyValues
            rows={[
              ['Started', startedText(ctx, frame.start, clock)],
              ['Duration', formatMs(frame.duration)],
              frame.type === 'loaf' && ['Blocking', formatMs(frame.blocking)],
              frame.type === 'flutter' && ['Budget', `${formatMs(frame.budget)}, at ${Math.round(1_000 / frame.budget)} Hz`],
              frame.type === 'flutter' && frame.number !== undefined && ['Number', String(frame.number)],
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
