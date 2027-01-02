import type { HeapAnswer, HeapClass, HeapGrowth, HeapGrowthRow, HeapOverview, HeapPath } from '@capybara-devtools/protocol';
import { HeapFile } from './heap-file.js';

const MAX_CLASSES = 300;
const MAX_PATHS = 5;
/** Objects looked at for them: a leak's are mostly held the same way, which one path tells of all. */
const MAX_TRACED = 200;
/** A path longer than this is cut in its middle. */
const MAX_STEPS = 40;
const MAX_NAME = 80;
/** Another look at a snapshot soon after needs no second reading; they are large, so not for longer. */
const KEEP_MS = 60_000;
/** Nodes gone through before other work of the server gets its turn. */
const TURN = 200_000;

/** What a snapshot comes to: all a later one is compared with, at a thousandth of its size. */
interface Summary {
  classes: Map<string, HeapClass>;
  /** The highest id given to an object by then: V8 numbers them as they come, so later ones have higher. */
  lastId: number;
  /** Objects of each class that get other numbers in every snapshot, as the browser's own and strings do: none tells a new one. */
  unnumbered: Map<string, { count: number; self: number }>;
  size: number;
}

interface Loaded extends Summary {
  heap: HeapFile;
  /** For each node, the edge that leads to it on the shortest way from the page's global object, plus one. */
  from?: { edge: Uint32Array; node: Int32Array };
}

export interface HeapAnalyzer {
  /** `before` and `holders` as in the `heap` action; paths are of files. */
  read(file: string, options?: { before?: string; holders?: string }): Promise<HeapAnswer>;
  forget(file: string): void;
}

export function createHeapAnalyzer(): HeapAnalyzer {
  let kept: { file: string; loaded: Promise<Loaded>; timer: ReturnType<typeof setTimeout> } | undefined;
  const summaries = new Map<string, Summary>();
  const drop = () => {
    clearTimeout(kept?.timer);
    kept = undefined;
  };
  const open = (file: string): Promise<Loaded> => {
    const loaded = kept?.file === file ? kept.loaded : undefined;
    // The one before goes first: two at once take twice the memory.
    drop();
    const next = loaded ?? load(file);
    const timer = setTimeout(drop, KEEP_MS);
    timer.unref?.();
    kept = { file, loaded: next, timer };
    next.then(
      ({ classes, lastId, unnumbered, size }) => summaries.set(file, { classes, lastId, unnumbered, size }),
      () => kept?.loaded === next && drop(),
    );
    return next;
  };
  return {
    forget(file) {
      if (kept?.file === file) drop();
      summaries.delete(file);
    },
    async read(file, { before, holders } = {}) {
      const earlier = before === undefined ? undefined : (summaries.get(before) ?? (await open(before)));
      const was = earlier && { classes: earlier.classes, lastId: earlier.lastId, unnumbered: earlier.unnumbered, size: earlier.size };
      const loaded = await open(file);
      if (holders !== undefined) return { paths: await pathsTo(loaded, holders, was?.lastId) };
      if (was) return { growth: growth(was, loaded) };
      return { overview: overview(loaded) };
    },
  };
}

async function load(file: string): Promise<Loaded> {
  const heap = await HeapFile.read(file);
  const classes = new Map<string, HeapClass>();
  const unnumbered: Summary['unnumbered'] = new Map();
  let lastId = 0;
  let size = 0;
  const { nodes, nodeFields, at, count } = heap;
  for (let i = 0; i < count; i++) {
    if (i % TURN === TURN - 1) await turn();
    const node = i * nodeFields;
    const id = nodes[node + at.id]!;
    const self = nodes[node + at.self]!;
    size += self;
    const name = className(heap, i);
    if (!isNumbered(id) || name === '(string)') tally(unnumbered, name, self);
    else if (id > lastId) lastId = id;
    let known = classes.get(name);
    if (!known) classes.set(name, (known = { name, count: 0, self: 0, ...(isEngine(name) && { engine: true as const }) }));
    known.count++;
    known.self += self;
    if (isDetached(heap, i)) known.detached = (known.detached ?? 0) + 1;
  }
  return { heap, classes, lastId, unnumbered, size };
}

const isNumbered = (id: number) => id % 2 === 1;

