import { profileFrame, type PerfProfilePayload, type RecordingView, type WorkGroup } from '@capybara-devtools/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { boxAt, flameRows, moved, visibleBoxes, zoomed, type FlameRow } from '../../flame';
import { axisTicks, formatMs } from '../../perf';
import { PlaceLink } from '../../source/Source';
import { useMapped } from '../../source/locate';
import type { PerfContext } from './shared';
import { WORK_LABELS } from './work';

const ROW = 18;
/** The browser's own lanes above the calls. */
const LANES = 3;
const LANE_LABELS = ['Interactions', 'Tasks', 'Browser'];
/** An app's recording has its long tasks, which the app timed itself, and nothing of a browser's. */
const APP_LANE_LABELS = { 'react-native': ['Presses', 'Long tasks', ''], flutter: ['', 'Late frames', ''] };
const AXIS = 20;
const LONG_TASK_MS = 50;
const KEYS = new Set(['ArrowLeft', 'ArrowRight', '+', '=', '-', '0']);

export interface TimeWindow {
  from: number;
  to: number;
}

interface Hovered {
  x: number;
  y: number;
  text: string;
}

interface LaneBox {
  from: number;
  to: number;
  label: string;
  color: string;
}

/**
 * Which functions were on the stack when, over the whole of a recording: drawn on a canvas, as there are more of them
 * than a page takes elements. Drag across it to zoom in, as on the Timeline; a call that is clicked says what it is.
 * `window` is in ms from the recording's start.
 */
export function FlameChart({ ctx, view, window: shown, length, onWindow }: { ctx: PerfContext; view: RecordingView; window: TimeWindow; length: number; onWindow: (window: TimeWindow) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hovered, setHovered] = useState<Hovered | null>(null);
  const [drag, setDrag] = useState<{ start: number; end: number } | null>(null);
  const [chosen, setChosen] = useState<{ row: number; index: number } | null>(null);
  const { profile } = view;
  const rows = useMemo(() => (profile ? flameRows(profile) : []), [profile]);
  const names = useMemo(() => (profile ? profile.frames.map((_, index) => profileFrame(profile, index)) : []), [profile]);
  const matched = useMemo(() => (ctx.matcher ? names.map((one) => ctx.matcher!.test(`${one.name} ${one.package ?? ''} ${one.url ?? ''}`)) : undefined), [ctx.matcher, names]);
  const start = profile?.start ?? 0;
  const lanes = useLanes(ctx, view, start, length);
  const height = AXIS + (LANES + Math.max(rows.length, 1)) * ROW;

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setWidth(Math.floor(element.clientWidth));
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const labels = ctx.app ? APP_LANE_LABELS[ctx.app] : LANE_LABELS;
  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context || width === 0) return;
    const draw = () => paint(context, { width, height, rows, lanes, labels, names, matched, shown, chosen });
    draw();
    // The theme is an attribute of the page: its colours are read again as it changes.
    const observer = new MutationObserver(draw);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [width, height, rows, lanes, labels, names, matched, shown, chosen]);

  const span = shown.to - shown.from;
  const timeAt = (x: number) => shown.from + (x / Math.max(width, 1)) * span;
  const pointOf = (event: { clientX: number; clientY: number }) => {
    const rect = canvas.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const under = ({ x, y }: { x: number; y: number }) => {
    const row = Math.floor((y - AXIS) / ROW);
    const time = timeAt(x);
    if (row < 0) return undefined;
    if (row < LANES) {
      const found = lanes[row]!.find((one) => one.from <= time && one.to >= time);
      return found && { text: `${found.label} · ${formatMs(found.to - found.from)}` };
    }
    const index = boxAt(rows[row - LANES], time);
    if (index === undefined) return undefined;
    const calls = rows[row - LANES]!;
    return { row: row - LANES, index, text: `${names[calls.frame[index]!]!.name} · ${formatMs(calls.to[index]! - calls.from[index]!)}` };
  };

  // Wheel events that zoom must not also zoom the page, which only a listener that is not passive can prevent.
  const wheel = useRef<(event: WheelEvent) => void>(() => {});
  wheel.current = (event) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      onWindow(zoomed(shown, Math.exp(-event.deltaY / 200), timeAt(pointOf(event).x), length));
    } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      event.preventDefault();
      onWindow(moved(shown, (event.deltaX / Math.max(width, 1)) * span, length));
    }
  };
  useEffect(() => {
    const element = canvas.current;
    const listener = (event: WheelEvent) => wheel.current(event);
    element?.addEventListener('wheel', listener, { passive: false });
    return () => element?.removeEventListener('wheel', listener);
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (!KEYS.has(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    const middle = (shown.from + shown.to) / 2;
    if (event.key === '0') onWindow({ from: 0, to: length });
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') onWindow(moved(shown, (event.key === 'ArrowLeft' ? -0.25 : 0.25) * span, length));
    else onWindow(zoomed(shown, event.key === '-' ? 0.5 : 2, middle, length));
  };
  const onPointerMove = (event: PointerEvent) => {
    const point = pointOf(event);
    if (drag) return setDrag({ ...drag, end: point.x });
    const found = under(point);
    setHovered(found ? { ...point, text: found.text } : null);
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!drag) return;
    setDrag(null);
    const { x, y } = pointOf(event);
    if (Math.abs(x - drag.start) < 4) {
      const found = under({ x, y });
      setChosen(found && 'row' in found ? { row: found.row!, index: found.index! } : null);
      return;
    }
    const [from, to] = [timeAt(Math.min(drag.start, x)), timeAt(Math.max(drag.start, x))];
    onWindow({ from: Math.max(0, from), to: Math.min(length, Math.max(to, from + 0.5)) });
  };

  return (
    <div className="pf-flame">
      <div className="pf-tl-bar">
        <button type="button" className="btn small" aria-pressed={shown.from <= 0 && shown.to >= length} onClick={() => onWindow({ from: 0, to: length })}>
          All · {formatMs(length)}
        </button>
        <button type="button" className="btn small" aria-label="Zoom out" title="Zoom out (−)" onClick={() => onWindow(zoomed(shown, 0.5, (shown.from + shown.to) / 2, length))}>
          −
        </button>
        <button type="button" className="btn small" aria-label="Zoom in" title="Zoom in (+)" onClick={() => onWindow(zoomed(shown, 2, (shown.from + shown.to) / 2, length))}>
          +
        </button>
        <span className="note">
          {formatMs(shown.from)} – {formatMs(shown.to)} · drag across to zoom · ← → to move
        </span>
      </div>
      <div className="pf-flame-scroll" ref={box}>
        <canvas
          ref={canvas}
          role="img"
          tabIndex={0}
          aria-label={`Calls over time, ${rows.length} deep. The functions and the call tree below say the same in words.`}
          style={{ width: '100%', height }}
          onKeyDown={onKeyDown}
          onPointerDown={(event) => event.button === 0 && setDrag({ start: pointOf(event).x, end: pointOf(event).x })}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => {
            setHovered(null);
            setDrag(null);
          }}
        />
        {drag && Math.abs(drag.end - drag.start) > 3 && <i className="pf-flame-drag" style={{ left: Math.min(drag.start, drag.end), width: Math.abs(drag.end - drag.start), height }} />}
        {hovered && !drag && (
          <span className="pf-flame-tip" style={{ left: Math.min(hovered.x + 12, Math.max(width - 260, 0)), top: hovered.y + 16 }}>
            {hovered.text}
          </span>
        )}
      </div>
      {profile && chosen && rows[chosen.row]?.frame[chosen.index] !== undefined && (
        <ChosenCall ctx={ctx} profile={profile} row={rows[chosen.row]!} index={chosen.index} onZoom={onWindow} onClose={() => setChosen(null)} />
      )}
    </div>
  );
}

