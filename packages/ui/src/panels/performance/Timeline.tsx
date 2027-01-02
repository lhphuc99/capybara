import {
  pageEventsOf,
  requestOfResource,
  statusTone,
  timelineOf,
  timelineWindow,
  type NetworkEntry,
  type PageEvent,
  type PanelTab,
  type PerfCommitEntry,
  type PerfFrameEntry,
  type PerfInteractionEntry,
  type PerfNavigationView,
  type PerfResourceEntry,
  type PerfShiftEntry,
  type PerfTimingEntry,
  type RowRef,
  type Timeline,
  type TimelineEntry,
  type TimelineItem,
  type TimelineLane,
  type TimelineLaneKind,
  type TimelineMark,
  type TimelineResourceGroup,
  type TimelineWindowAction,
} from '@capybara-devtools/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { axisTicks, fileOf, formatMs, formatScore, labelShift, targetLabel, type ChartColor } from '../../perf';
import { ofSession, useKept } from '../../keep';
import { reveal } from '../../reveal';
import { fill } from './charts';
import { frameKey } from './Frames';
import { interactionKey } from './Interactions';
import { frameworkName, type PerfTaskEntry } from '@capybara-devtools/protocol';
import { taskLabel, threadName } from '../../threads';
import { commitKey } from './Renders';
import { resourceKey, resourceName } from './Resources';
import { Shots } from './Recordings';
import { shiftKey } from './Shifts';
import { supports, type PerfContext, type View } from './shared';
import { timingKey } from './Timings';

const KIND_LABELS: Record<Exclude<TimelineLaneKind, 'resources'>, string> = {
  document: 'Document',
  frames: 'Long frames',
  shifts: 'Layout shifts',
  interactions: 'Interactions',
  commits: 'Renders',
  timings: 'Marks',
  tasks: 'Workers',
  changes: 'Actions',
  errors: 'Errors',
};
/** What an app calls its lanes; `''` for one it can have nothing in. */
const APP_LANES: Record<NonNullable<PerfContext['app']>, Partial<Record<TimelineLaneKind, string>>> = {
  'react-native': { frames: 'Long tasks', interactions: 'Presses', shifts: '' },
  flutter: { frames: 'Late frames', interactions: '', shifts: '', commits: '', timings: '' },
};
const GROUP_LABELS: Record<TimelineResourceGroup, string> = {
  script: 'Scripts',
  style: 'Stylesheets',
  font: 'Fonts',
  image: 'Images',
  fetch: 'Fetch/XHR',
  other: 'Other',
};
/** The jobs of the chart colours: 1 JS work, 2 rendering, 3 download, 5 first byte; light and neutral for the rest. */
const COLORS: Record<Exclude<TimelineLaneKind, EventLane>, ChartColor> = { document: 5, resources: 3, frames: 1, shifts: 2, interactions: 1, commits: 'l', timings: 'n', tasks: 4 };
/** Lanes of what other tabs recorded: each a moment with no length, so its name goes beside its mark. */
type EventLane = 'changes' | 'errors';
const isEventLane = (kind: TimelineLaneKind): kind is EventLane => kind === 'changes' || kind === 'errors';
/** Room a name needs to its next neighbour, in percent of the lane. */
const NAME_MIN = 9;
const LIGHT = new Set<ChartColor>(['l', 'n']);
const MARK_LABELS: Record<TimelineMark['name'], string> = { TTFB: 'TTFB', FCP: 'FCP', LCP: 'LCP', DOMContentLoaded: 'DCL', Load: 'Load', Route: 'Route', JavaScript: 'JS', 'First render': 'First render' };
const VIEWS: Partial<Record<TimelineLaneKind, [View, string]>> = {
  resources: ['resources', 'Resources'],
  frames: ['frames', 'Frames'],
  shifts: ['shifts', 'Layout shifts'],
  interactions: ['interactions', 'Interactions'],
  commits: ['renders', 'Renders'],
  timings: ['timings', 'Timings'],
};
const ROW = 16;
/** A box narrower than this share of the lane, in percent, says nothing inside: a few letters would only be noise. */
const LABEL_MIN = 4;
/** Labels of milestones closer than this, in percent, would overlap: the less telling one is left out. */
const MARK_GAP = 3.5;
const MARK_ORDER: TimelineMark['name'][] = ['LCP', 'FCP', 'First render', 'TTFB', 'JavaScript', 'Route', 'Load', 'DOMContentLoaded'];
/** Keys that move the window while a box or button of the timeline has focus. */
const KEYS: Record<string, TimelineWindowAction> = { '+': { zoom: 2 }, '=': { zoom: 2 }, '-': { zoom: 0.5 }, ArrowLeft: { pan: -0.25 }, ArrowRight: { pan: 0.25 }, '0': 'loaded' };
/** Long frames and interactions at least this long stand out, as the rest of the tab rates them. */
const SLOW = 200;