function tally(into: Map<string, { count: number; self: number }>, name: string, self: number): void {
  const known = into.get(name);
  if (known) {
    known.count++;
    known.self += self;
  } else into.set(name, { count: 1, self });
}

/** What it is called by: an object by its constructor, the rest by what it is. Never a string's own text. */
function className(heap: HeapFile, index: number): string {
  const node = index * heap.nodeFields;
  const type = heap.nodeTypes[heap.nodes[node + heap.at.type]!] ?? 'unknown';
  if (heap.hermes && (type === 'object' || type === 'native' || type === 'array')) return cut(hermesClass(type, heap.strings[heap.nodes[node + heap.at.name]!] ?? ''));
  if (type === 'object' || type === 'native' || type === 'synthetic') {
    const name = heap.strings[heap.nodes[node + heap.at.name]!] || '(unnamed)';
    // An element is named with its attributes: as a class of objects, by its tag.
    return cut(/^<[\w-]+(?= )/.test(name) ? `${/^<[\w-]+/.exec(name)![0]}>` : name);
  }
  return type === 'concatenated string' || type === 'sliced string' ? '(string)' : `(${type})`;
}

/** What Hermes keeps in its heap for itself, beside the app's objects. */
const HERMES_OWN = /^(?:HiddenClass|DictPropertyMap|Environment|HashMapEntry|PropertyAccessor|FinalizableNativeFunction|NativeFunction|NativeState|Domain|BoxedDouble|DecoratedObject|.*::.*|\(.*)$/;

/**
 * Hermes names an object made by no constructor by its first properties, `JSObject(id, name, price)`, which tells more
 * than `Object`; and its own things like objects of the app.
 */
function hermesClass(type: string, name: string): string {
  if (type !== 'object' || HERMES_OWN.test(name)) return name.startsWith('(') ? name : `(${name})`;
  const shape = /^JSObject\((.*)\)$/.exec(name)?.[1];
  if (shape === 'Dictionary') return 'Object';
  if (shape !== undefined) return `{${shape}}`;
  return name.replace(/^JS(?=Object|Array|Error|Date|RegExp|Map|Set|WeakMap|WeakSet)/, '') || '(unnamed)';
}

/** Told from the page's own by the names V8 and Blink give theirs. */
const isEngine = (name: string) => /^(?:system \/|internal$|JSModuleScript$|\((?!closure\)|string\)))|::/.test(name);

const isDetached = (heap: HeapFile, index: number) => heap.at.detached >= 0 && heap.nodes[index * heap.nodeFields + heap.at.detached] === 2 && !isEngine(className(heap, index));

function overview({ classes, size }: Summary): HeapOverview {
  const list = [...classes.values()].sort((a, b) => b.self - a.self);
  return { classes: list.slice(0, MAX_CLASSES), count: list.length, detached: list.reduce((sum, one) => sum + (one.detached ?? 0), 0), size };
}

function growth(before: Summary, after: Loaded): HeapGrowth {
  const { heap } = after;
  const added = new Map<string, { count: number; self: number }>();
  for (let i = 0; i < heap.count; i++) {
    const node = i * heap.nodeFields;
    const id = heap.nodes[node + heap.at.id]!;
    if (!isNumbered(id) || id <= before.lastId) continue;
    const name = className(heap, i);
    if (name !== '(string)') tally(added, name, heap.nodes[node + heap.at.self]!);
  }
  for (const [name, now] of after.unnumbered) {
    const was = before.unnumbered.get(name);
    const more = now.count - (was?.count ?? 0);
    if (more <= 0) continue;
    const known = added.get(name) ?? { count: 0, self: 0 };
    added.set(name, { count: known.count + more, self: known.self + Math.max(0, now.self - (was?.self ?? 0)) });
  }
  const rows = [...after.classes.values()]
    .map((now): HeapGrowthRow => {
      const was = before.classes.get(now.name);
      const fresh = added.get(now.name);
      return { ...now, before: { count: was?.count ?? 0, self: was?.self ?? 0 }, added: fresh?.count ?? 0, addedSelf: fresh?.self ?? 0 };
    })
    .filter((row) => row.count > row.before.count || row.self > row.before.self)
    .sort((a, b) => b.self - b.before.self - (a.self - a.before.self));
  return { rows: rows.slice(0, MAX_CLASSES), count: rows.length, size: after.size, sizeBefore: before.size };
}