/** The call that was clicked: how long it was on the stack, and where its function is. */
function ChosenCall({ ctx, profile, row, index, onZoom, onClose }: { ctx: PerfContext; profile: PerfProfilePayload; row: FlameRow; index: number; onZoom: (window: TimeWindow) => void; onClose: () => void }) {
  const frame = row.frame[index]!;
  const info = profileFrame(profile, frame);
  const place = useMemo(() => (info.kind === 'app' && info.url && info.line !== undefined ? { url: info.url, line: info.line, column: info.column ?? 1 } : undefined), [info.kind, info.url, info.line, info.column]);
  const located = useMapped(ctx.sessionId, useMemo(() => (place ? [place] : []), [place]));
  const position = place && located(place);
  const mapped = profileFrame(profile, frame, { located, production: ctx.env?.build === 'production' });
  const [from, to] = [row.from[index]!, row.to[index]!];
  return (
    <div className="pf-tl-card">
      <strong>{mapped.name}</strong>
      <span className="note">
        {formatMs(to - from)} on the stack, from {formatMs(from)}
        {mapped.kind === 'package' ? ` · ${mapped.package ?? 'a package'}` : mapped.kind === 'browser' ? ` · ${ctx.app ? 'native code' : 'the browser’s own'}` : ''}
      </span>
      <span className="pf-tl-actions">
        {place && position !== null ? <PlaceLink sessionId={ctx.sessionId} place={place} position={position} /> : null}
        <button type="button" className="link-button" onClick={() => onZoom({ from, to: Math.max(to, from + 0.5) })}>
          Zoom to it
        </button>
        <button type="button" className="btn small icon" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </span>
    </div>
  );
}

