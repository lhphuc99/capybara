import { measuredUnder, topComponents, type PerfEnvPayload, type PerfMetricName } from '@capybara-devtools/protocol';
import { useEffect, useMemo, type CSSProperties, type ReactNode } from 'react';
import { perfAction, perfCommand } from '../../connection';
import { formatBytes } from '../../format';
import {
  commitSearchText,
  formatAt,
  formatMs,
  formatScore,
  frameSearchText,
  interactionParts,
  interactionSearchText,
  rateInteraction,
  resourceSearchText,
  shiftSearchText,
  targetLabel,
  timingSearchText,
} from '../../perf';
import { Duration, HBar, PhaseBar, Sparkline } from './charts';
import { frameDuring, frameKey } from './Frames';
import { InsightsPanel } from './Insights';
import { DeltaTag, interactionDelta, interactionKey, phaseMax } from './Interactions';
import { taskLabel, threadNames } from '../../threads';
import { componentKey, renderNote, rendererOf } from './Renders';
import { resourceKey, resourceName } from './Resources';
import { shiftKey, shiftTarget } from './Shifts';
import { timingKey } from './Timings';
import { AppCards } from './AppCards';
import { MetricExplain, Vitals } from './Vitals';
import { ConditionsTag, filtered, supports, type PerfContext, type View } from './shared';

const ROWS = 5;

