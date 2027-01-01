import { profilePause, type PerfProfilePayload } from '@capybara-devtools/protocol';

// A profile's stacks over time: how long each call stayed on the stack, from the samples that had it there. Kept as
// arrays of numbers, one set a row, as a long recording has hundreds of thousands of them.

export interface FlameRow {
  /** Ms from the profile's start, in order; calls of a row never overlap. */
  from: number[];
  to: number[];
  /** Indexes into the profile's frames. */
  frame: number[];
}

/** Deeper calls are left out: no screen shows them, and recursion can be thousands deep. */
export const MAX_ROWS = 200;

/** The rows, the outermost calls first. */
export function flameRows(profile: PerfProfilePayload): FlameRow[] {
  const { stacks, stackOf, times, interval } = profile;
  const rows: FlameRow[] = [];
  /** Frames of a stack from the outermost in, each worked out once. */
  const paths = new Map<number, number[]>([[-1, []]]);
  const pathOf = (stack: number): number[] => {
    const known = paths.get(stack);
    if (known) return known;
    const path: number[] = [];
    for (let at: number | undefined = stack; at !== undefined && at >= 0; at = stacks[at]?.parent) if (stacks[at]) path.push(stacks[at]!.frame);
    path.reverse();
    if (path.length > MAX_ROWS) path.length = MAX_ROWS;
    paths.set(stack, path);
    return path;
  };
  const end = profile.end - profile.start;
  let open: number[] = [];
  const close = (from: number, at: number) => {
    for (let depth = from; depth < open.length; depth++) rows[depth]!.to.push(at);
  };
  let before = -1;
  let until = 0;
  for (let i = 0; i < times.length; i++) {
    const at = times[i]!;
    // No sample came for a while, as when the thread did not run: what was open is not known to have gone on.
    const paused = open.length > 0 && at > until;
    if (paused) {
      close(0, until);
      open = [];
    }
    const stack = stackOf[i] ?? -1;
    until = Math.min(at + profilePause(interval), end);
    if (stack === before && !paused) continue;
    before = stack;
    const path = pathOf(stack);
    let same = 0;
    while (same < open.length && same < path.length && open[same] === path[same]) same++;
    close(same, at);
    for (let depth = same; depth < path.length; depth++) {
      const row = (rows[depth] ??= { from: [], to: [], frame: [] });
      row.from.push(at);
      row.frame.push(path[depth]!);
    }
    open = path;
  }
  close(0, Math.max(until, times.at(-1) ?? 0));
  return rows;
}

/** The first box of a row that ends after `time`. */
export function firstAfter(row: Pick<FlameRow, 'to'>, time: number): number {
  let low = 0;
  let high = row.to.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (row.to[middle]! > time) high = middle;
    else low = middle + 1;
  }
  return low;
}

export interface FlameBox {
  /** Pixels. */
  x: number;
  width: number;
  /** Which box of the row; the first of them when several are narrower than a pixel together. */
  index: number;
  many: boolean;
}

/** What to draw of a row in a window of `width` pixels: never more boxes than pixels, whatever the row holds. */
export function visibleBoxes(row: FlameRow, from: number, to: number, width: number): FlameBox[] {
  const boxes: FlameBox[] = [];
  const scale = width / Math.max(to - from, 1e-6);
  let i = firstAfter(row, from);
  while (i < row.to.length && row.from[i]! < to) {
    const x = Math.max(0, (row.from[i]! - from) * scale);
    const end = Math.min(width, (row.to[i]! - from) * scale);
    if (end - x >= 1) {
      boxes.push({ x, width: end - x, index: i, many: false });
      i++;
      continue;
    }
    // Everything that ends within this pixel is one sliver of it.
    const next = Math.max(firstAfter(row, from + (Math.floor(x) + 1) / scale), i + 1);
    const last = boxes.at(-1);
    if (!last || last.x + last.width <= x + 0.5) boxes.push({ x, width: 1, index: i, many: next > i + 1 });
    i = next;
  }
  return boxes;
}

/** The box of a row under a point in time. */
export function boxAt(row: FlameRow | undefined, time: number): number | undefined {
  if (!row) return undefined;
  const index = firstAfter(row, time);
  return index < row.to.length && row.from[index]! <= time ? index : undefined;
}

/** A window moved and zoomed inside a recording of `length` ms, about a point in it. */
export function zoomed(window: { from: number; to: number }, factor: number, about: number, length: number): { from: number; to: number } {
  const span = Math.min(length, Math.max(0.5, (window.to - window.from) / factor));
  const share = (about - window.from) / Math.max(window.to - window.from, 1e-6);
  return placed(about - span * share, span, length);
}

export const moved = (window: { from: number; to: number }, by: number, length: number) => placed(window.from + by, window.to - window.from, length);

function placed(from: number, span: number, length: number): { from: number; to: number } {
  const start = Math.max(0, Math.min(from, length - span));
  return { from: start, to: start + span };
}
