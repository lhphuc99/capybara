import { perfRowKey, shiftCauseText, type PerfRect, type PerfShiftCause, type PerfShiftEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import { formatAt, formatMs, formatScore, shiftSearchText, targetLabel, targetText } from '../../perf';
import { HBar } from './charts';
import { usePlaces } from '../../source/locate';
import { PerfList } from './PerfList';
import { DetailHead, HighlightButton, KeyValues, Split, clockOf, filtered, supports, type PerfContext } from './shared';
import { PlaceLink } from '../../source/Source';

export type ShiftFilter = 'all' | 'counted';

export const shiftKey = perfRowKey.shifts;

export function shiftTarget(entry: PerfShiftEntry): string {
  const [first, ...rest] = entry.sources;
  if (!first) return 'an element no longer on the page';
  return rest.length > 0 ? `${targetLabel(first.target)} +${rest.length}` : targetLabel(first.target);
}

/** How a source moved, from its rectangle in the viewport before and after, in CSS pixels. */
export function movement(from?: PerfRect, to?: PerfRect): string {
  if (!from && to) return 'came into view';
  if (from && !to) return 'left the view';
  if (!from || !to) return 'moved';
  const moves: string[] = [];
  const dy = Math.round(to[1] - from[1]);
  const dx = Math.round(to[0] - from[0]);
  if (dy) moves.push(`${dy > 0 ? 'down' : 'up'} ${Math.abs(dy)} px`);
  if (dx) moves.push(`${dx > 0 ? 'right' : 'left'} ${Math.abs(dx)} px`);
  const sizes: string[] = [];
  const dh = Math.round(to[3] - from[3]);
  const dw = Math.round(to[2] - from[2]);
  if (dh) sizes.push(`${Math.abs(dh)} px ${dh > 0 ? 'taller' : 'shorter'}`);
  if (dw) sizes.push(`${Math.abs(dw)} px ${dw > 0 ? 'wider' : 'narrower'}`);
  const text = [moves.length > 0 && `moved ${moves.join(' and ')}`, sizes.length > 0 && `now ${sizes.join(' and ')}`].filter(Boolean).join(', ');
  return text || 'moved less than a pixel';
}

export function ShiftsView({
  ctx,
  filter,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  filter: ShiftFilter;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.shifts;
  const items = useMemo(
    () => filtered(all, ctx.matcher, shiftSearchText).filter((entry) => filter === 'all' || !entry.hadRecentInput),
    [all, ctx.matcher, filter],
  );
  const max = useMemo(() => items.reduce((largest, entry) => Math.max(largest, entry.value), 0), [items]);
  const selected = selectedKey === null ? undefined : all.find((entry) => shiftKey(entry) === selectedKey);
  const cls = ctx.navigation?.metrics.CLS;
  const uncounted = all.filter((entry) => entry.hadRecentInput).length;

  const list = (
    <PerfList
      ctx={ctx}
      list="shifts"
      items={items}
      rowKey={shiftKey}
      columns="pf-sh"
      label="Layout shifts"
      strip={
        <div className="pf-strip">
          {cls && <strong>CLS {formatScore(cls.value)}</strong>}
          <span className="pf-ellipsis">
            {all.length === 1 ? '1 shift' : `${all.length} shifts`}
            {uncounted > 0 && ` · ${uncounted} right after input, which CLS leaves out`}
          </span>
        </div>
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>At</span>
          <span>Moved</span>
          <span />
          <span className="num">Score</span>
        </>
      }
      row={(entry) => (
        <>
          <span className="pf-t">{formatAt(entry.start)}</span>
          <span className="pf-target">
            <span className={entry.hadRecentInput ? 'pf-faint' : undefined}>{shiftTarget(entry)}</span>
            {entry.count !== undefined && entry.count > 1 && <span className="pf-tag">{entry.count} frames</span>}
            {entry.hadRecentInput && <span className="pf-tag">after input</span>}
          </span>
          <span className="pf-hbar-cell">
            <HBar value={entry.value} max={max} width={64} color={entry.hadRecentInput ? 'n' : 2} />
          </span>
          <span className="num">{formatScore(entry.value)}</span>
        </>
      )}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No layout shifts' : 'No layout shifts match'}>
          <p>
            {all.length > 0
              ? 'Change the filter to see the others.'
              : supports(ctx, 'layout-shift')
                ? 'Nothing on the page has moved unexpectedly.'
                : 'This browser does not report layout shifts; Chrome and Edge do.'}
          </p>
        </EmptyMessage>
      }
    />
  );

  return <Split list={list} detail={selected && <ShiftDetail ctx={ctx} entry={selected} onClose={() => onSelect(null)} />} />;
}

/** What to do about a likely cause, in one sentence. */
const CAUSE_FIX: Record<PerfShiftCause['kind'], string> = {
  image: 'Give it width and height attributes, or a CSS aspect-ratio, so its room is kept before it loads.',
  iframe: 'Give it width and height, or a CSS aspect-ratio, so its room is kept before it loads.',
  video: 'Give it width and height, or a CSS aspect-ratio, so its room is kept before it loads.',
  font: 'Give the fallback font the web font’s size (size-adjust in @font-face), or use font-display: optional.',
  animation: 'Animate transform instead: it moves pixels, not the layout.',
};

const CAUSE_WHY: Record<PerfShiftCause['kind'], string> = {
  image: 'Finished loading just before, above what moved, by about its own height: it had no size, and took its room only then.',
  iframe: 'Finished loading just before, above what moved, by about its own height: it had no size, and took its room only then.',
  video: 'Finished loading just before, above what moved, by about its own height: it had no size, and took its room only then.',
  font: 'Finished loading just before: text drawn first in a fallback font took another size.',
  animation: 'Runs on or above what moved, and changes layout every frame.',
};

function ShiftDetail({ ctx, entry, onClose }: { ctx: PerfContext; entry: PerfShiftEntry; onClose: () => void }) {
  const clock = clockOf(ctx, entry);
  const causes = entry.causes ?? [];
  const places = useMemo(() => [...entry.sources.map((source) => source.target?.source), ...(entry.causes ?? []).map((cause) => cause.target?.source)], [entry]);
  const placed = usePlaces(ctx.sessionId, places);
  return (
    <>
      <DetailHead title={`Layout shift · ${formatScore(entry.value)}`} note={clock ? `${formatAt(entry.start)} · ${clock}` : formatAt(entry.start)} onClose={onClose} />
      <div className="detail-body">
        <div className={`diagnosis pf-why ${entry.hadRecentInput ? '' : 'warn'}`}>
          <div className="diagnosis-head">
            <strong>{entry.hadRecentInput ? 'Right after input: not counted' : `Counts toward CLS: ${formatScore(entry.value)}`}</strong>
          </div>
          <p>
            {entry.hadRecentInput
              ? 'It came within 500 ms of a click, tap or key press, so people expect it and CLS leaves it out.'
              : causes[0]
                ? `Likely the ${shiftCauseText(causes[0])}. ${CAUSE_FIX[causes[0].kind]}`
                : 'Content moved without input. Reserve room for what arrives late: width and height on images, a minimum height for what fills in.'}
          </p>
        </div>
        {causes.length > 0 && (
          <section className="section">
            <h3>
              Likely cause <span className="pf-h3note">found in the page as it moved</span>
            </h3>
            <div className="pf-moved">
              {causes.map((cause, index) => (
                <div key={index} className="pf-source pf-cause">
                  <div className="pf-source-main">
                    <span className="pf-sel" title={cause.url ?? cause.target?.selector}>
                      {shiftCauseText(cause)}
                    </span>
                    {cause.target && <HighlightButton ctx={ctx} selector={cause.target.selector} label="Highlight" />}
                  </div>
                  <span className="note">
                    {[CAUSE_WHY[cause.kind], cause.target?.component].filter(Boolean).join(' · ')}
                    {cause.target?.source && (
                      <>
                        {' · '}
                        <PlaceLink sessionId={ctx.sessionId} place={cause.target.source} position={placed(cause.target.source)} />
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
        <section className="section">
          <h3>What moved</h3>
          <div className="pf-moved">
            {entry.sources.map((source, index) => (
              <div key={index} className="pf-source">
                <div className="pf-source-main">
                  <span className="pf-sel" title={source.target?.selector}>
                    {targetText(source.target)}
                  </span>
                  {source.target && <HighlightButton ctx={ctx} selector={source.target.selector} label="Highlight" />}
                </div>
                <span className="note">
                  {[movement(source.from, source.to), source.target?.component, source.target?.text && `“${source.target.text}”`].filter(Boolean).join(' · ')}
                  {source.target?.source && (
                    <>
                      {' · '}
                      <PlaceLink sessionId={ctx.sessionId} place={source.target.source} position={placed(source.target.source)} />
                    </>
                  )}
                </span>
              </div>
            ))}
            {entry.sources.length === 0 && <p className="note">The browser did not say which elements moved.</p>}
          </div>
        </section>
        <section className="section">
          <h3>Shift</h3>
          <KeyValues
            rows={[
              ['Started', clock ? `${formatAt(entry.start)} after load · ${clock}` : `${formatAt(entry.start)} after load`],
              ['Score', formatScore(entry.value)],
              entry.count !== undefined && entry.count > 1 && ['Frames', `${entry.count} shifts over ${formatMs(entry.duration ?? 0)}, taken together`],
              ['After input', entry.hadRecentInput ? 'yes, not counted' : 'no'],
            ]}
          />
        </section>
      </div>
    </>
  );
}
