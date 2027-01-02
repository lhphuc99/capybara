import { baselineInteraction, describeScript, interactionUnderOther, measuredUnder, overlapping, perfRowKey, rendererName, topComponents, type PerfInteractionEntry } from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import { AroundFold } from '../../components/Around';
import { EmptyMessage } from '../../components/EmptyMessage';
import { formatClock } from '../../format';
import {
  RATING_TONE,
  compare,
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
  type Delta,
} from '../../perf';
import { Axis, Duration, Legend, PhaseBar, RatingPill } from './charts';
import { usePlaces } from '../../source/locate';
import { PerfList } from './PerfList';
import { FunctionsSection, SlowestFunction } from './Functions';
import { taskLabel, threadName } from '../../threads';
import { renderNote, rendererOf } from './Renders';
import { ComponentsSection, Lanes, ScriptsSection, useScripts, type Box, type Lane, type ScriptInfo } from './sections';
import { ConditionsTag, DetailHead, HighlightButton, KeyValues, Split, clockOf, filtered, supports, startedText, type PerfContext } from './shared';
import { OpenSourceButton, PlaceLink } from '../../source/Source';

export type InteractionFilter = 'all' | 'click' | 'key' | 'slow';
export type InteractionOrder = 'slowest' | 'time';

const KEY_EVENTS = new Set(['keydown', 'keyup', 'keypress', 'key']);
const TICKS = [200, 500];

export function interactionMatches(entry: PerfInteractionEntry, filter: InteractionFilter): boolean {
  if (filter === 'click') return !KEY_EVENTS.has(entry.type);
  if (filter === 'key') return KEY_EVENTS.has(entry.type);
  if (filter === 'slow') return entry.duration >= 200;
  return true;
}