export function Overview({ ctx, metric, onMetric }: { ctx: PerfContext; metric: PerfMetricName | null; onMetric: (name: PerfMetricName | null) => void }) {
  const { lists, matcher } = ctx;
  const explained = metric ? ctx.navigation?.metrics[metric] : undefined;
  const sampling = samplingText(ctx.env?.profiler?.state);

  const interactions = useMemo(
    () => [...filtered(lists.interactions, matcher, interactionSearchText)].sort((a, b) => b.duration - a.duration).slice(0, ROWS),
    [lists.interactions, matcher],
  );
  const frames = useMemo(() => [...filtered(lists.frames, matcher, frameSearchText)].sort((a, b) => b.duration - a.duration).slice(0, ROWS), [lists.frames, matcher]);
  const components = useMemo(() => topComponents(filtered(lists.commits, matcher, commitSearchText), ROWS), [lists.commits, matcher]);
  const hidden = useMemo(() => lists.resources.filter((entry) => entry.dev).length, [lists.resources]);
  const resources = useMemo(
    () =>
      filtered(lists.resources, matcher, resourceSearchText)
        .filter((entry) => !entry.dev)
        .sort((a, b) => b.duration - a.duration)
        .slice(0, ROWS),
    [lists.resources, matcher],
  );
  const counted = useMemo(() => filtered(lists.shifts, matcher, shiftSearchText).filter((entry) => !entry.hadRecentInput), [lists.shifts, matcher]);
  const shifts = useMemo(
    () =>
      [...counted]
        .sort((a, b) => b.value - a.value)
        .slice(0, ROWS)
        .sort((a, b) => a.start - b.start),
    [counted],
  );
  const uncounted = lists.shifts.length - lists.shifts.filter((entry) => !entry.hadRecentInput).length;
  const timings = useMemo(
    () =>
      [...filtered(lists.timings, matcher, timingSearchText)]
        .sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1) || b.start - a.start)
        .slice(0, ROWS)
        .sort((a, b) => a.start - b.start),
    [lists.timings, matcher],
  );

  const ixMax = phaseMax(interactions);
  const lcpUrl = ctx.navigation?.metrics.LCP?.attribution?.url;
  const cls = ctx.navigation?.metrics.CLS;
  const open = (view: View, key?: string) => () => ctx.open(view, key);

  return (
    <div className="pf-over">
      {ctx.app ? <AppCards ctx={ctx} /> : <Vitals ctx={ctx} selected={explained ? metric : null} onSelect={onMetric} />}
      {explained && <MetricExplain ctx={ctx} metric={explained} onClose={() => onMetric(null)} />}
      <InsightsPanel ctx={ctx} />
      <div className="pf-grid3">
        {ctx.app !== 'flutter' && <Panel
          title={ctx.app ? 'Slowest presses' : 'Slowest interactions'}
          rows={interactions.length}
          note={count(lists.interactions.length, 'in all')}
          onAll={open('interactions')}
          empty={ctx.app ? (supports(ctx, 'event') ? 'Press something in the app.' : 'This React Native does not time presses.') : supports(ctx, 'event') ? 'Click, tap or type in the page.' : 'This browser does not report interactions.'}
        >
          {interactions.map((entry) => (
            <button key={interactionKey(entry)} type="button" className="pf-prow pf-p-ix" onClick={open('interactions', interactionKey(entry))}>
              <span className="pf-target" title={entry.target?.selector}>
                <span>{targetLabel(entry.target)}</span>
                {entry.id === ctx.inpId && <span className="pf-tag accent">INP</span>}
                <DeltaTag delta={interactionDelta(ctx, entry)} />
                <ConditionsTag label={measuredUnder(ctx.slice, entry.start)} compact />
              </span>
              <PhaseBar parts={interactionParts(entry)} max={ixMax} ticks={[200]} />
              <Duration value={entry.duration} rating={rateInteraction(entry.duration)} />
            </button>
          ))}
        </Panel>}
        <Panel
          title={ctx.app === 'flutter' ? 'Worst frames' : ctx.app ? 'Longest tasks' : 'Longest frames'}
          rows={frames.length}
          note={count(lists.frames.length, ctx.app === 'flutter' ? 'late' : 'over 50 ms')}
          onAll={open('frames')}
          empty={noFrames(ctx)}
        >
          {frames.map((frame) => (
            <button key={frameKey(frame)} type="button" className="pf-prow pf-p-fr" onClick={open('frames', frameKey(frame))}>
              <span className="pf-faint">{formatAt(frame.start)}</span>
              <span className="pf-sans">{frameDuring(ctx, frame) ?? '—'}</span>
              <Duration value={frame.duration} />
            </button>
          ))}
        </Panel>
        {ctx.app !== 'flutter' && <Panel
          title="Most render time"
          rows={components.length}
          note={lists.commits.length > 0 ? count(lists.commits.length, lists.commits.length === 1 ? 'commit' : 'commits') : undefined}
          onAll={open('renders')}
          empty={renderNote(ctx) ?? `No ${rendererOf(ctx)} renders over 1 ms yet.`}
        >
          {components.map((component) => (
            <button key={component.name} type="button" className="pf-prow pf-p-rn" onClick={() => ctx.open('renders', componentKey(component))}>
              <span>{component.name}</span>
              <span className="num pf-muted">×{component.count.toLocaleString('en-US')}</span>
              <span className="pf-hbar-cell">
                <HBar value={component.self} max={components[0]!.self} width={84} />
              </span>
              <span className="num">{formatMs(component.self)}</span>
            </button>
          ))}
        </Panel>}
        <Panel
          title={ctx.app ? 'Slowest requests' : 'Slowest resources'}
          rows={resources.length}
          note={hidden > 0 ? `${hidden} dev-server ${hidden === 1 ? 'module' : 'modules'} hidden` : count(lists.resources.length, 'in all')}
          onAll={open('resources')}
          empty={ctx.app ? 'No requests yet.' : hidden > 0 ? 'Only dev-server modules so far.' : 'Nothing loaded yet.'}
        >
          {resources.map((entry) => (
            <button key={resourceKey(entry)} type="button" className="pf-prow pf-p-rs" title={entry.url} onClick={open('resources', resourceKey(entry))}>
              <span className="pf-target">
                <span>{resourceName(entry, ctx.pageHost)}</span>
                {lcpUrl === entry.url && <span className="pf-tag accent">LCP</span>}
              </span>
              <span className="pf-hbar-cell">
                <HBar value={entry.duration} max={resources[0]!.duration} width={92} color={3} />
              </span>
              <Duration value={entry.duration} />
            </button>
          ))}
        </Panel>
        {!ctx.app && <Panel
          title="Layout shifts"
          rows={shifts.length + uncounted}
          note={cls ? `CLS ${formatScore(cls.value)}` : count(lists.shifts.length, 'in all')}
          onAll={open('shifts')}
          empty={supports(ctx, 'layout-shift') ? 'Nothing has moved.' : 'This browser does not report layout shifts; Chrome and Edge do.'}
        >
          {shifts.map((entry) => (
            <button key={shiftKey(entry)} type="button" className="pf-prow pf-p-sh" onClick={open('shifts', shiftKey(entry))}>
              <span className="pf-faint">{formatAt(entry.start)}</span>
              <span>{shiftTarget(entry)}</span>
              <span className="pf-hbar-cell">
                <HBar value={entry.value} max={shifts.reduce((max, shift) => Math.max(max, shift.value), 0)} width={64} color={2} />
              </span>
              <span className="num">{formatScore(entry.value)}</span>
            </button>
          ))}
          {uncounted > 0 && (
            <div className="pf-prow pf-prow-note">
              {uncounted === 1 ? '1 shift right after input, not counted' : `${uncounted} shifts right after input, not counted`}
            </div>
          )}
        </Panel>}
        {ctx.app !== 'flutter' && <Panel title="Timings" rows={timings.length} note="marks and measures" onAll={open('timings')} empty="No performance.mark() or measure() calls.">
          {timings.map((entry) => (
            <button key={timingKey(entry)} type="button" className="pf-prow pf-p-tm" onClick={open('timings', timingKey(entry))}>
              <span>{entry.name}</span>
              <span className="pf-muted pf-sans">{entry.kind}</span>
              <span className="num pf-faint">{formatAt(entry.start)}</span>
              <span className="num">{entry.duration === undefined ? '—' : formatMs(entry.duration)}</span>
            </button>
          ))}
        </Panel>}
      </div>
      <WorkersSection ctx={ctx} />
      <Monitor ctx={ctx} />
      {/* Whose numbers these are: they are worth what their source is. */}
      <p className="pf-measured note">
        {ctx.app === 'react-native' ? (
          'Presses and long tasks are React Native’s own timings: a press ends when the views it changed are mounted, a few milliseconds before they are on the screen. Render times are React’s, and requests are the Network tab’s. The frame rate is the JavaScript thread’s; React Native does not tell JavaScript how the UI thread does.'
        ) : ctx.app === 'flutter' ? (
          'Frames are Flutter’s own timings. A frame is late when building it or drawing it alone took longer than the display gives a frame. Requests are the Network tab’s.'
        ) : (
          <>
            Web Vitals are measured in the page by Google’s web-vitals library, the way Chrome measures them, and rated against Google’s thresholds.
            Interactions, frames, layout shifts and resources are the browser’s own timings; render times are {rendererOf(ctx)}’s.
            {sampling && ` ${sampling}`}
          </>
        )}
      </p>
    </div>
  );
}

