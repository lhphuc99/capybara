import type { PerfProfileFrame, PerfProfilePayload } from './index.js';

// V8's CPU profiles, as `Profiler.stop` gives them and as a trace holds them in parts, turned into the form the page's
// own samples have (`PerfProfilePayload`), which everything that reads a profile here takes.

interface CallFrame {
  functionName?: string;
  url?: string;
  /** 0-based; -1 or missing for the engine's own functions. */
  lineNumber?: number;
  columnNumber?: number;
}

export interface CpuProfileNode {
  id: number;
  callFrame: CallFrame;
  children?: number[];
  /** In a trace, instead of its parent's `children`. */
  parent?: number;
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  /** Microseconds on the browser's monotonic clock. */
  startTime: number;
  endTime: number;
  /** A node of each sample, and the time since the sample before it. */
  samples: number[];
  timeDeltas: number[];
}

/** What V8 calls the time it ran no function of the page's: idle, and native code of the browser. */
const NOTHING = new Set(['(root)', '(program)', '(idle)']);
const GC = '(garbage collector)';

/** `zero`: when page time 0 was, in microseconds of the profile's clock. */
export function fromCpuProfile(profile: CpuProfile, zero: number): PerfProfilePayload {
  const resources: string[] = [];
  const resourceOf = new Map<string, number>();
  const frames: PerfProfileFrame[] = [];
  const frameOf = new Map<string, number>();
  const stacks: PerfProfilePayload['stacks'] = [];
  const nodes = new Map<number, CpuProfileNode>();
  const parents = new Map<number, number>();
  for (const node of profile.nodes) {
    nodes.set(node.id, node);
    if (node.parent !== undefined) parents.set(node.id, node.parent);
    for (const child of node.children ?? []) parents.set(child, node.id);
  }

  const frameIndex = ({ functionName = '', url = '', lineNumber = -1, columnNumber = -1 }: CallFrame) => {
    const key = `${functionName}\n${url}\n${lineNumber}:${columnNumber}`;
    let index = frameOf.get(key);
    if (index === undefined) {
      let resource: number | undefined;
      if (url) {
        resource = resourceOf.get(url);
        if (resource === undefined) {
          resource = resources.push(url) - 1;
          resourceOf.set(url, resource);
        }
      }
      index = frames.push({ name: functionName, ...(resource !== undefined && { resource }), ...(lineNumber >= 0 && { line: lineNumber + 1, column: Math.max(columnNumber, 0) + 1 }) }) - 1;
      frameOf.set(key, index);
    }
    return index;
  };

  const stackOfNode = new Map<number, number>();
  const stackFor = (id: number): number => {
    // Parents first, without recursion: a stack can be thousands deep.
    const chain: number[] = [];
    let at: number | undefined = id;
    while (at !== undefined && !stackOfNode.has(at)) {
      const node = nodes.get(at);
      if (!node || NOTHING.has(node.callFrame.functionName ?? '')) break;
      chain.push(at);
      at = parents.get(at);
    }
    let parent = at !== undefined ? (stackOfNode.get(at) ?? -1) : -1;
    for (const one of chain.reverse()) {
      parent = stacks.push({ frame: frameIndex(nodes.get(one)!.callFrame), ...(parent >= 0 && { parent }) }) - 1;
      stackOfNode.set(one, parent);
    }
    return parent;
  };

  const times: number[] = [];
  const stackOf: number[] = [];
  const collecting = new Map<number, number>();
  let clock = profile.startTime;
  let running = -1;
  const round = (ms: number) => Math.round(ms * 100) / 100;
  for (let i = 0; i < profile.samples.length; i++) {
    clock += profile.timeDeltas[i] ?? 0;
    const id = profile.samples[i]!;
    let stack: number;
    if (nodes.get(id)?.callFrame.functionName === GC) {
      // V8 puts it beside the functions; it ran under the one that was running.
      stack = collecting.get(running) ?? stacks.push({ frame: frameIndex({ functionName: GC }), ...(running >= 0 && { parent: running }) }) - 1;
      collecting.set(running, stack);
    } else {
      stack = stackFor(id);
      running = stack;
    }
    times.push(round((clock - profile.startTime) / 1_000));
    stackOf.push(stack);
  }

  const gaps = profile.timeDeltas.slice(1).filter((gap) => gap > 0).sort((a, b) => a - b);
  return {
    start: round((profile.startTime - zero) / 1_000),
    end: round((profile.endTime - zero) / 1_000),
    interval: round((gaps[gaps.length >> 1] ?? 1_000) / 1_000),
    resources,
    frames,
    stacks,
    times,
    stackOf,
  };
}

/** A `Profile` event of a trace, or the `ProfileChunk` events that follow it under the same id. */
export interface ProfileChunk {
  startTime?: number;
  endTime?: number;
  cpuProfile?: { nodes?: CpuProfileNode[]; samples?: number[] };
  timeDeltas?: number[];
}

/** Puts the parts a trace holds of one profile together, in the order they came. */
export function joinProfileChunks(chunks: Iterable<ProfileChunk>): CpuProfile | undefined {
  const profile: CpuProfile = { nodes: [], startTime: 0, endTime: 0, samples: [], timeDeltas: [] };
  for (const chunk of chunks) {
    if (chunk.startTime !== undefined) profile.startTime = chunk.startTime;
    if (chunk.endTime !== undefined) profile.endTime = chunk.endTime;
    for (const node of chunk.cpuProfile?.nodes ?? []) profile.nodes.push(node);
    for (const sample of chunk.cpuProfile?.samples ?? []) profile.samples.push(sample);
    for (const delta of chunk.timeDeltas ?? []) profile.timeDeltas.push(delta);
  }
  if (profile.samples.length === 0) return undefined;
  profile.endTime ||= profile.startTime + profile.timeDeltas.reduce((sum, delta) => sum + delta, 0);
  return profile;
}