const TAB_LABELS: Record<PanelTab, string> = { logs: 'Logs', network: 'Network', storage: 'Storage', state: 'State', performance: 'Performance' };

interface Picked {
  kind: TimelineLaneKind;
  entry: TimelineEntry;
}

function laneLabel(lane: TimelineLane, app?: PerfContext['app']): string {
  if (app && lane.kind !== 'resources' && APP_LANES[app][lane.kind]) return APP_LANES[app][lane.kind]!;
  return lane.kind === 'resources' ? (lane.group ? GROUP_LABELS[lane.group] : 'Resources') : KIND_LABELS[lane.kind];
}

/** What the search box is matched against. */
function entryText(kind: TimelineLaneKind, entry: TimelineEntry): string {
  switch (kind) {
    case 'resources': {
      const resource = entry as PerfResourceEntry;
      return `${resource.url} ${resource.type}`;
    }
    case 'frames': {
      const frame = entry as PerfFrameEntry;
      return frame.type === 'loaf' ? frame.scripts.map((script) => `${script.invoker} ${script.url ?? ''} ${script.fn ?? ''}`).join(' ') : '';
    }
    case 'shifts':
      return (entry as PerfShiftEntry).sources.map((source) => `${source.target?.selector ?? ''} ${source.target?.component ?? ''}`).join(' ');
    case 'interactions': {
      const { type, target } = entry as PerfInteractionEntry;
      return `${type} ${target?.selector ?? ''} ${target?.text ?? ''} ${target?.component ?? ''} ${target?.handler ?? ''}`;
    }
    case 'commits':
      return (entry as PerfCommitEntry).components.map((component) => component.name).join(' ');
    case 'timings':
      return (entry as PerfTimingEntry).name;
    case 'tasks':
      return taskLabel(entry as PerfTaskEntry);
    case 'changes':
    case 'errors':
      return `${(entry as PageEvent).title} ${(entry as PageEvent).note ?? ''}`;
    default:
      return '';
  }
}

/** What a box says inside it, when it is wide enough to read. */
function boxLabel(kind: TimelineLaneKind, item: TimelineItem, pageHost: string | undefined, requestOf: (resource: PerfResourceEntry) => NetworkEntry | undefined): string {
  const { entry } = item;
  if (!entry) return item.count > 1 ? `×${item.count}` : '';
  switch (kind) {
    case 'resources': {
      const resource = entry as PerfResourceEntry;
      const name = fileOf(resource.url) || resourceName(resource, pageHost);
      return item.failed ? `${name} ${requestOf(resource)?.status ?? 'failed'}` : name;
    }
    case 'frames':
      return formatMs((entry as PerfFrameEntry).duration);
    case 'shifts':
      return formatScore((entry as PerfShiftEntry).value);
    case 'interactions': {
      const { type, target } = entry as PerfInteractionEntry;
      return `${type} ${targetLabel(target)}`;
    }
    case 'commits':
      return (entry as PerfCommitEntry).components[0]?.name ?? '';
    case 'timings':
      return (entry as PerfTimingEntry).name;
    case 'tasks':
      return taskLabel(entry as PerfTaskEntry);
    case 'changes':
    case 'errors':
      return (entry as PageEvent).title;
    default:
      return '';
  }
}

function boxTitle(lane: TimelineLane, item: TimelineItem, label: string, app?: PerfContext['app']): string {
  const when = item.to - item.from >= 1 ? `${formatMs(item.from)} – ${formatMs(item.to)}` : formatMs(item.from);
  if (!item.entry) return `${item.count} ${laneLabel(lane, app).toLowerCase()} · ${when} · select to zoom in`;
  const what = label || laneLabel(lane, app);
  return `${what} · ${when}${item.muted ? ' · right after input, not counted in CLS' : ''}`;
}

