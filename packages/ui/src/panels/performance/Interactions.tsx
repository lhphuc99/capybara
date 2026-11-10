import { describeScript, overlapping, topComponents, type PerfInteractionEntry } from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import {
  RATING_TONE,
  formatAt,
  formatMs,
  interactionParts,
  interactionSearchText,
  isInlineHandler,
  largestPart,
  rateInteraction,
  readableName,
  scriptLabel,
  targetLabel,
} from '../../perf';
import { Axis, Duration, Legend, PhaseBar, RatingPill } from './charts';
import { PerfList } from './PerfList';
import { ComponentsSection, Lanes, ScriptsSection, useScripts, type Box, type Lane, type ScriptInfo } from './sections';
import { DetailHead, HighlightButton, KeyValues, Split, clockOf, filtered, supports, type PerfContext } from './shared';

export type InteractionFilter = 'all' | 'click' | 'key' | 'slow';
export type InteractionOrder = 'slowest' | 'time';

const KEY_EVENTS = new Set(['keydown', 'keyup', 'keypress']);
const TICKS = [200, 500];

export function interactionMatches(entry: PerfInteractionEntry, filter: InteractionFilter): boolean {
  if (filter === 'click') return !KEY_EVENTS.has(entry.type);
  if (filter === 'key') return KEY_EVENTS.has(entry.type);
  if (filter === 'slow') return entry.duration >= 200;
  return true;
}

export const interactionKey = (entry: PerfInteractionEntry) => String(entry.id);

/** The scale of the phase bars: past the poor threshold, and past the slowest interaction shown. */
export function phaseMax(entries: readonly PerfInteractionEntry[]): number {
  let max = 520;
  for (const entry of entries) if (entry.duration * 1.04 > max) max = entry.duration * 1.04;
  return max;
}

export function InteractionsView({
  ctx,
  filter,
  order,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  filter: InteractionFilter;
  order: InteractionOrder;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.interactions;
  const items = useMemo(() => {
    const shown = filtered(all, ctx.matcher, interactionSearchText).filter((entry) => interactionMatches(entry, filter));
    return order === 'slowest' ? shown.sort((a, b) => b.duration - a.duration || a.start - b.start) : shown;
  }, [all, ctx.matcher, filter, order]);
  const max = useMemo(() => phaseMax(items), [items]);
  const selected = selectedKey === null ? undefined : all.find((entry) => interactionKey(entry) === selectedKey);
  const inp = ctx.navigation?.metrics.INP;
  const slowest = all.reduce((longest, entry) => Math.max(longest, entry.duration), 0);
  const skipped = ctx.slice.skipped.interactions;

  const strip = (
    <div className="pf-strip">
      {inp ? (
        <>
          <strong>INP {formatMs(inp.value)}</strong>
          <RatingPill rating={inp.rating} />
          <span className="pf-ellipsis">
            {inp.value >= slowest ? `the slowest of ${all.length}` : `from ${all.length} interactions`}
            {skipped ? ` · ${skipped} skipped by the rate limit` : ''}
          </span>
        </>
      ) : (
        <span className="pf-ellipsis">
          {all.length} interactions{skipped ? ` · ${skipped} skipped by the rate limit` : ''}
        </span>
      )}
      <Legend parts={interactionParts({ inputDelay: 0, processing: 0, presentation: 0 })} />
    </div>
  );

  const list = (
    <PerfList
      items={items}
      rowKey={interactionKey}
      columns="pf-ix"
      label="Interactions"
      strip={strip}
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>Target</span>
          <Axis max={max} ticks={TICKS} title="Phases" />
          <span className="num">Duration</span>
        </>
      }
      row={(entry) => <InteractionCells entry={entry} max={max} inp={entry.id === ctx.inpId} />}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No interactions yet' : 'No interactions match'}>
          <p>
            {all.length > 0
              ? 'Change the filter to see the others.'
              : supports(ctx, 'event')
                ? 'Click, tap or type in the page. Interactions quicker than 16 ms are not recorded.'
                : 'This browser does not report interactions (Event Timing).'}
          </p>
        </EmptyMessage>
      }
    />
  );

  return <Split list={list} detail={selected && <InteractionDetail ctx={ctx} entry={selected} onClose={() => onSelect(null)} />} />;
}

export function InteractionCells({ entry, max, inp }: { entry: PerfInteractionEntry; max: number; inp: boolean }) {
  return (
    <>
      <span className="pf-t">{formatAt(entry.start)}</span>
      <span className="pf-target" title={entry.target?.selector}>
        <span>
          <span className="pf-ev">{entry.type}</span> {targetLabel(entry.target)}
        </span>
        {inp && <span className="pf-tag accent">INP</span>}
      </span>
      <PhaseBar parts={interactionParts(entry)} max={max} ticks={TICKS} />
      <Duration value={entry.duration} rating={rateInteraction(entry.duration)} />
    </>
  );
}