/** Where the functions of slow moments come from, or why there are none. */
function samplingText(state: NonNullable<PerfEnvPayload['profiler']>['state'] | undefined): string {
  switch (state) {
    case 'on':
    case 'paused':
      return 'The functions of slow moments are the browser’s samples of the page’s call stacks, every 10 ms while the page is in view.';
    case 'blocked':
      return 'To see which functions ran in slow moments, have the dev server send the header Document-Policy: js-profiling with the page.';
    case 'unsupported':
      return 'This browser does not sample the page’s call stacks, so slow moments list no functions.';
    default:
      return '';
  }
}

function noFrames(ctx: PerfContext): string {
  if (ctx.app === 'flutter') return 'No frame was late.';
  if (ctx.app) return supports(ctx, 'longtask') ? 'Nothing has run for over 50 ms.' : 'This React Native does not report long tasks.';
  return supports(ctx, 'long-animation-frame') ? 'No frame has taken over 50 ms.' : 'This browser does not report long frames; Chrome and Edge do, from version 123.';
}

function count(total: number, what: string): string | undefined {
  return total > 0 ? `${total.toLocaleString('en-US')} ${what}` : undefined;
}

/** The page's workers that run the SDK, and what each did for long. */
function WorkersSection({ ctx }: { ctx: PerfContext }) {
  const { threads } = ctx.session;
  const list = useMemo(
    () =>
      threadNames(threads).map((name) => {
        const own = Object.values(threads).filter((thread) => thread.name === name);
        const tasks = ctx.slice.tasks.filter((task) => own.some((thread) => thread.id === task.thread)).sort((a, b) => b.duration - a.duration);
        return { name, running: own.filter((thread) => thread.ended === undefined).length, made: own.length, tasks };
      }),
    [threads, ctx.slice.tasks],
  );
  if (list.length === 0) return null;
  return (
    <section className="pf-workers" aria-label="Workers">
      <h3>
        Workers <span className="pf-h3note">what ran for 50 ms or more in one go; the page could go on meanwhile</span>
      </h3>
      {list.map(({ name, running, made, tasks }) => (
        <p key={name}>
          <b>{name}</b>
          <span className="note">{running === 0 ? 'ended' : made > running ? `${running} running, ${made - running} ended` : running > 1 ? `${running} running` : 'running'}</span>
          <span>
            {tasks.length === 0 ? 'nothing that long' : `${tasks.length === 1 ? '1 long task' : `${tasks.length} long tasks`}, the longest ${formatMs(tasks[0]!.duration)} in ${taskLabel(tasks[0]!)}`}
          </span>
        </p>
      ))}
    </section>
  );
}

function Panel({ title, note, rows, onAll, empty, children }: { title: string; note?: string; rows: number; onAll: () => void; empty: string; children: ReactNode }) {
  return (
    <section className="pf-panel">
      <div className="pf-panel-head">
        <h4>{title}</h4>
        {note && <span className="note">{note}</span>}
        <button type="button" className="link-button" onClick={onAll}>
          View all →
        </button>
      </div>
      {rows > 0 ? children : <div className="pf-panel-empty">{empty}</div>}
    </section>
  );
}

/** How long a lease asks the page to sample for, and how often it is renewed while the monitor shows. */
const LEASE_MS = 15_000;
const RENEW_MS = 10_000;