/** The key the tab of a lane selects its row by. */
function keyOf(kind: TimelineLaneKind, entry: TimelineEntry): string | undefined {
  switch (kind) {
    case 'resources':
      return resourceKey(entry as PerfResourceEntry);
    case 'frames':
      return frameKey(entry as PerfFrameEntry);
    case 'shifts':
      return shiftKey(entry as PerfShiftEntry);
    case 'interactions':
      return interactionKey(entry as PerfInteractionEntry);
    case 'timings':
      return timingKey(entry as PerfTimingEntry);
    case 'commits':
      return commitKey(entry as PerfCommitEntry);
    default:
      return undefined;
  }
}

function tickText(value: number, span: number): string {
  if (value === 0) return '0';
  return span >= 2_000 ? `${Number((value / 1_000).toFixed(2))} s` : `${Math.round(value)} ms`;
}

/**
 * The page load and what ran after it on one time axis, the window chosen by zooming, panning or dragging across the
 * lanes. A box that stands for several entries zooms in on them; one that stands for one shows it below.
 */
export function TimelineView({ ctx, navigation, devModules }: { ctx: PerfContext; navigation: PerfNavigationView | undefined; devModules: boolean }) {
  // For a route picked before another: the window and the box chosen were for what was shown then.
  const kept = ofSession(ctx.sessionId, `performance:timeline:${navigation?.id ?? 'all'}`);
  const [win, setWin] = useKept<{ from: number; to: number } | null>(`${kept}:window`, null);
  const [picked, setPicked] = useKept<Picked | null>(`${kept}:picked`, null);
  const [drag, setDrag] = useState<{ start: number; end: number } | null>(null);
  const laneRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const { matcher, slice, pageHost, session } = ctx;
  const { logs, network, state } = session;
  // biome-ignore lint/correctness/useExhaustiveDependencies: what it reads of the session; each event also makes a new session
  const events = useMemo(() => pageEventsOf(session, { pageUrl: ctx.pageUrl }), [logs, network, state, slice, ctx.pageUrl]);
  const requestOf = useCallback((resource: PerfResourceEntry) => requestOfResource({ network, perf: slice }, resource), [network, slice]);
  const timeline: Timeline = useMemo(
    () =>
      timelineOf(slice, navigation, {
        ...(win && { from: win.from, to: win.to }),
        hideDev: !devModules,
        events,
        failed(resource) {
          const request = requestOf(resource);
          return request !== undefined && statusTone(request) === 'error';
        },
        ...(matcher && { matches: (kind: TimelineLaneKind, entry: TimelineEntry) => matcher.test(entryText(kind, entry)) }),
      }),
    [slice, navigation, win, devModules, matcher, events, requestOf],
  );

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onKey = (event: KeyboardEvent) => {
      const action = KEYS[event.key];
      if (!action) return;
      event.preventDefault();
      setWin(timelineWindow(timeline, action));
    };
    root.addEventListener('keydown', onKey);
    return () => root.removeEventListener('keydown', onKey);
  }, [timeline, setWin]);

  // An app read from outside says nothing of its start, and has a timeline all the same.
  if (slice.navigations.length === 0 && !ctx.app) {
    return (
      <div className="pf-tl">
        <p className="note">No page load measured yet: the timeline starts when a page with Capybara loads.</p>
      </div>
    );
  }

  const { from, to } = timeline;
  const lanes = timeline.lanes.filter((lane) => !ctx.app || APP_LANES[ctx.app][lane.kind] !== '');
  const span = Math.max(to - from, 1);
  const pct = (value: number) => ((value - from) / span) * 100;
  const go = (action: TimelineWindowAction) => setWin(timelineWindow(timeline, action));
  const step = axisTicks(span)[1] ?? span;
  const ticks: number[] = [];
  for (let tick = Math.ceil(from / step) * step; tick <= to; tick += step) ticks.push(tick);
  const marks = timeline.marks.filter((mark) => mark.at >= from && mark.at <= to);
  const labelled = new Set<TimelineMark>();
  for (const mark of [...marks].sort((a, b) => MARK_ORDER.indexOf(a.name) - MARK_ORDER.indexOf(b.name))) {
    if ([...labelled].every((kept) => Math.abs(pct(kept.at) - pct(mark.at)) >= MARK_GAP)) labelled.add(mark);
  }
  const near = (a: number, b: number) => Math.abs(a - b) < 1;
  const loaded = near(from, timeline.start) && near(to, timeline.loaded);
  const all = near(from, timeline.start) && near(to, timeline.end);

  // Where the pointer is across the lanes, from 0 to 1; 0 when the lanes have no width, as in tests.
  const share = (clientX: number) => {
    const box = laneRef.current?.getBoundingClientRect();
    return box && box.width > 0 ? Math.min(Math.max((clientX - box.left) / box.width, 0), 1) : 0;
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    const at = share(event.clientX);
    setDrag({ start: at, end: at });
  };
  const onPointerUp = () => {
    // A press without a drag only moves focus.
    if (drag && Math.abs(drag.end - drag.start) > 0.005) go({ select: [drag.start, drag.end] });
    setDrag(null);
  };
  const unsupported = (lane: TimelineLane): string | undefined => {
    if (lane.items.length > 0) return undefined;
    if (ctx.app) return undefined;
    if (lane.kind === 'frames' && !supports(ctx, 'long-animation-frame')) return 'This browser does not report long frames';
    if (lane.kind === 'shifts' && !supports(ctx, 'layout-shift')) return 'This browser does not report layout shifts';
    return undefined;
  };
  // Of the traces of the time shown, the last one that took any.
  const pictured = ctx.slice.recordings.filter((one) => !one.gone && one.trace?.shots?.some((at) => at >= from && at <= to)).slice(-1);
  const choose = (lane: TimelineLane, item: TimelineItem) => {
    if (item.entry) return setPicked({ kind: lane.kind, entry: item.entry });
    if (item.count < 2) return;
    const next = timelineWindow(timeline, { select: [(item.from - from) / span, (item.to - from) / span] });
    // Entries that overlap in time stay one box however far it zooms: their own tab lists them one by one.
    const target = VIEWS[lane.kind];
    if (near(next.from, from) && near(next.to, to) && target) ctx.open(target[0]);
    else setWin(next);
  };

  return (
    <div className="pf-tl" ref={rootRef}>
      <div className="pf-tl-bar">
        <span className="pf-tl-seg">
          <button type="button" aria-pressed={loaded} onClick={() => go('loaded')} title={ctx.app ? 'From the start to just after the first render (0)' : 'From the start to just after the page finished loading (0)'}>
            {ctx.app ? 'Start' : 'Load'}
          </button>
          <button type="button" aria-pressed={all} onClick={() => go('all')}>
            All · {tickText(timeline.end - timeline.start, timeline.end - timeline.start)}
          </button>
        </span>
        <button type="button" className="btn small" aria-label="Zoom out" title="Zoom out (−)" onClick={() => go({ zoom: 0.5 })}>
          −
        </button>
        <button type="button" className="btn small" aria-label="Zoom in" title="Zoom in (+)" onClick={() => go({ zoom: 2 })}>
          +
        </button>
        <span className="note pf-tl-range">
          {tickText(from, span)} – {tickText(to, span)} · drag across the lanes to zoom · ← → to move
        </span>
      </div>
      <div className="pf-lanes pf-tl-lanes" onPointerDown={onPointerDown} onPointerMove={(event) => drag && setDrag({ ...drag, end: share(event.clientX) })} onPointerUp={onPointerUp} onPointerLeave={() => setDrag(null)}>
        {pictured.map((one) => [
          <span key={`${one.id}-label`} className="pf-lane-label">
            Pictures
          </span>,
          <Shots key={one.id} id={one.id} shots={one.trace!.shots!} start={0} shown={{ from, to }} />,
        ])}
        <span className="pf-lane-label">Milestones</span>
        <div className="pf-lane pf-tl-marks" ref={laneRef}>
          {marks.filter((mark) => labelled.has(mark)).map((mark) => (
            <span
              key={`${mark.name}${mark.at}`}
              className={`pf-tl-flag${mark.name === 'Route' ? ' route' : ''}`}
              style={{ left: `${pct(mark.at)}%`, transform: labelShift(pct(mark.at) / 100) ?? 'translateX(-50%)' }}
              title={`${mark.name === 'Route' ? `Route ${mark.label ?? ''}` : mark.name} at ${formatMs(mark.at)}`}
            >
              {mark.name === 'Route' ? (mark.label ?? 'Route') : MARK_LABELS[mark.name]}
            </span>
          ))}
        </div>
        {lanes.map((lane) => {
          const id = `${lane.kind}${lane.group ?? ''}`;
          const note = unsupported(lane);
          return [
            <span key={`${id}-label`} className="pf-lane-label">
              {laneLabel(lane, ctx.app)}
              {lane.total > 1 ? <span className="pf-tl-count">{lane.total.toLocaleString('en-US')}</span> : null}
            </span>,
            <div key={id} className="pf-lane pf-tl-lane" style={{ height: Math.max(lane.rows, 1) * ROW + 6 }}>
              {marks.map((mark) => (
                <i key={`g${mark.name}${mark.at}`} className="pf-guide" style={{ left: `${pct(mark.at)}%` }} />
              ))}
              {note ? <span className="pf-tl-none">{note}</span> : null}
              {isEventLane(lane.kind) &&
                lane.items.map((item) => {
                  const left = pct(item.from);
                  const next = Math.min(...lane.items.filter((other) => other.row === item.row && other.from > item.from).map((other) => pct(other.from)), 100);
                  // Several drawn as one are a bar as long as they took; one is a mark, named where there is room.
                  const room = item.count > 1 ? 0 : next - left;
                  const label = boxLabel(lane.kind, item, pageHost, requestOf);
                  const title = boxTitle(lane, item, label, ctx.app);
                  const classes = [`of-${lane.kind}`, item.dim && 'dim', item.count > 1 && 'merged', picked?.entry === item.entry && item.entry && 'chosen'].filter(Boolean).join(' ');
                  const place = item.count > 1 ? { left: `min(${left}%, calc(100% - 5px))`, width: `max(5px, ${pct(item.to) - left}%)` } : { left: `min(${left}%, calc(100% - 9px))`, maxWidth: `max(9px, ${room}%)` };
                  return (
                    <button key={`${item.from}:${item.row}:${item.count}`} type="button" className={`pf-tl-event ${classes}`} style={{ ...place, top: item.row * ROW + 3 }} title={title} aria-label={title} onClick={() => choose(lane, item)}>
                      {item.count === 1 && <i />}
                      {room >= NAME_MIN && <span>{label}</span>}
                    </button>
                  );
                })}
              {lane.items.map((item) => {
                if (isEventLane(lane.kind)) return null;
                const color = COLORS[lane.kind];
                const left = Math.max(pct(item.from), 0);
                const right = Math.min(pct(item.to), 100);
                const slow = (lane.kind === 'frames' || lane.kind === 'interactions') && item.weight >= SLOW;
                const classes = [fill(color), LIGHT.has(color) && 'light', item.failed && 'failed', slow && 'slow', item.muted && 'muted', item.dim && 'dim', item.count > 1 && 'merged', picked?.entry === item.entry && item.entry && 'chosen']
                  .filter(Boolean)
                  .join(' ');
                const label = boxLabel(lane.kind, item, pageHost, requestOf);
                const title = boxTitle(lane, item, label, ctx.app);
                return (
                  <button
                    key={`${item.from}:${item.row}:${item.count}`}
                    type="button"
                    className={`pf-tl-box ${classes}`}
                    style={{ left: `min(${left}%, calc(100% - 3px))`, width: `max(3px, ${right - left}%)`, top: item.row * ROW + 3 }}
                    title={title}
                    aria-label={title}
                    onClick={() => choose(lane, item)}
                  >
                    {right - left >= LABEL_MIN ? label : null}
                  </button>
                );
              })}
            </div>,
          ];
        })}
        <span />
        <div className="pf-lanes-axis">
          {ticks.map((tick) => (
            <i key={tick} style={{ left: `${pct(tick)}%`, transform: labelShift(pct(tick) / 100) }}>
              {tickText(tick, span)}
            </i>
          ))}
        </div>
        {drag && Math.abs(drag.end - drag.start) > 0.005 ? (
          <i className="pf-tl-drag" style={{ ['--from' as string]: Math.min(drag.start, drag.end), ['--width' as string]: Math.abs(drag.end - drag.start) }} />
        ) : null}
      </div>
      {picked ? <PickedEntry ctx={ctx} picked={picked} onClose={() => setPicked(null)} /> : null}
    </div>
  );
}