export function InteractionDetail({ ctx, entry, onClose }: { ctx: PerfContext; entry: PerfInteractionEntry; onClose: () => void }) {
  const end = entry.start + entry.duration;
  const around = useMemo(() => overlapping(ctx.slice, entry.start, end), [ctx.slice, entry.start, end]);
  const frames = around.frames;
  const commits = around.commits;
  const parts = interactionParts(entry);
  const target = entry.target;
  const clock = clockOf(ctx, entry.start);
  const scripts = useScripts(ctx, frames);
  const production = ctx.env?.build === 'production';
  const handler = readableName(target?.handler, production);

  // Times on the lanes are from the interaction's start; a frame that held up its input begins before it.
  const from = Math.min(0, ...frames.map((frame) => frame.start - entry.start));
  const to = Math.max(entry.duration, ...frames.map((frame) => frame.start + frame.duration - entry.start), ...commits.map((commit) => commit.start + commit.duration - entry.start));
  const lanes: Lane[] = [{ label: 'Interaction', boxes: phaseBoxes(entry) }];
  if (frames.length > 0) {
    lanes.push({ label: 'Long frame', boxes: frames.flatMap((frame) => frameBoxes(frame, entry.start)) });
    if (scripts.length > 0) {
      lanes.push({
        label: 'Scripts',
        boxes: scripts.map(({ script, label }) => ({
          from: script.start - entry.start,
          to: script.start + script.duration - entry.start,
          color: 1,
          label: `${label} · ${formatMs(script.duration)}`,
        })),
      });
    }
  }
  if (commits.length > 0) {
    lanes.push({
      label: 'React',
      boxes: commits.map((commit) => {
        const top = commit.components[0];
        return {
          from: commit.start - entry.start,
          to: commit.start + commit.duration - entry.start,
          color: 'l',
          light: true,
          label: `render ${formatMs(commit.duration)}${top ? ` · ${top.name} most` : ''}`,
        };
      }),
    });
  }

  return (
    <>
      <DetailHead
        title={`${entry.type} · ${targetLabel(target)}`}
        note={clock ? `${formatAt(entry.start)} · ${clock}` : formatAt(entry.start)}
        actions={target && <HighlightButton ctx={ctx} selector={target.selector} />}
        onClose={onClose}
      />
      <div className="detail-body">
        <InteractionWhy ctx={ctx} entry={entry} scripts={scripts} />
        <section className="section">
          <h3>
            Phases and what ran <span className="pf-h3note">0 = the {entry.type}</span>
          </h3>
          <Lanes lanes={lanes} from={from} to={to} guides={[entry.inputDelay, entry.inputDelay + entry.processing]} />
          <Legend parts={parts} values />
        </section>
        {commits.length > 0 && <ComponentsSection commits={commits} />}
        {ctx.env?.react && !ctx.env.react.profiling && commits.length === 0 && (
          <p className="note">React render times need a development build of React.</p>
        )}
        <ScriptsSection ctx={ctx} scripts={scripts} handler={handler} title={frames.length > 1 ? 'Scripts in the long frames' : 'Scripts in the long frame'} />
        <section className="section">
          <h3>Event</h3>
          <KeyValues
            rows={[
              ['Target', target?.selector ?? 'an element no longer on the page'],
              target?.text !== undefined && ['Text', target.text],
              readableName(target?.component, production) !== undefined && ['Component', target!.component],
              handler !== undefined && ['Handler', handler],
              ['Started', clock ? `${formatAt(entry.start)} after load · ${clock}` : `${formatAt(entry.start)} after load`],
              ['Phases', parts.map((part) => `${part.label.toLowerCase()} ${formatMs(part.value)}`).join(' · ')],
            ]}
          />
        </section>
      </div>
    </>
  );
}

function phaseBoxes(entry: PerfInteractionEntry): Box[] {
  const boxes: Box[] = [];
  let at = 0;
  for (const part of interactionParts(entry)) {
    if (part.value > 0) {
      boxes.push({
        from: at,
        to: at + part.value,
        color: part.color,
        label: part.label === 'Processing' ? `Processing ${formatMs(part.value)}` : undefined,
        title: `${part.label} ${formatMs(part.value)}`,
      });
    }
    at += part.value;
  }
  return boxes;
}

function frameBoxes(frame: PerfContext['lists']['frames'][number], origin: number): Box[] {
  const start = frame.start - origin;
  const end = start + frame.duration;
  const label = `${formatMs(frame.duration)}${frame.type === 'loaf' ? ` · blocking ${formatMs(frame.blocking)}` : ''}`;
  if (frame.type !== 'loaf' || !frame.renderStart || frame.renderStart <= frame.start) return [{ from: start, to: end, color: 'n', light: true, label }];
  const rendering = Math.min(frame.styleStart ?? frame.renderStart, frame.start + frame.duration) - origin;
  return [
    { from: start, to: rendering, color: 'n', light: true, label },
    { from: rendering, to: end, color: 2, title: `Style, layout and paint ${formatMs(end - rendering)}` },
  ];
}