/** Numbers the page, or Chrome of the page, samples once a second, only while someone is looking at them. */
function Monitor({ ctx }: { ctx: PerfContext }) {
  const { sessionId, connected } = ctx;
  const sampling = ctx.env !== undefined && ctx.env.source !== 'chrome';
  // Chrome's own reading of a page Capybara reads through it: with the CPU, and for a page without the SDK.
  const chrome = ctx.slice.env.chrome?.controls?.includes('monitor') === true;
  // A Flutter app's memory is its VM's to tell, with its package or without.
  const vm = ctx.slice.env.flutter?.controls?.includes('monitor') === true;

  useEffect(() => {
    if (!connected || (!sampling && !chrome && !vm)) return;
    const ask = () => {
      if (sampling && ctx.env?.source !== 'flutter') void perfCommand(sessionId, 'monitor', { ttl: LEASE_MS }).catch(() => undefined);
      if (chrome || vm) void perfAction(sessionId, { kind: 'monitor', ttl: LEASE_MS }).catch(() => undefined);
    };
    ask();
    const timer = window.setInterval(ask, RENEW_MS);
    return () => window.clearInterval(timer);
  }, [sessionId, connected, sampling, chrome, vm, ctx.env?.source]);

  const page = useMemo(() => ctx.slice.samples.filter((sample) => sample.source !== 'chrome').slice(-60), [ctx.slice.samples]);
  const browser = useMemo(() => ctx.slice.samples.filter((sample) => sample.source === 'chrome').slice(-60), [ctx.slice.samples]);
  if (!sampling && !chrome) return null;
  const series = (samples: typeof page, name: string) => samples.map((sample) => sample.values[name]).filter((value): value is number => typeof value === 'number');
  const samples = chrome ? browser : page;
  const heap = series(samples, 'jsHeap');
  const nodes = series(samples, 'domNodes');
  const fps = series(page, 'fps');
  const cpu = series(browser, 'cpu');
  const layouts = series(browser, 'layouts');
  const tiles: Array<{ name: string; values: number[]; value: string; min?: number; max?: number; none: string }> = [
    ...(chrome ? [{ name: 'CPU', values: cpu, value: cpu.length ? `${Math.round(cpu.at(-1)!)}%` : '—', min: 0, max: 100, none: '' }] : []),
    { name: 'JS heap', values: heap, value: heap.length ? formatBytes(heap.at(-1)) : '—', none: 'Chromium only' },
    { name: 'DOM nodes', values: nodes, value: nodes.length ? nodes.at(-1)!.toLocaleString('en-US') : '—', min: 0, none: '' },
    ...(sampling ? [{ name: 'Frame rate', values: fps, value: fps.length ? `${Math.round(fps.at(-1)!)} fps` : '—', min: 0, max: 64, none: 'while the page is visible' }] : []),
    ...(chrome && !sampling ? [{ name: 'Layouts', values: layouts, value: layouts.length ? `${layouts.at(-1)} /s` : '—', min: 0, none: '' }] : []),
  ];
  if (ctx.app) {
    const memory = (name: string, key: string, none = 'not reported') => {
      const values = series(page, key);
      return { name, values, value: values.length ? formatBytes(values.at(-1)) : '—', none };
    };
    tiles.splice(
      0,
      tiles.length,
      memory(ctx.app === 'flutter' ? 'Dart heap' : 'JavaScript heap', 'jsHeap'),
      // Images and other memory held outside the heap, which Dart objects keep alive.
      ...(ctx.app === 'flutter' ? [memory('External', 'external')] : []),
      { name: ctx.app === 'flutter' ? 'Frames drawn' : 'JavaScript frame rate', values: fps, value: fps.length ? `${Math.round(fps.at(-1)!)} fps` : '—', min: 0, none: ctx.app === 'flutter' ? 'while the app draws' : 'takes the SDK in the app' },
    );
  }
  const any = chrome ? browser.length > 0 : page.length > 0;

  return (
    <div className="pf-monitor" style={{ '--tiles': tiles.length } as CSSProperties}>
      <span className="pf-monitor-title">
        Monitor <span className="note">{connected ? 'while this tab is open · 1 sample/s' : ctx.app ? 'the app is not connected' : 'the page is not connected'}</span>
      </span>
      {tiles.map((tile) => (
        <div key={tile.name} className="pf-mon-tile">
          <div className="pf-mon-head">
            <span>{tile.name}</span>
            <b>{tile.value}</b>
          </div>
          {tile.values.length === 0 && any ? (
            <div className="pf-spark-none">{tile.none || 'not reported'}</div>
          ) : (
            <Sparkline values={tile.values} min={tile.min} max={tile.max ?? (tile.min === 0 ? Math.max(...tile.values, 1) * 1.1 : undefined)} />
          )}
        </div>
      ))}
    </div>
  );
}