/** The session's interactions at the time, the main thread's tasks, and what the browser itself did in them. */
function useLanes(ctx: PerfContext, view: RecordingView, start: number, length: number): LaneBox[][] {
  const { interactions, frames } = ctx.slice;
  const { app } = ctx;
  return useMemo(
    () => [
      interactions
        .filter((one) => one.start + one.duration > start && one.start < start + length)
        .map((one) => ({ from: one.start - start, to: one.start - start + one.duration, label: `${one.type} ${one.target?.text ? `“${one.target.text}”` : (one.target?.selector ?? '')}`, color: '--chart-2' })),
      (app
        ? frames.filter((one) => one.start + one.duration > start && one.start < start + length).map((one): [number, number] => [one.start - start, one.duration])
        : (view.tasks ?? [])
      ).map(([from, duration]) => ({ from, to: from + duration, label: app === 'flutter' ? 'Late frame' : duration >= LONG_TASK_MS ? 'Long task' : 'Task', color: app || duration >= LONG_TASK_MS ? '--chart-4' : '--text-faint' })),
      (Object.entries(view.work ?? {}) as Array<[WorkGroup, Array<[number, number]>]>)
        .flatMap(([group, spans]) => spans.map(([from, duration]) => ({ from, to: from + duration, label: WORK_LABELS[group].label, color: WORK_LABELS[group].variable })))
        .sort((a, b) => a.from - b.from),
    ],
    [app, interactions, frames, view.tasks, view.work, start, length],
  );
}

interface Painted {
  width: number;
  height: number;
  rows: FlameRow[];
  lanes: LaneBox[][];
  labels: readonly string[];
  names: Array<ReturnType<typeof profileFrame>>;
  matched: boolean[] | undefined;
  shown: TimeWindow;
  chosen: { row: number; index: number } | null;
}

function paint(context: CanvasRenderingContext2D, { width, height, rows, lanes, labels, names, matched, shown, chosen }: Painted): void {
  const { canvas } = context;
  const ratio = globalThis.devicePixelRatio || 1;
  if (canvas.width !== width * ratio || canvas.height !== height * ratio) {
    canvas.width = width * ratio;
    canvas.height = height * ratio;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const style = getComputedStyle(canvas);
  const colors = new Map<string, string>();
  const color = (name: string) => colors.get(name) ?? colors.set(name, style.getPropertyValue(name).trim()).get(name)!;
  const scale = width / Math.max(shown.to - shown.from, 1e-6);
  context.font = `11px ${style.getPropertyValue('--font-sans') || 'sans-serif'}`;
  context.textBaseline = 'middle';

  const ticks = axisTicks(shown.to - shown.from);
  const step = (ticks[1] ?? shown.to - shown.from) - (ticks[0] ?? 0);
  context.fillStyle = color('--chart-grid');
  for (let at = Math.ceil(shown.from / step) * step; at < shown.to; at += step) context.fillRect(Math.round((at - shown.from) * scale), 0, 1, height);
  context.fillStyle = color('--text-faint');
  for (let at = Math.ceil(shown.from / step) * step; at < shown.to; at += step) {
    const x = (at - shown.from) * scale;
    if (x < width - 48) context.fillText(formatMs(at), x + 4, AXIS / 2);
  }

  const label = (text: string, x: number, y: number, room: number, fill: string) => {
    if (room < 24) return;
    context.fillStyle = fill;
    let shownText = text;
    const fits = Math.floor((room - 6) / 6.2);
    if (text.length > fits) shownText = fits > 2 ? `${text.slice(0, fits - 1)}…` : '';
    if (shownText) context.fillText(shownText, x + 4, y + ROW / 2);
  };
  lanes.forEach((lane, index) => {
    const y = AXIS + index * ROW;
    for (const one of lane) {
      if (one.to <= shown.from || one.from >= shown.to) continue;
      const x = Math.max(0, (one.from - shown.from) * scale);
      const wide = Math.max(1, Math.min(width, (one.to - shown.from) * scale) - x);
      context.fillStyle = color(one.color);
      context.fillRect(x, y + 2, wide, ROW - 4);
      label(one.label, x, y, wide, '#fff');
    }
  });

  rows.forEach((row, depth) => {
    const y = AXIS + (LANES + depth) * ROW;
    for (const { x, width: wide, index } of visibleBoxes(row, shown.from, shown.to, width)) {
      const info = names[row.frame[index]!]!;
      const quiet = matched && !matched[row.frame[index]!];
      context.globalAlpha = quiet ? 0.22 : info.kind === 'app' ? 1 : info.kind === 'package' ? 0.34 : 0.2;
      context.fillStyle = color(info.name === '(garbage collector)' ? '--chart-6' : info.kind === 'browser' ? '--text-muted' : '--chart-1');
      // A hair between neighbours, once there is room for one.
      context.fillRect(x, y + 1, wide > 3 ? wide - 1 : wide, ROW - 2);
      context.globalAlpha = quiet ? 0.5 : 1;
      label(info.name, x, y, wide, info.kind === 'app' ? '#fff' : color('--text'));
    }
    context.globalAlpha = 1;
  });
  if (chosen && rows[chosen.row]) {
    const row = rows[chosen.row]!;
    const x = (row.from[chosen.index]! - shown.from) * scale;
    context.strokeStyle = color('--text');
    context.lineWidth = 2;
    context.strokeRect(x, AXIS + (LANES + chosen.row) * ROW + 1, Math.max(2, (row.to[chosen.index]! - row.from[chosen.index]!) * scale), ROW - 2);
  }
  // Over what is drawn, as the lanes have no column of their own to be named in.
  labels.forEach((text, index) => {
    if (!text || lanes[index]!.length > 0) return;
    context.fillStyle = color('--text-faint');
    context.fillText(`${text}: none`, 4, AXIS + index * ROW + ROW / 2);
  });
}
