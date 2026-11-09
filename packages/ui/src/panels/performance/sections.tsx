import { topComponents, type PerfCommit, type PerfFrameEntry, type PerfScript } from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import { axisTicks, fileOf, formatAt, formatMs, isLibraryUrl, isReactDispatch, labelShift, scriptName, type ChartColor } from '../../perf';
import { HBar, fill } from './charts';
import { sourceText, useLocations } from './locate';
import type { PerfContext } from './shared';

/** What React rendered in some commits, the most time of its own first. */
export function ComponentsSection({ commits, title = 'React components', limit = 6 }: { commits: readonly PerfCommit[]; title?: string; limit?: number }) {
  const totals = topComponents(commits, limit);
  if (totals.length === 0) return null;
  const max = totals[0]!.self;
  const time = commits.reduce((sum, commit) => sum + commit.duration, 0);
  const note = commits.length === 1 ? `commit at ${formatAt(commits[0]!.start)} · ${formatMs(time)}` : `${commits.length} commits · ${formatMs(time)}`;
  return (
    <section className="section">
      <h3>
        {title} <span className="pf-h3note">{note}</span>
      </h3>
      <div className="pf-ctable">
        <div className="pf-crow pf-chead">
          <span>Component</span>
          <span>Self time</span>
          <span className="num">Total</span>
          <span className="num">Renders</span>
        </div>
        {totals.map((component, index) => (
          <div key={component.name} className={`pf-crow${index === 0 ? ' top' : ''}`}>
            <span title={component.name}>{component.name}</span>
            <span className="pf-hbar-cell">
              <HBar value={component.self} max={max} width={70} />
              {formatMs(component.self)}
            </span>
            <span className="num pf-muted">{formatMs(component.total)}</span>
            <span className="num pf-muted">{component.count.toLocaleString('en-US')}</span>
          </div>
        ))}
      </div>
      {commits.some((commit) => commit.truncated) && (
        <p className="note">React's tree was too large to walk in time, so components further down count toward those above them.</p>
      )}
    </section>
  );
}

/** Where the browser called into JavaScript during long frames: entry points, not every function that ran. */
export function ScriptsSection({ ctx, frames, handler, title = 'Scripts in the long frame' }: { ctx: PerfContext; frames: readonly PerfFrameEntry[]; handler?: string; title?: string }) {
  const scripts = useMemo(() => frames.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts : [])).sort((a, b) => b.duration - a.duration), [frames]);
  // Libraries are named by their file; mapping them into node_modules would say no more.
  const own = useMemo(() => scripts.filter((script) => !isReactDispatch(script) && !isLibraryUrl(script.url)), [scripts]);
  const located = useLocations(ctx.sessionId, own);
  if (scripts.length === 0) return null;
  return (
    <section className="section">
      <h3>
        {frames.length > 1 ? title.replace('the long frame', 'the long frames') : title}{' '}
        <span className="pf-h3note">where the browser called into JavaScript</span>
      </h3>
      <div className="pf-scripts">
        {scripts.slice(0, 8).map((script, index) => (
          <ScriptRow key={`${script.start}-${index}`} script={script} located={located(script)} handler={handler} />
        ))}
      </div>
      {scripts.length > 8 && <p className="note">{scripts.length - 8} shorter ones left out.</p>}
    </section>
  );
}

function ScriptRow({ script, located, handler }: { script: PerfScript; located: ReturnType<ReturnType<typeof useLocations>>; handler?: string }) {
  const dispatch = isReactDispatch(script);
  const library = dispatch || isLibraryUrl(script.url);
  const where: ReactNode = library ? (
    fileOf(script.url) || script.invokerType
  ) : located ? (
    <span className="pf-loc">{sourceText(located)}</span>
  ) : located === undefined && script.url ? (
    <span className="pf-faint">{fileOf(script.url)} · finding the source…</span>
  ) : (
    fileOf(script.url) || script.invokerType
  );
  const details: ReactNode[] = [where, <span key="invoker" className="pf-mono">{script.invoker}</span>];
  if (dispatch) details.push(handler ? `runs ${handler} and the React render` : 'runs the event handlers and the React render');
  if (script.forcedLayout) details.push(`forced layout ${formatMs(script.forcedLayout)}`);
  if (script.pause) details.push(`paused ${formatMs(script.pause)}`);
  return (
    <div className={`pf-script${library ? ' lib' : ''}`}>
      <div className="pf-script-main">
        <span className="pf-fn" title={script.fn}>
          {dispatch ? 'React event dispatch' : scriptName(script)}
        </span>
        <span className={`pf-tag${library ? '' : ' accent'}`}>{dispatch ? 'react-dom' : library ? 'library' : 'your code'}</span>
        <span className="pf-dur">{formatMs(script.duration)}</span>
      </div>
      <div className="pf-script-sub">
        {details.map((detail, index) => (
          <span key={index}>
            {index > 0 && ' · '}
            {detail}
          </span>
        ))}
      </div>
    </div>
  );
}

export interface Box {
  from: number;
  to: number;
  color: ChartColor;
  label?: string;
  /** Dark text, on a light fill. */
  light?: boolean;
  title?: string;
}

export interface Lane {
  label: string;
  boxes: Box[];
}

/** Lanes of boxes on one time axis that starts at `from`; `guides` are lines across all of them. */
export function Lanes({ lanes, from, to, guides = [], unit = 'ms' }: { lanes: Lane[]; from: number; to: number; guides?: number[]; unit?: string }) {
  const span = Math.max(to - from, 1);
  const pct = (value: number) => `${Math.max(0, Math.min(100, ((value - from) / span) * 100))}%`;
  const step = axisTicks(span)[1] ?? span;
  const ticks: number[] = [];
  for (let tick = Math.ceil(from / step) * step; tick <= to; tick += step) ticks.push(Math.round(tick));
  return (
    <div className="pf-lanes">
      {lanes.map((lane) => [
        <span key={`${lane.label}-label`} className="pf-lane-label">
          {lane.label}
        </span>,
        <div key={lane.label} className="pf-lane">
          {guides.map((guide) => (
            <i key={`g${guide}`} className="pf-guide" style={{ left: pct(guide) }} />
          ))}
          {lane.boxes.map((box, index) => (
            <i
              key={index}
              className={`${fill(box.color)}${box.light ? ' light' : ''}`}
              style={{ left: pct(box.from), width: `max(2px, calc(${pct(box.to)} - ${pct(box.from)}))` }}
              title={box.title ?? box.label}
            >
              {box.label}
            </i>
          ))}
        </div>,
      ])}
      <span />
      <div className="pf-lanes-axis">
        {ticks.map((tick, index) => (
          <i key={tick} style={{ left: pct(tick), transform: labelShift((tick - from) / span) }}>
            {index === ticks.length - 1 ? `${tick} ${unit}` : tick}
          </i>
        ))}
      </div>
    </div>
  );
}