/** What took the time, in a sentence, from the interaction's phases and what overlapped it. */
function InteractionWhy({ ctx, entry, scripts }: { ctx: PerfContext; entry: PerfInteractionEntry; scripts: ScriptInfo[] }) {
  const rating = rateInteraction(entry.duration);
  return (
    <div className={`diagnosis pf-why ${RATING_TONE[rating]}`}>
      <div className="diagnosis-head">
        <strong>
          {formatMs(entry.duration)} from {entry.type} to next paint
        </strong>
        <RatingPill rating={rating} />
        <span className="note">good is 200 ms or less</span>
      </div>
      <p>{interactionStory(ctx, entry, scripts)}</p>
    </div>
  );
}

/**
 * What took an interaction's time, in a sentence, from its phases and what ran meanwhile. `scripts` are those of its
 * frames once mapped; without them, scripts are told apart by their URLs alone.
 */
export function interactionStory(ctx: PerfContext, entry: PerfInteractionEntry, scripts?: ScriptInfo[]): ReactNode {
  const largest = largestPart(interactionParts(entry));
  const { frames, commits } = overlapping(ctx.slice, entry.start, entry.start + entry.duration);
  const production = ctx.env?.build === 'production';
  const infoOf = (frame: (typeof frames)[number]): ScriptInfo[] =>
    frame.type !== 'loaf'
      ? []
      : frame.scripts.map((script) => {
          const view = describeScript(script);
          return { script, located: null, view, label: scriptLabel(script, view, production) };
        });
  let text: ReactNode;
  if (largest.label === 'Processing') {
    // Commits React made for the handlers; one in the presentation phase (an effect's update) is not part of it.
    const from = entry.start + entry.inputDelay;
    const to = from + entry.processing;
    const rendered = commits.filter((commit) => commit.start < to && commit.start + commit.duration > from);
    const react = Math.min(
      entry.processing,
      rendered.reduce((sum, commit) => sum + commit.duration, 0),
    );
    const top = topComponents(rendered, 1)[0];
    const rest = entry.processing - react;
    const handler = readableName(entry.target?.handler, production);
    // The app's own longest script, by a name people would know: not a package's, and not a minifier's.
    const own = (scripts ?? frames.flatMap(infoOf))
      .filter((info) => info.view.kind === 'app' && info.label !== info.script.invoker)
      .sort((a, b) => b.script.duration - a.script.duration)[0];
    const pieces: ReactNode[] = [];
    if (react >= 1) {
      pieces.push(
        <span key="react">
          React rendered for <b>{formatMs(react)}</b>
          {top && (
            <>
              , most of it in <b>{top.name}</b> ({formatMs(top.self)} of its own time)
            </>
          )}
        </span>,
      );
    }
    if (handler && rest > 5) {
      pieces.push(
        <span key="handler">
          {isInlineHandler(handler) ? (
            <>
              its <b>{handler}</b> handler
            </>
          ) : (
            <b>{handler}</b>
          )}{' '}
          and what it called ran for about <b>{formatMs(rest)}</b>
        </span>,
      );
    } else if (own && own.script.duration > 5) {
      pieces.push(
        <span key="script">
          <b>{own.label}</b> ran for <b>{formatMs(own.script.duration)}</b>
        </span>,
      );
    }
    text = (
      <>
        Processing took <b>{`${formatMs(entry.processing)} of the ${formatMs(entry.duration)}`}</b>
        {pieces.length > 0 ? (
          <>
            : {pieces[0]}
            {pieces[1] && <>, and {pieces[1]}</>}.
          </>
        ) : production ? (
          ': the event handlers, and what they made React render. A production build shortens names and gives no render times; the development build tells which handler and components.'
        ) : (
          ': the event handlers ran that long.'
        )}
      </>
    );
  } else if (largest.label === 'Input delay') {
    const before = frames.find((frame) => frame.start < entry.start);
    const script = before ? infoOf(before).sort((a, b) => b.script.duration - a.script.duration)[0] : undefined;
    text = (
      <>
        The page was busy when the {entry.type} came: it waited <b>{formatMs(entry.inputDelay)}</b> before its handlers could run.
        {before && (
          <>
            {' '}A {formatMs(before.duration)} frame was running{script ? <>, mostly <b>{script.label}</b></> : ''}.
          </>
        )}
      </>
    );
  } else {
    text = (
      <>
        The handlers were done after {formatMs(entry.inputDelay + entry.processing)}; painting the next frame took{' '}
        <b>{formatMs(entry.presentation)}</b> more, for style, layout and paint of what changed.
      </>
    );
  }
  return text;
}