/** The newest objects of a class, as a leak's are, and the shortest way to each. */
async function pathsTo(loaded: Loaded, name: string, after = 0): Promise<HeapPath[]> {
  const { heap } = loaded;
  const { nodes, nodeFields, at, count } = heap;
  const found: Array<{ index: number; id: number }> = [];
  for (let i = 0; i < count; i++) {
    const id = nodes[i * nodeFields + at.id]!;
    if ((after > 0 && isNumbered(id) && id <= after) || (found.length === MAX_TRACED && id <= found.at(-1)!.id) || className(heap, i) !== name) continue;
    const place = found.findIndex((one) => one.id < id);
    found.splice(place < 0 ? found.length : place, 0, { index: i, id });
    if (found.length > MAX_TRACED) found.pop();
  }
  if (found.length === 0) return [];
  loaded.from ??= await ways(heap);
  const { edge: edgeTo, node: nodeBefore } = loaded.from;
  const paths = new Map<string, HeapPath>();
  for (const { index } of found) {
    const steps: HeapPath['steps'] = [];
    for (let i = index, guard = 0; i >= 0 && guard < 10_000; guard++) {
      const way = edgeTo[i]!;
      steps.push({ name: stepName(heap, i, way === 0), ...(way > 0 && { via: edgeName(heap, way - 1) }) });
      if (way === 0) break;
      i = nodeBefore[i]!;
    }
    const shown = readable(steps.reverse());
    const way = shown.map((step) => `${step.via?.replace(/^\[\d+\]$/, '[]')} ${step.name}`).join('\n');
    const known = paths.get(way);
    if (known) known.same = (known.same ?? 0) + 1;
    else if (paths.size < MAX_PATHS) paths.set(way, { self: nodes[index * nodeFields + at.self]!, steps: shown });
  }
  return [...paths.values()];
}

/** Leaves out what the engine has between two objects, and all but the ends of a walk through the page's elements. */
function readable(all: HeapPath['steps']): HeapPath['steps'] {
  const last = all.length - 1;
  const own = all.filter((step, index) => index === last || !isEngine(step.name));
  const out: HeapPath['steps'] = [];
  for (let i = 0; i < own.length; ) {
    let end = i;
    while (end < own.length && isNode(own[end]!.name)) end++;
    if (end - i > 2) out.push(own[i]!, { name: `… ${end - i - 2} more of the page's elements …` }, own[end - 1]!);
    else out.push(...own.slice(i, Math.max(end, i + 1)));
    i = Math.max(end, i + 1);
  }
  const over = out.length - MAX_STEPS;
  if (over > 0) out.splice(MAX_STEPS / 2, over, { name: `… ${over} more …` });
  return out;
}

const isNode = (name: string) => /^<[\w-]|^(?:Text|Comment|HTMLDocument|DocumentFragment|ShadowRoot)$/.test(name);

/**
 * The shortest way to each object, from the page's global object first: what only the engine's own roots lead to comes
 * after, as a way through those tells nothing of the page's code.
 */
