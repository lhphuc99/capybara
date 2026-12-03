import type { PerfProfilePayload } from './index.js';
import { describeScript } from './perf-model.js';

// Samples of the page's call stacks (`perf.profile`) as people read them: which functions took the time, and what
// called what. Times are estimates: each sample stands for the time until the next one.

export type ProfileFrameKind = 'app' | 'package' | 'browser';

export interface ProfileFunction {
  /** Frames this row stands for: one function, or every function of a package when they are merged. */
  frames: number[];
  name: string;
  kind: ProfileFrameKind;
  /** The npm package, for a package's code. */
  package?: string;
  url?: string;
  /** Where the function is defined, 1-based, in the script as served. */
  line?: number;
  column?: number;
  /** Time with this function on top of the stack. */
  self: number;
  /** Time with this function anywhere on the stack. */
  total: number;
}

export interface ProfileNode {
  frame: number;
  name: string;
  kind: ProfileFrameKind;
  package?: string;
  url?: string;
  line?: number;
  column?: number;
  self: number;
  total: number;
  /** Frames of the same package called one from another, drawn as this one node. */
  merged?: number;
  children: ProfileNode[];
}

export interface ProfileSummary {
  /** Time with JavaScript running, and with none (style, layout, paint, garbage collection, or idle). */
  script: number;
  other: number;
  samples: number;
}

export interface ProfileRange {
  /** Page time; the whole profile when left out. */
  from?: number;
  to?: number;
}

interface FrameInfo {
  name: string;
  kind: ProfileFrameKind;
  package?: string;
  url?: string;
  line?: number;
  column?: number;
}

/** Of the profiles that overlap a span of page time, the one with the most samples in it. */
export function profileFor<T extends PerfProfilePayload>(profiles: readonly T[], from: number, to: number): T | undefined {
  let best: T | undefined;
  let most = 0;
  for (const profile of profiles) {
    if (profile.end < from || profile.start > to) continue;
    const inside = profile.times.filter((time) => profile.start + time >= from && profile.start + time <= to).length;
    if (inside > most) {
      best = profile;
      most = inside;
    }
  }
  return best;
}

/** Whose a frame is: the app's, a package's, or the browser's own, which has no script. */
export function profileFrame(profile: PerfProfilePayload, index: number): FrameInfo {
  const frame = profile.frames[index];
  const url = frame?.resource === undefined ? undefined : profile.resources[frame.resource];
  const name = frame?.name || '(anonymous)';
  const place = { ...(frame?.line !== undefined && { line: frame.line }), ...(frame?.column !== undefined && { column: frame.column }) };
  if (!url) return { name, kind: 'browser', ...place };
  const view = describeScript({ url, fn: frame?.name, invokerType: '' });
  if (view.kind === 'app') return { name, kind: 'app', url, ...place };
  // Capybara's own SDK is one package to the reader, whatever part of it ran: not code to change in the app.
  const pkg = view.package?.startsWith('@capybara-devtools/') ? 'Capybara' : view.package;
  return { name, kind: 'package', ...(pkg && { package: pkg }), url, ...place };
}

/** Each sample's time: until the next sample, at most two intervals so a pause between them is not counted. */
function weights(profile: PerfProfilePayload, range: ProfileRange): Array<{ stack: number; ms: number }> {
  const { times, stackOf, start, end, interval } = profile;
  const from = range.from ?? Number.NEGATIVE_INFINITY;
  const to = range.to ?? Number.POSITIVE_INFINITY;
  const out: Array<{ stack: number; ms: number }> = [];
  for (let i = 0; i < times.length; i++) {
    const at = start + times[i]!;
    if (at < from || at > to) continue;
    const next = i + 1 < times.length ? start + times[i + 1]! : Math.min(end, at + interval);
    out.push({ stack: stackOf[i] ?? -1, ms: Math.max(0, Math.min(next - at, interval * 2)) });
  }
  return out;
}

/** The frames of a stack, from the top (what was running) down to where the browser called in. */
function framesOf(profile: PerfProfilePayload, stack: number): number[] {
  const frames: number[] = [];
  for (let at: number | undefined = stack; at !== undefined && at >= 0 && frames.length < 512; at = profile.stacks[at]?.parent) {
    const entry = profile.stacks[at];
    if (!entry) break;
    frames.push(entry.frame);
  }
  return frames;
}

