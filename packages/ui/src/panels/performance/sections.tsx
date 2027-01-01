import {
  describeScript,
  topComponents,
  whyLabel,
  type PerfCommit,
  type PerfFrameEntry,
  type PerfRenderWhy,
  type PerfScript,
  type ScriptView,
  type SourcePosition,
  rendererName,
} from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import { axisTicks, fileOf, formatAt, formatMs, isInlineHandler, labelShift, scriptLabel, type ChartColor } from '../../perf';
import { HBar, fill } from './charts';
import { useLocations } from '../../source/locate';
import { SourceLink } from '../../source/Source';
import type { PerfContext } from './shared';

/** Why a component rendered, in a few words beside its name. */
export function WhyLabel({ why }: { why: PerfRenderWhy | undefined }) {
  const label = whyLabel(why);
  return label ? <span className="pf-why-label">{label}</span> : null;
}

/** What rendered in some commits, the most time of its own first. */
export function ComponentsSection({ commits, title = `${rendererName(commits)} components`, limit = 6 }: { commits: readonly PerfCommit[]; title?: string; limit?: number }) {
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
            <span title={component.name}>
              {component.name}
              <WhyLabel why={component.why} />
            </span>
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

export interface ScriptInfo {
  script: PerfScript;
  /** Its place in the source: undefined while the server maps it, null when it could not or was not asked. */
  located: SourcePosition | null | undefined;
  view: ScriptView;
  label: string;
}

/** The scripts of some long frames, the longest first, each with whose code it is. */
export function useScripts(ctx: PerfContext, frames: readonly PerfFrameEntry[]): ScriptInfo[] {
  const scripts = useMemo(() => frames.flatMap((frame) => (frame.type === 'loaf' ? frame.scripts : [])).sort((a, b) => b.duration - a.duration), [frames]);
  // A dev server's URLs tell packages apart; the rest is mapped, which in a production bundle is also what tells them apart.
  const unknown = useMemo(() => scripts.filter((script) => describeScript(script).kind === 'app'), [scripts]);
  const located = useLocations(ctx.sessionId, unknown);
  const production = ctx.env?.build === 'production';
  return scripts.map((script) => {
    const position = describeScript(script).kind === 'app' ? located(script) : null;
    const view = describeScript(script, position);
    return { script, located: position, view, label: scriptLabel(script, view, production, Boolean(position?.name)) };
  });
}

/** Where the browser called into JavaScript during long frames: entry points, not every function that ran. */
export function ScriptsSection({ ctx, scripts, handler, title = 'Scripts in the long frame' }: { ctx: PerfContext; scripts: ScriptInfo[]; handler?: string; title?: string }) {
  if (scripts.length === 0) return null;
  const production = ctx.env?.build === 'production';
  const unmapped = production && scripts.some((info) => info.view.kind === 'app' && info.located === null);
  return (
    <section className="section">
      <h3>
        {title} <span className="pf-h3note">where the browser called into JavaScript</span>
      </h3>
      <div className="pf-scripts">
        {scripts.slice(0, 8).map((info, index) => (
          <ScriptRow key={`${info.script.start}-${index}`} ctx={ctx} info={info} handler={handler} bundle={production} />
        ))}
      </div>
      {scripts.length > 8 && <p className="note">{scripts.length - 8} shorter ones left out.</p>}
      {unmapped && (
        <p className="note">
          Names are as the production build shortened them. Serve source maps with the build (<code>vite build --sourcemap</code>) to see source files and
          lines here.
        </p>
      )}
    </section>
  );
}

function ScriptRow({ ctx, info, handler, bundle }: { ctx: PerfContext; info: ScriptInfo; handler?: string; bundle: boolean }) {
  const { script, located, view, label } = info;
  const own = view.kind === 'app';
  // An unmapped script of a production bundle may be the app's or a package's: the file holds both.
  const unknown = own && bundle && located === null;
  const where: ReactNode = !own ? (
    fileOf(located?.file ?? script.url) || script.invokerType
  ) : located ? (
    <SourceLink sessionId={ctx.sessionId} position={located} />
  ) : located === undefined && script.url ? (
    <span className="pf-faint">{fileOf(script.url)} · finding the source…</span>
  ) : (
    fileOf(script.url) || script.invokerType
  );
  const details: ReactNode[] = [where];
  if (label !== script.invoker) details.push(<span className="pf-mono">{script.invoker}</span>);
  if (view.kind === 'react-dispatch') {
    details.push(!handler ? 'runs the event handlers and the React render' : isInlineHandler(handler) ? `runs its ${handler} handler and the React render` : `runs ${handler} and the React render`);
  }
  if (view.package === 'scheduler') details.push('React rendering it had queued');
  if (script.forcedLayout) details.push(`forced layout ${formatMs(script.forcedLayout)}`);
  if (script.pause) details.push(`paused ${formatMs(script.pause)}`);
  return (
    <div className={`pf-script${own ? '' : ' lib'}`}>
      <div className="pf-script-main">
        <span className="pf-fn" title={script.fn}>
          {label}
        </span>
        <span className={`pf-tag${own && !unknown ? ' accent' : ''}`}>{!own ? (view.package ?? 'library') : unknown ? 'bundle' : 'your code'}</span>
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
              style={{ left: `min(${pct(box.from)}, calc(100% - 2px))`, width: `max(2px, calc(${pct(box.to)} - ${pct(box.from)}))` }}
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
