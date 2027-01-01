import { packageOf, type CoverageFile, type CoverageSummary } from '@capybara-devtools/protocol';
import { decodedMappings } from '@jridgewell/trace-mapping';
import { displayPath, ownPackage, type LoadedScript } from './source-maps.js';

/** `Profiler.takePreciseCoverage`'s view of a script: ranges in UTF-16 units, each inside the one of its function. */
export interface ScriptCoverage {
  url: string;
  functions: Array<{ ranges: Array<{ startOffset: number; endOffset: number; count: number }> }>;
}

export interface StyleCoverage {
  /** What the page calls it: its URL, or the file a dev server put in the page. */
  file: string;
  total: number;
  used: number;
}

/** Start and end of each stretch. */
export type Stretch = [number, number];

/** The stretches of a script that ran, in order. Ranges lie in one another, and the innermost says whether a unit ran. */
export function usedRanges(functions: ScriptCoverage['functions']): Stretch[] {
  const points: Array<{ at: number; end: boolean; length: number; count: number }> = [];
  for (const { ranges } of functions) {
    for (const { startOffset, endOffset, count } of ranges) {
      if (endOffset <= startOffset) continue;
      const length = endOffset - startOffset;
      points.push({ at: startOffset, end: false, length, count }, { at: endOffset, end: true, length, count });
    }
  }
  // Ends before starts; of two that start together the outer first, of two that end together the inner.
  points.sort((a, b) => a.at - b.at || Number(b.end) - Number(a.end) || (a.end ? a.length - b.length : b.length - a.length));
  const counts: number[] = [];
  const used: Stretch[] = [];
  let from = 0;
  for (const { at, end, count } of points) {
    if (at > from && (counts.at(-1) ?? 0) > 0) {
      const last = used.at(-1);
      if (last && last[1] === from) last[1] = at;
      else used.push([from, at]);
    }
    from = at;
    if (end) counts.pop();
    else counts.push(count);
  }
  return used;
}

/** What a script is made of by source file, as its source map has it, with how much of each ran. */
export function coverageBySource(script: ScriptCoverage, loaded: LoadedScript | undefined, origin: string): CoverageFile[] {
  const whole = script.functions.reduce((end, fn) => fn.ranges.reduce((most, range) => Math.max(most, range.endOffset), end), 0);
  const total = Math.min(whole, loaded?.end ?? whole);
  const used = usedRanges(script.functions).flatMap(([from, to]): Stretch[] => (from < total ? [[from, Math.min(to, total)]] : []));
  const sum = used.reduce((bytes, [from, to]) => bytes + to - from, 0);
  const self = (file: string): CoverageFile => named({ file, kind: 'js', total, used: sum });
  if (!loaded) return [self(displayPath(script.url, origin))];
  const sources = loaded.map.resolvedSources.map((source) => displayPath(source, origin));
  // A module of a dev server is its source and what the server put around it.
  if (new Set(sources).size === 1) return [self(sources[0]!)];

  const files = new Map<string, CoverageFile>();
  const add = (source: number | undefined, from: number, to: number, ran: number) => {
    const file = source === undefined ? displayPath(script.url, origin) : sources[source]!;
    let known = files.get(file);
    if (!known) files.set(file, (known = named({ file, kind: 'js', total: 0, used: 0 })));
    known.total += to - from;
    known.used += ran;
  };
  let next = 0;
  /** How much of a stretch ran; stretches come in order. */
  const ranIn = (from: number, to: number) => {
    while (next < used.length && used[next]![1] <= from) next++;
    let ran = 0;
    for (let i = next; i < used.length && used[i]![0] < to; i++) ran += Math.min(to, used[i]![1]) - Math.max(from, used[i]![0]);
    return ran;
  };
  let at = 0;
  let source: number | undefined;
  const upTo = (to: number) => {
    const end = Math.min(to, total);
    if (end > at) add(source, at, end, ranIn(at, end));
    at = Math.max(at, end);
  };
  decodedMappings(loaded.map).forEach((segments, line) => {
    const start = loaded.lines[line];
    if (start === undefined) return;
    for (const segment of segments) {
      upTo(start + segment[0]);
      source = segment.length > 1 ? segment[1] : undefined;
    }
  });
  upTo(total);
  return [...files.values()];
}

function named(file: CoverageFile): CoverageFile {
  // What Vite serves of its own: its client, React's refresh runtime, and a style sheet as a script that puts it in the page.
  const pkg =
    ownPackage(file.file) ??
    packageOf(file.file) ??
    (file.file.includes('virtual:capybara-devtools') ? '@capybara-devtools/web' : /^@(?:vite|react-refresh|id)\b|\.(?:css|s[ac]ss|less|styl)$/.test(file.file) ? 'vite' : undefined);
  return { ...file, ...(pkg && { package: pkg }) };
}

const MAX_SUMMED = 10;

/** One row a file, the most unused first; Capybara's own code in the page is not the page's. */
export function sumCoverage(parts: CoverageFile[]): { summary: CoverageSummary; files: CoverageFile[] } {
  const scripts = parts.filter((part) => part.kind === 'js').map((part) => part.file);
  const files = new Map<string, CoverageFile>();
  for (const part of parts) {
    if (part.total <= 0 || part.package?.startsWith('@capybara-devtools/')) continue;
    // A dev server names a style sheet by its path on disk, and the script it serves it as by the one in the project.
    const file = part.kind === 'css' ? (scripts.find((script) => part.file.endsWith(`/${script}`)) ?? part.file) : part.file;
    const key = `${part.kind} ${file}`;
    const known = files.get(key);
    if (known) {
      known.total += part.total;
      known.used += part.used;
    } else files.set(key, { ...part, file });
  }
  const list = [...files.values()].sort((a, b) => b.total - b.used - (a.total - a.used));
  const of = (kind: CoverageFile['kind']) => list.filter((file) => file.kind === kind).reduce((sum, file) => ({ total: sum.total + file.total, used: sum.used + file.used }), { total: 0, used: 0 });
  return { summary: { js: of('js'), css: of('css'), files: list.slice(0, MAX_SUMMED), count: list.length }, files: list };
}