async function ways(heap: HeapFile): Promise<{ edge: Uint32Array; node: Int32Array }> {
  const { nodes, nodeFields, edges, edgeFields, at, count, firstEdge } = heap;
  const edge = new Uint32Array(count);
  const node = new Int32Array(count).fill(-1);
  const seen = new Uint8Array(count);
  const queue = new Uint32Array(count);
  const weak = heap.edgeTypes.indexOf('weak');
  const array = heap.nodeTypes.indexOf('array');
  // V8 writes a WeakMap's value as held by its key, which is right, and by the map's table, which is not.
  const pairs = new Set<number>();
  // What the page's SDK remembers says nothing of the page: a way through it is one only where there is no other.
  const ours = new Set<number>();
  const slots = new Set<number>();
  heap.strings.forEach((text, index) => {
    if (/ pair in WeakMap /.test(text)) pairs.add(index);
    // Nor what React Refresh does, which a development build of an app has every component registered with.
    else if (/^__(?:CAPYBARA_|ReactRefresh$)/.test(text)) ours.add(index);
    else if (heap.hermes && /^(?:directProp\d+|propStorage|class|parent|\d+\[(?:key|value)\])$/.test(text)) slots.add(index);
  });
  const named = (type: number) => heap.edgeTypes[type] !== 'element' && heap.edgeTypes[type] !== 'hidden';
  const later: Array<[from: number, edge: number, to: number]> = [];
  let tail = 0;
  let head = 0;
  const begin = (i: number) => {
    if (seen[i]) return;
    seen[i] = 1;
    queue[tail++] = i;
  };
  const reach = (i: number, e: number, to: number) => {
    if (seen[to]) return;
    seen[to] = 1;
    edge[to] = e + 1;
    node[to] = i;
    queue[tail++] = to;
  };
  const run = async () => {
    while (head < tail) {
      if (head % TURN === TURN - 1) await turn();
      const i = queue[head++]!;
      for (let e = firstEdge[i]!; e < firstEdge[i + 1]!; e++) {
        const offset = e * edgeFields;
        const type = edges[offset + at.edgeType]!;
        if (type === weak) continue;
        const to = edges[offset + at.edgeTo]! / nodeFields;
        if (seen[to]) continue;
        if (named(type)) {
          const name = edges[offset + at.edgeName]!;
          if (pairs.has(name) && nodes[i * nodeFields + at.type] === array) continue;
          // Hermes lists an object's properties twice, by where it keeps them and by name; and a WeakMap's values as the
          // map's own.
          if (slots.has(name)) {
            later.push([i, e, to]);
            continue;
          }
          if (ours.has(name)) {
            later.push([i, e, to]);
            continue;
          }
        }
        reach(i, e, to);
      }
    }
  };
  const objectType = heap.nodeTypes.indexOf('object');
  if (heap.hermes) for (const i of hermesGlobals(heap)) begin(i);
  for (let i = 0; i < count; i++) {
    const offset = i * nodeFields;
    if (nodes[offset + at.type] === objectType && /^(?:Window|global)\b/.test(heap.strings[nodes[offset + at.name]!] ?? '')) begin(i);
  }
  await run();
  begin(0);
  await run();
  for (const way of later.splice(0)) reach(...way);
  await run();
  return { edge, node };
}

/** Hermes has no name for the app's global object, which says of itself that it is `globalThis`. */
function hermesGlobals(heap: HeapFile): number[] {
  const { edges, edgeFields, at, count, firstEdge, nodeFields } = heap;
  const self = heap.strings.indexOf('globalThis');
  const property = heap.edgeTypes.indexOf('property');
  const found: number[] = [];
  for (let i = 0; i < count; i++) {
    for (let e = firstEdge[i]!; e < firstEdge[i + 1]!; e++) {
      const offset = e * edgeFields;
      if (edges[offset + at.edgeName] === self && edges[offset + at.edgeType] === property && edges[offset + at.edgeTo]! / nodeFields === i) found.push(i);
    }
  }
  return found;
}

function stepName(heap: HeapFile, index: number, first = false): string {
  const name = className(heap, index);
  if (first && heap.hermes && name === 'Object') return 'globalThis';
  const own = heap.strings[heap.nodes[index * heap.nodeFields + heap.at.name]!] ?? '';
  if (name === '(closure)') return own ? `${cut(own)}()` : '(function)';
  if (/^(?:Window|global)\b.*\/ /.test(name)) return 'window';
  return name.startsWith('<') ? cut(own) : name;
}

function edgeName(heap: HeapFile, index: number): string {
  const offset = index * heap.edgeFields;
  const type = heap.edgeTypes[heap.edges[offset + heap.at.edgeType]!];
  const value = heap.edges[offset + heap.at.edgeName]!;
  if (type === 'element' || type === 'hidden') return `[${value}]`;
  // A variable a function closed over, which Hermes numbers.
  if (heap.hermes && type === 'internal' && /^\d+$/.test(heap.strings[value] ?? '')) return 'a variable';
  if (heap.hermes && /^\d+\[(?:key|value)\]$/.test(heap.strings[value] ?? '')) return 'a WeakMap';
  const name = heap.strings[value] ?? '';
  // `12 / part of key (Foo @1) -> value (Bar @2) pair in WeakMap (table @3)`
  if (/ pair in WeakMap /.test(name)) return 'a WeakMap';
  return name === '<symbol Window#DocumentCachedAccessor>' ? 'document' : cut(name);
}

const cut = (text: string) => (text.length > MAX_NAME ? `${text.slice(0, MAX_NAME)}…` : text);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