function PickedEntry({ ctx, picked, onClose }: { ctx: PerfContext; picked: Picked; onClose: () => void }) {
  const { kind, entry } = picked;
  const target = VIEWS[kind];
  const from: RowRef = { tab: 'performance', list: 'timeline', key: 'picked' };
  const request = kind === 'resources' ? requestOfResource(ctx.session, entry as PerfResourceEntry) : undefined;
  // The row it is in another tab.
  const row: RowRef | undefined = isEventLane(kind) ? (entry as PageEvent).ref : request && { tab: 'network', key: request.id };
  const length = 'duration' in entry && typeof entry.duration === 'number' ? entry.duration : undefined;
  let title = '';
  let detail = '';
  switch (kind) {
    case 'resources': {
      const resource = entry as PerfResourceEntry;
      title = resourceName(resource, ctx.pageHost);
      const answer = request && (request.state === 'failed' ? request.error : `${request.status ?? ''} ${request.statusText ?? ''}`.trim());
      detail = [answer, resource.type, resource.waiting !== undefined && `waited ${formatMs(resource.waiting)}`, resource.download !== undefined && `downloaded in ${formatMs(resource.download)}`, resource.renderBlocking && 'render-blocking']
        .filter(Boolean)
        .join(' · ');
      break;
    }
    case 'frames': {
      const frame = entry as PerfFrameEntry;
      title = `${frame.type === 'flutter' ? 'Late frame' : frame.type === 'longtask' ? 'Long task' : 'Long frame'} · ${formatMs(frame.duration)}`;
      if (frame.type === 'flutter') detail = `build ${formatMs(frame.build)} · raster ${formatMs(frame.raster)}`;
      else detail = frame.type === 'loaf' ? `blocking ${formatMs(frame.blocking)} · ${frame.scripts.length} ${frame.scripts.length === 1 ? 'script' : 'scripts'}` : 'on the JavaScript thread';
      break;
    }
    case 'shifts': {
      const shift = entry as PerfShiftEntry;
      title = `Layout shift · ${formatScore(shift.value)}`;
      detail = `${shift.sources.map((source) => targetLabel(source.target)).join(', ') || 'an element no longer on the page'}${shift.hadRecentInput ? ' · right after input, not counted in CLS' : ''}`;
      break;
    }
    case 'interactions': {
      const interaction = entry as PerfInteractionEntry;
      title = `${interaction.type} · ${targetLabel(interaction.target)}`;
      detail = `${formatMs(interaction.duration)} to the ${ctx.app ? 'views being mounted' : 'next paint'} · processing ${formatMs(interaction.processing)}`;
      break;
    }
    case 'commits': {
      const commit = entry as PerfCommitEntry;
      title = `${frameworkName(commit.framework)} commit · ${formatMs(commit.duration)}`;
      detail = commit.components.slice(0, 4).map((component) => `${component.name} ${formatMs(component.self)}`).join(', ');
      break;
    }
    case 'timings': {
      const timing = entry as PerfTimingEntry;
      title = `${timing.kind} · ${timing.name}`;
      break;
    }
    case 'tasks': {
      const task = entry as PerfTaskEntry;
      title = `${threadName(ctx.session.threads, task.thread) ?? 'worker'} · ${formatMs(task.duration)}`;
      detail = `${task.handler ? `${task.handler}, a ${task.cause} handler` : `a ${task.cause} handler`}, in a worker: the page could go on`;
      break;
    }
    case 'changes':
    case 'errors': {
      const event = entry as PageEvent;
      title = event.title;
      detail = event.note ?? '';
      break;
    }
  }
  return (
    <section className="section pf-tl-picked">
      <h3>
        Selected <span className="pf-h3note">{length !== undefined && length >= 1 ? `${formatMs(entry.start)} – ${formatMs(entry.start + length)}` : formatMs(entry.start)}</span>
      </h3>
      <div className="pf-tl-card">
        <strong>{title}</strong>
        {detail ? <span className="note">{detail}</span> : null}
        <span className="pf-tl-actions">
          {row ? (
            <button type="button" className="link-button" onClick={() => reveal(ctx.sessionId, row, from)}>
              Open in {TAB_LABELS[row.tab]} →
            </button>
          ) : null}
          {target ? (
            <button type="button" className="link-button" onClick={() => ctx.open(target[0], keyOf(kind, entry))}>
              Open in {target[1]} →
            </button>
          ) : null}
          <button type="button" className="btn small icon" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </span>
      </div>
    </section>
  );
}