export const interactionKey = perfRowKey.interactions;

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
            {ctx.inpId === undefined
              ? // After Clear, or past what the list keeps: INP is the page's since it loaded.
                'of an interaction no longer in this list; INP counts the page since it loaded'
              : inp.value >= slowest
                ? `the slowest of ${all.length}`
                : `from ${all.length} interactions`}
            {skipped ? ` · ${skipped} skipped by the rate limit` : ''}
          </span>
        </>
      ) : (
        <span className="pf-ellipsis">
          {ctx.app ? `${all.length} ${all.length === 1 ? 'press' : 'presses'}` : `${all.length} interactions`}{skipped ? ` · ${skipped} skipped by the rate limit` : ''}
        </span>
      )}
      <Legend parts={interactionParts({ ...(ctx.app && { type: 'press' }), inputDelay: 0, processing: 0, presentation: 0 })} />
    </div>
  );

  const list = (
    <PerfList
      ctx={ctx}
      list="interactions"
      items={items}
      rowKey={interactionKey}
      columns="pf-ix"
      label={ctx.app ? 'Presses' : 'Interactions'}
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
      row={(entry) => <InteractionCells entry={entry} max={max} inp={entry.id === ctx.inpId} delta={interactionDelta(ctx, entry)} under={measuredUnder(ctx.slice, entry.start)} />}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No interactions yet' : 'No interactions match'}>
          <p>
            {all.length > 0
              ? 'Change the filter to see the others.'
              : ctx.app
                ? supports(ctx, 'event')
                  ? 'Press something in the app. Presses quicker than 16 ms are not recorded.'
                  : 'This React Native does not time presses.'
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

/**
 * How an interaction compares with the baseline's measurement of the same one, when there is one, it differs, and
 * both were measured under the same conditions.
 */
export function interactionDelta(ctx: PerfContext, entry: PerfInteractionEntry): Delta | undefined {
  const before = baselineInteraction(ctx.baseline, entry, ctx.sessionId);
  return before && !interactionUnderOther(ctx.slice, before, entry) ? compare(entry.duration, before.duration) : undefined;
}

export function DeltaTag({ delta }: { delta: Delta | undefined }) {
  if (!delta) return null;
  return (
    <span className={`pf-tag pf-delta ${delta.better ? 'better' : 'worse'}`} title={delta.better ? 'Faster than the baseline' : 'Slower than the baseline'}>
      {delta.text}
    </span>
  );
}

export function InteractionCells({ entry, max, inp, delta, under = '' }: { entry: PerfInteractionEntry; max: number; inp: boolean; delta?: Delta; under?: string }) {
  return (
    <>
      <span className="pf-t">{formatAt(entry.start)}</span>
      <span className="pf-target" title={entry.target?.selector}>
        <span>
          <span className="pf-ev">{entry.type}</span> {targetLabel(entry.target)}
        </span>
        {inp && <span className="pf-tag accent">INP</span>}
        <DeltaTag delta={delta} />
        <ConditionsTag label={under} />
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
  const clock = clockOf(ctx, entry);
  const scripts = useScripts(ctx, frames);
  const production = ctx.env?.build === 'production';
  const handler = readableName(target?.handler, production);
  const component = readableName(target?.component, production);
  const places = useMemo(() => [target?.source], [target]);
  const placed = usePlaces(ctx.sessionId, places);
  const position = placed(target?.source);

  // Times on the lanes are from the interaction's start; a frame that held up its input begins before it.
  const from = Math.min(0, ...frames.map((frame) => frame.start - entry.start));
  const to = Math.max(entry.duration, ...frames.map((frame) => frame.start + frame.duration - entry.start), ...commits.map((commit) => commit.start + commit.duration - entry.start));
  const lanes: Lane[] = [{ label: 'Interaction', boxes: phaseBoxes(entry) }];
  if (frames.length > 0) {
    lanes.push({ label: ctx.app ? 'Long task' : 'Long frame', boxes: frames.flatMap((frame) => frameBoxes(frame, entry.start)) });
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
      label: rendererName(commits),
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

  // A worker's work is not what the page waited for, unless it waited for its answer: shown beside, in lanes of its own.
  const tasks = overlapping(ctx.slice, entry.start + from, entry.start + to).tasks;
  for (const thread of new Set(tasks.map((task) => task.thread))) {
    lanes.push({
      label: threadName(ctx.session.threads, thread) ?? 'worker',
      boxes: tasks
        .filter((task) => task.thread === thread)
        .map((task) => ({ from: task.start - entry.start, to: task.start + task.duration - entry.start, color: 'n', light: true, label: `${taskLabel(task)} · ${formatMs(task.duration)}` })),
    });
  }

  return (
    <>
      <DetailHead
        title={`${entry.type} · ${targetLabel(target)}`}
        note={clock ? `${formatAt(entry.start)} · ${clock}` : formatAt(entry.start)}
        actions={
          target && (
            <>
              <OpenSourceButton sessionId={ctx.sessionId} position={placed(target.source)} />
              <HighlightButton ctx={ctx} selector={target.selector} />
            </>
          )
        }
        onClose={onClose}
      />
      <div className="detail-body">
        <InteractionWhy ctx={ctx} entry={entry} scripts={scripts}>
          {/* Where to look in the code, beside what took the time. Not a place that maps to no file of the app. */}
          {target?.source && position !== null && (
            <p className="pf-why-where">
              {handler !== undefined ? <b>{handler}</b> : 'Rendered'}
              {component !== undefined ? (
                <>
                  {' '}
                  in <b>{component}</b>
                  {' · '}
                </>
              ) : handler !== undefined ? (
                ' · '
              ) : (
                ' at '
              )}
              <PlaceLink sessionId={ctx.sessionId} place={target.source} position={position} />
            </p>
          )}
          <SlowestFunction ctx={ctx} from={entry.start} to={end} />
        </InteractionWhy>
        <BaselineCompare ctx={ctx} entry={entry} />
        <FunctionsSection
          ctx={ctx}
          from={entry.start}
          to={end}
          phases={[
            { label: 'Input delay', from: entry.start, to: entry.start + entry.inputDelay },
            { label: 'Processing', from: entry.start + entry.inputDelay, to: entry.start + entry.inputDelay + entry.processing },
            { label: ctx.app ? 'Mounting' : 'Presentation', from: entry.start + entry.inputDelay + entry.processing, to: end },
          ]}
        />
        <section className="section">
          <h3>
            Phases and what ran <span className="pf-h3note">0 = the {entry.type}</span>
          </h3>
          <Lanes lanes={lanes} from={from} to={to} guides={[entry.inputDelay, entry.inputDelay + entry.processing]} />
          <Legend parts={parts} values />
        </section>
        {commits.length > 0 && <ComponentsSection commits={commits} />}
        {commits.length === 0 && renderNote(ctx) && <p className="note">{renderNote(ctx)}</p>}
        <ScriptsSection ctx={ctx} scripts={scripts} handler={handler} title={frames.length > 1 ? 'Scripts in the long frames' : 'Scripts in the long frame'} />
        <AroundFold sessionId={ctx.sessionId} anchor={{ tab: 'performance', list: 'interactions', key: interactionKey(entry) }} />
        <section className="section">
          <h3>Event</h3>
          <KeyValues
            rows={[
              ['Target', target?.selector ?? 'an element no longer on the page'],
              target?.text !== undefined && ['Text', target.text],
              component !== undefined && ['Component', component],
              handler !== undefined && ['Handler', handler],
              // Where the app's code gave it the handler, or renders it when the handler is not the app's.
              target?.source && [handler === undefined ? 'Rendered at' : 'Source', <PlaceLink key="source" sessionId={ctx.sessionId} place={target.source} position={placed(target.source)} />],
              ['Started', startedText(ctx, entry.start, clock)],
              ['Phases', parts.map((part) => `${part.label.toLowerCase()} ${formatMs(part.value)}`).join(' · ')],
            ]}
          />
        </section>
      </div>
    </>
  );
}

/** The same interaction before and now, on one scale, with which phase made the difference. */
function BaselineCompare({ ctx, entry }: { ctx: PerfContext; entry: PerfInteractionEntry }) {
  const before = baselineInteraction(ctx.baseline, entry, ctx.sessionId);
  if (!before || !ctx.baseline) return null;
  const other = interactionUnderOther(ctx.slice, before, entry);
  if (other) {
    return (
      <section className="section">
        <h3>
          Against the baseline <span className="pf-h3note">taken at {formatClock(ctx.baseline.at)}</span>
        </h3>
        <p className="pf-cmp-text">
          Measured under different conditions: the baseline took {formatMs(before.duration)} {other.baseline ? `at ${other.baseline}` : 'at full speed'}, this {other.now ? `at ${other.now}` : 'at full speed'}.
          They compare once both are measured the same way.
        </p>
      </section>
    );
  }
  const change = entry.duration - before.duration;
  const delta = compare(entry.duration, before.duration);
  const max = Math.max(before.duration, entry.duration);
  const now = interactionParts(entry);
  const then = interactionParts(before);
  // The phase that changed most says where the difference comes from.
  const moved = now.map((part, index) => ({ part, was: then[index]!.value })).sort((a, b) => Math.abs(b.part.value - b.was) - Math.abs(a.part.value - a.was))[0]!;
  return (
    <section className="section">
      <h3>
        Against the baseline <span className="pf-h3note">taken at {formatClock(ctx.baseline.at)}</span>
      </h3>
      <div className="pf-cmp">
        <span className="pf-muted">Baseline</span>
        <PhaseBar parts={then} max={max} />
        <span className="num">{formatMs(before.duration)}</span>
        <span>Now</span>
        <PhaseBar parts={now} max={max} />
        <span className="num">{formatMs(entry.duration)}</span>
      </div>
      <p className="pf-cmp-text">
        {delta ? (
          <>
            <b className={delta.better ? 'pf-better' : 'pf-worse'}>
              {formatMs(Math.abs(change))} {delta.better ? 'faster' : 'slower'}
            </b>{' '}
            ({delta.text}): {moved.part.label.toLowerCase()} went from {formatMs(moved.was)} to {formatMs(moved.part.value)}.
          </>
        ) : (
          'About the same as the baseline: within what one measurement differs from the next.'
        )}
      </p>
    </section>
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
function InteractionWhy({ ctx, entry, scripts, children }: { ctx: PerfContext; entry: PerfInteractionEntry; scripts: ScriptInfo[]; children?: ReactNode }) {
  const rating = rateInteraction(entry.duration);
  return (
    <div className={`diagnosis pf-why ${RATING_TONE[rating]}`}>
      <div className="diagnosis-head">
        <strong>
          {formatMs(entry.duration)} from {entry.type} to {ctx.app ? 'views mounted' : 'next paint'}
        </strong>
        <RatingPill rating={rating} />
        <span className="note">good is 200 ms or less</span>
      </div>
      <p>{interactionStory(ctx, entry, scripts)}</p>
      {children}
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
          {rendererName(rendered)} rendered for <b>{formatMs(react)}</b>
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
          `: the event handlers, and what they made ${rendererOf(ctx)} render. A production build shortens names and gives no render times; the development build tells which handler and components.`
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
        {ctx.app ? 'The JavaScript thread was busy, or the app at rest,' : 'The page was busy'} when the {entry.type} came: it waited <b>{formatMs(entry.inputDelay)}</b> before its handlers could run.
        {before && (
          <>
            {' '}A {formatMs(before.duration)} {ctx.app ? 'task' : 'frame'} was running{script ? <>, mostly <b>{script.label}</b></> : ''}.
          </>
        )}
      </>
    );
  } else {
    text = (
      <>
        The handlers were done after {formatMs(entry.inputDelay + entry.processing)}; {ctx.app ? 'the views took' : 'painting the next frame took'}{' '}
        <b>{formatMs(entry.presentation)}</b> more, {ctx.app ? 'to render in React, lay out and mount.' : 'for style, layout and paint of what changed.'}
      </>
    );
  }
  return text;
}
