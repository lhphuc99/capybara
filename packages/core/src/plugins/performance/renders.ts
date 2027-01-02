import { PERF_MAX_COMPONENTS, type PerfCommit, type PerfComponentTime } from '@capybara-devtools/protocol';
import { now, pageTime } from '../../utils.js';
import type { Fiber, FiberRoot } from '../state/fibers.js';
import { installReactHook } from '../state/react-hook.js';
import { WhyCount, whyRendered } from './render-why.js';

/** React's profiler fields, set in development builds when the DevTools hook was there before react-dom loaded. */
interface ProfiledFiber extends Fiber {
  flags?: number;
  actualDuration?: number;
  actualStartTime?: number;
}

export interface ReactInfo {
  version?: string;
  profiling: boolean;
  /** Why render times are missing, when React is a development build that does not report them. */
  note?: string;
}

/**
 * A commit's walk stops past its time or its fibers, and the commit is marked truncated: what it did not reach would
 * count toward the components above. The time is 2 ms, or this share of what the commit took to render when that is
 * more. Chrome walks a fiber in about 0.03 µs (12 000 in 0.4 ms); Safari took ten times as long on a page's first
 * large commit, and 2 ms cut a list of 3 000 rows short.
 */
const BUDGET_MS = 2;
const BUDGET_SHARE = 0.02;
const MAX_FIBERS = 50_000;
/** Commits quicker than this are not reported: they are the bulk of commits and explain no slowness. */
const MIN_COMMIT_MS = 1;
/** React sets it on fibers that rendered rather than bailed out. */
const PERFORMED_WORK = 1;
/**
 * Function, class, forwardRef and simple memo components. memo() with a compare function, or around a class or
 * forwardRef, is a fiber of its own above the component, which would count each render twice.
 */
const COMPONENTS = new Set([0, 1, 11, 15]);
/** Updates of one component looked at per commit for why they rendered: enough to tell, cheap in a long list. */
const WHY_SAMPLES = 50;
const HOST_ROOT = 3;

/**
 * Reports what React rendered in each commit, from the profiler timings of its development builds: each component's
 * time without its child components, but with the DOM elements it renders, which is what it costs to render it.
 */
export function watchRenders(report: (commit: PerfCommit) => void, onReact: (info: ReactInfo) => void, onFail: (error: unknown) => void): () => void {
  let stopped = false;
  /** What was last announced. Next.js's dev overlay is a root of its own without timings: one profiled root wins. */
  let announced: boolean | undefined;

  const onCommit = (root: FiberRoot) => {
    if (stopped) return;
    try {
      const current = root?.current as ProfiledFiber | undefined;
      if (!current || current.tag !== HOST_ROOT) return;
      const profiling = typeof current.actualDuration === 'number';
      if (announced === undefined || (profiling && !announced)) {
        announced = profiling;
        onReact({
          version: rendererVersion(installed.hook),
          profiling,
          // `_debugOwner` exists only in development builds.
          ...(!profiling &&
            '_debugOwner' in current && { note: 'React reports render times only when Capybara starts before react-dom loads: import the file that calls init() first.' }),
        });
      }
      if (!profiling) return;
      const duration = current.actualDuration!;
      if (duration < MIN_COMMIT_MS) return;
      report(walk(current, duration));
    } catch (error) {
      stopped = true;
      installed.undo();
      onFail(error);
    }
  };

  const installed = installReactHook(onCommit);
  return () => {
    stopped = true;
    installed.undo();
  };
}

function walk(root: ProfiledFiber, duration: number): PerfCommit {
  const started = now();
  const budget = Math.max(BUDGET_MS, duration * BUDGET_SHARE);
  const found: Array<PerfComponentTime & { fiberSelf: number }> = [];
  // Each fiber with the nearest rendered component above it, which its own work counts toward.
  const stack: Array<[ProfiledFiber, (PerfComponentTime & { fiberSelf: number }) | undefined]> = [];
  if (root.child) stack.push([root.child as ProfiledFiber, undefined]);
  const whys = new Map<string, WhyCount>();
  let visited = 0;
  let truncated = false;
  while (stack.length > 0) {
    if (visited >= MAX_FIBERS || (visited % 256 === 255 && now() - started > budget)) {
      truncated = true;
      break;
    }
    const [fiber, owner] = stack.pop()!;
    visited++;
    const previous = fiber.alternate as ProfiledFiber | null;
    let next = owner;
    const rendered = !previous || ((fiber.flags ?? 0) & PERFORMED_WORK) === PERFORMED_WORK;
    if (rendered && COMPONENTS.has(fiber.tag) && typeof fiber.actualDuration === 'number') {
      const time = fiber.actualDuration;
      const entry = { name: nameOf(fiber), self: time, total: time, count: 1, ...(!previous && { mounts: 1 }), fiberSelf: time };
      if (previous) sampleWhy(whys, entry.name, fiber, previous, owner?.name);
      if (owner) owner.fiberSelf -= time;
      found.push(entry);
      next = entry;
    }
    if (fiber.sibling) stack.push([fiber.sibling as ProfiledFiber, owner]);
    // A subtree React skipped keeps the same child as before.
    if (fiber.child && (!previous || fiber.child !== previous.child)) stack.push([fiber.child as ProfiledFiber, next]);
  }

  const byName = new Map<string, PerfComponentTime>();
  for (const entry of found) {
    const known = byName.get(entry.name);
    const self = Math.max(0, entry.fiberSelf);
    if (known) {
      known.self += self;
      known.total += entry.total;
      known.count++;
      if (entry.mounts) known.mounts = (known.mounts ?? 0) + 1;
    } else {
      byName.set(entry.name, { name: entry.name, self, total: entry.total, count: 1, ...(entry.mounts && { mounts: 1 }) });
    }
  }
  const round = (value: number) => Math.round(value * 10) / 10;
  const components = [...byName.values()]
    .sort((a, b) => b.self - a.self)
    .slice(0, PERF_MAX_COMPONENTS)
    .map((component) => {
      const why = whys.get(component.name);
      return { ...component, self: round(component.self), total: round(component.total), ...(why && why.sampled > 0 && { why: why.result() }) };
    });
  const start = typeof root.actualStartTime === 'number' && root.actualStartTime > 0 ? root.actualStartTime : started - duration;
  return { start: round(pageTime(start)), duration: round(duration), components, ...(truncated && { truncated: true }) };
}

function sampleWhy(whys: Map<string, WhyCount>, name: string, fiber: Fiber, previous: Fiber, above: string | undefined): void {
  let count = whys.get(name);
  if (!count) whys.set(name, (count = new WhyCount()));
  if (count.sampled >= WHY_SAMPLES) return;
  try {
    count.add(whyRendered(fiber, previous), above);
  } catch {
    // a fiber of a React version shaped otherwise: this update goes without a reason
  }
}

function nameOf(fiber: Fiber): string {
  const type = fiber.type;
  if (typeof type === 'function') return type.displayName || type.name || 'Anonymous';
  if (type && typeof type === 'object') {
    // forwardRef keeps the function in `render`, memo the wrapped component in `type`.
    const inner = type.render ?? type.type;
    return type.displayName || inner?.displayName || inner?.name || 'Anonymous';
  }
  return 'Anonymous';
}

function rendererVersion(hook: { renderers?: unknown } | undefined): string | undefined {
  const renderers = hook?.renderers;
  if (!(renderers instanceof Map)) return undefined;
  for (const renderer of renderers.values()) {
    const version = (renderer as { version?: unknown } | null)?.version;
    if (typeof version === 'string') return version;
  }
  return undefined;
}