export function profileSummary(profile: PerfProfilePayload, range: ProfileRange = {}): ProfileSummary {
  let script = 0;
  let other = 0;
  let samples = 0;
  for (const { stack, ms } of weights(profile, range)) {
    samples++;
    if (stack >= 0) script += ms;
    else other += ms;
  }
  return { script, other, samples };
}

/**
 * Functions by the time they were on top of the stack, the most first. A package's functions are one row unless
 * `packages` is false: what the app can change is its own code and which packages it calls.
 */
export function topFunctions(profile: PerfProfilePayload, options: ProfileRange & { limit?: number; packages?: boolean } = {}): ProfileFunction[] {
  const rows = new Map<string, ProfileFunction>();
  const info = new Map<number, FrameInfo>();
  const infoOf = (frame: number) => info.get(frame) ?? info.set(frame, profileFrame(profile, frame)).get(frame)!;
  const merge = options.packages !== false;
  const keyOf = (frame: number) => {
    const known = infoOf(frame);
    return merge && known.kind === 'package' ? `package:${known.package ?? known.url}` : `frame:${frame}`;
  };
  const rowOf = (frame: number) => {
    const key = keyOf(frame);
    let row = rows.get(key);
    if (!row) {
      const known = infoOf(frame);
      row = { frames: [], ...known, ...(merge && known.kind === 'package' && { name: known.package ?? known.name }), self: 0, total: 0 };
      if (merge && known.kind === 'package') {
        delete row.line;
        delete row.column;
      }
      rows.set(key, row);
    }
    if (!row.frames.includes(frame)) row.frames.push(frame);
    return row;
  };
  for (const { stack, ms } of weights(profile, options)) {
    if (stack < 0) continue;
    const frames = framesOf(profile, stack);
    if (frames.length === 0) continue;
    rowOf(frames[0]!).self += ms;
    // A function deep in its own recursion is still on the stack once.
    const counted = new Set<ProfileFunction>();
    for (const frame of frames) counted.add(rowOf(frame));
    for (const row of counted) row.total += ms;
  }
  return [...rows.values()].sort((a, b) => b.self - a.self || b.total - a.total).slice(0, options.limit ?? Number.POSITIVE_INFINITY);
}

/** A node while the tree is built: a package's node keeps the frames it stands for. */
interface Building extends Omit<ProfileNode, 'children' | 'merged'> {
  children: Building[];
  packageFrames?: Set<number>;
}

/**
 * What called what, from where the browser called in: each node with its own time and its callees'. Calls from one
 * frame of a package into another of the same package are one node, as `react-dom (12 frames)`.
 */
export function callTree(profile: PerfProfilePayload, options: ProfileRange & { packages?: boolean } = {}): ProfileNode[] {
  const roots: Building[] = [];
  const collapse = options.packages !== false;
  const info = new Map<number, FrameInfo>();
  const infoOf = (frame: number) => info.get(frame) ?? info.set(frame, profileFrame(profile, frame)).get(frame)!;
  for (const { stack, ms } of weights(profile, options)) {
    if (stack < 0) continue;
    let level = roots;
    let node: Building | undefined;
    for (const frame of framesOf(profile, stack).reverse()) {
      const known = infoOf(frame);
      const grouped = collapse && known.kind === 'package' && known.package !== undefined;
      if (grouped && node?.packageFrames && node.package === known.package) {
        // Still inside the package: its node stands for one more of its frames.
        node.packageFrames.add(frame);
        continue;
      }
      let child = level.find((candidate) => (grouped ? candidate.packageFrames !== undefined && candidate.package === known.package : candidate.frame === frame && !candidate.packageFrames));
      if (!child) {
        child = { frame, ...known, self: 0, total: 0, children: [] };
        if (grouped) {
          child.name = known.package!;
          delete child.line;
          delete child.column;
          child.packageFrames = new Set([frame]);
        }
        level.push(child);
      }
      child.total += ms;
      node = child;
      level = child.children;
    }
    if (node) node.self += ms;
  }
  const done = (nodes: Building[]): ProfileNode[] =>
    nodes
      .map(({ packageFrames, children, ...rest }) => ({ ...rest, ...(packageFrames && packageFrames.size > 1 && { merged: packageFrames.size }), children: done(children) }))
      .sort((a, b) => b.total - a.total);
  return done(roots);
}
