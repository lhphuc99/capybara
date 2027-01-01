import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FunctionText, ScriptPosition, SourcePosition } from '@capybara-devtools/protocol';
import { AnyMap, originalPositionFor, sourceContentFor, type TraceMap } from '@jridgewell/trace-mapping';
import { functionNameAt, lineOf } from './function-names.js';
import { formatFrame, parseFrame, type Frame } from './stack-frames.js';

/** Scripts and the source maps they point to are skipped past this size. */
export const MAX_BYTES = 20 * 1024 * 1024;
/** Dev servers serve new code at the same URL after an edit, so a map is kept only this long. */
const CACHE_MS = 30_000;
const CACHE_SIZE = 50;
/**
 * Only script files of the page's own dev server are fetched, since any app connected to Capybara could put a
 * URL in a stack: Vite's modules (`/src/App.tsx`), Next.js chunks (`/_next/static/chunks/…js`) and the like.
 */
const SCRIPT = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;

/** A script's map, with where each of its lines starts, so an offset into it (a long frame's script) finds its line. */
export interface LoadedScript {
  map: TraceMap;
  lines: Uint32Array;
  /** Where its code ends: a dev server puts the whole map after it, several times its size. */
  end: number;
  /** The script as served, to find a function in (`FunctionText`); left out past `MAX_FIND_CHARS`. */
  text?: string;
  /** The sources the map's ignore list names, made once for the map. */
  ignored?: Set<string>;
}

type Loaded = LoadedScript;

/** A frame's place in its source file, as a call site needs it. */
export interface MappedPlace {
  file: string;
  line: number;
  /** 1-based. */
  column: number;
  /** The function's name where Metro or Next.js tell it; web source maps do not. */
  name?: string;
  /** The source map lists the file as not the app's own (`ignoreList`), as Vite does for node_modules. */
  ignored: boolean;
  /** Capybara's own SDK, linked into an example app of this repo rather than installed. */
  package?: string;
}

/** A whole Angular app in one script is a few MB. */
const MAX_FIND_CHARS = 8 * 1024 * 1024;
const MAX_FIND_SCRIPTS = 20;

const maps = new Map<string, { at: number; map: Promise<Loaded | undefined> }>();

/**
 * Web stacks point into what the dev server served: Vite's transformed modules, Next.js chunks. This maps
 * their frames back to the source files through the source maps the dev server gives with them, in place.
 * Frames of other origins, and frames no map covers, stay as they were.
 */
export async function mapWebStacks(stacks: Array<{ stack: string }>, origin: string, signal: AbortSignal): Promise<void> {
  const frames: Frame[] = [];
  const rewritten = stacks.map((error) => {
    const lines = error.stack.split('\n');
    lines.forEach((text, index) => {
      const frame = parseFrame(text, lines, index);
      if (frame && fetchable(frame.url, origin)) frames.push(frame);
    });
    return { error, lines };
  });
  if (frames.length === 0) return;
  await Promise.all(
    frames.map(async (frame) => {
      const loaded = await mapOf(frame.url, origin, signal);
      if (!loaded) return;
      const position = originalPositionFor(loaded.map, { line: frame.line, column: frame.column - 1 });
      if (position.source === null || position.line === null || position.column === null) return;
      frame.lines[frame.index] = formatFrame(frame, displayPath(position.source, origin), position.line, position.column + 1, position.name ?? frame.name);
    }),
  );
  for (const { error, lines } of rewritten) error.stack = lines.join('\n');
}

/** Maps frames into scripts of the page's dev server to their source files; undefined for a frame no map covers. */
export async function mapPlaces(
  frames: ReadonlyArray<{ url: string; line: number; column: number }>,
  origin: string,
  signal: AbortSignal,
): Promise<Array<MappedPlace | undefined>> {
  return Promise.all(
    frames.map(async (frame) => {
      if (!fetchable(frame.url, origin)) return undefined;
      const loaded = await mapOf(frame.url, origin, signal);
      if (!loaded) return undefined;
      const found = originalPositionFor(loaded.map, { line: frame.line, column: frame.column - 1 });
      if (found.source === null || found.line === null || found.column === null) return undefined;
      const file = displayPath(found.source, origin);
      const sdk = ownPackage(file);
      loaded.ignored ??= new Set((loaded.map.ignoreList ?? []).map((index) => loaded.map.resolvedSources[index]).filter((source) => source !== undefined));
      // No name: a map's name at a call is the token there (`log` of console.log, `fetch`), not the function the frame
      // runs in, which the engine's stack already names.
      return {
        file,
        line: found.line,
        column: found.column + 1,
        ignored: loaded.ignored.has(found.source),
        ...(sdk && { package: sdk }),
      };
    }),
  );
}

/**
 * Maps places in scripts of the page's dev server, such as where a long animation frame called in (a UTF-16 offset),
 * to source files, through the same source maps as stacks. A place nothing maps gives null.
 */
export async function mapScriptPositions(positions: readonly ScriptPosition[], origin: string, signal: AbortSignal): Promise<Array<SourcePosition | null>> {
  return Promise.all(
    positions.map(async (position) => {
      if (!position) return null;
      if ('hash' in position) {
        const at = await findFunction(position, origin, signal);
        return at ? sourceAt(at.loaded, at.place, origin) : null;
      }
      if (typeof position.url !== 'string' || !fetchable(position.url, origin)) return null;
      const loaded = await mapOf(position.url, origin, signal);
      if (!loaded) return null;
      const generated = 'offset' in position ? lineAndColumn(loaded.lines, position.offset) : { line: position.line, column: position.column - 1 };
      return generated ? sourceAt(loaded, generated, origin) : null;
    }),
  );
}

function sourceAt(loaded: Loaded, generated: { line: number; column: number }, origin: string): SourcePosition | null {
  if (!Number.isInteger(generated.line) || !Number.isInteger(generated.column) || generated.column < 0) return null;
  const found = originalPositionFor(loaded.map, generated);
  if (found.source === null || found.line === null || found.column === null) return null;
  const file = displayPath(found.source, origin);
  const sdk = ownPackage(file);
  return { file, line: found.line, column: found.column + 1, ...nameAt(loaded.map, found.source, found.line, found.column, found.name), ...(sdk && { package: sdk }) };
}

/** The one place in the scripts where a function has this text. Undefined where none has, or several do. */
async function findFunction(wanted: FunctionText, origin: string, signal: AbortSignal): Promise<{ loaded: Loaded; place: { line: number; column: number } } | undefined> {
  const { scripts, length, hash } = wanted;
  if (!Array.isArray(scripts) || !Number.isInteger(length) || length < 1 || !Array.isArray(hash)) return undefined;
  const urls = scripts.filter((url) => typeof url === 'string' && fetchable(url, origin)).slice(0, MAX_FIND_SCRIPTS);
  const loaded = await Promise.all(urls.map((url) => mapOf(url, origin, signal)));
  let only: { loaded: Loaded; place: { line: number; column: number } } | undefined;
  for (const script of loaded) {
    if (!script?.text) continue;
    for (const offset of offsetsOf(script.text, length, hash)) {
      if (only) return undefined;
      only = { loaded: script, place: lineAndColumn(script.lines, offset)! };
    }
  }
  return only;
}

/** Where a text of this length and these hashes begins (see `FunctionText`), at most two places. */
export function offsetsOf(text: string, length: number, [first, second]: [number, number]): number[] {
  const found: number[] = [];
  if (length > text.length) return found;
  // What the unit that leaves the window still counts for.
  let leavesA = 1;
  let leavesB = 1;
  for (let i = 1; i < length; i++) {
    leavesA = Math.imul(leavesA, 31);
    leavesB = Math.imul(leavesB, 131);
  }
  let a = 0;
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    if (i >= length) {
      const gone = text.charCodeAt(i - length);
      a = (a - Math.imul(gone, leavesA)) | 0;
      b = (b - Math.imul(gone, leavesB)) | 0;
    }
    const code = text.charCodeAt(i);
    a = (Math.imul(a, 31) + code) | 0;
    b = (Math.imul(b, 131) + code) | 0;
    if (i >= length - 1 && a >>> 0 === first && b >>> 0 === second && found.push(i - length + 1) === 2) break;
  }
  return found;
}

/**
 * The original name of the function that starts at a mapped place. The source, when the map carries it, says best:
 * a map's name can be the one of the token before the place, and production maps often have none.
 */
function nameAt(map: TraceMap, file: string, line: number, column: number, mapped: string | null): { name?: string; inlined?: true } {
  const source = sourceContentFor(map, file);
  if (source === null) return mapped ? { name: mapped } : {};
  const read = functionNameAt(source, line, column);
  if (read) return read;
  return mapped && lineOf(source, line)?.startsWith(mapped, column) ? { name: mapped } : {};
}

/** 1-based line and 0-based column of a UTF-16 offset, as source maps count them. */
function lineAndColumn(lines: Uint32Array, offset: unknown): { line: number; column: number } | undefined {
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || lines.length === 0) return undefined;
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lines[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - lines[low]! };
}

function lineStarts(text: string): Uint32Array {
  const starts = [0];
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1);
  return Uint32Array.from(starts);
}

function fetchable(url: string, origin: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && SCRIPT.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** A script of the page's dev server with its map; undefined for any other, and for one without a map. */
export async function scriptOf(url: string, origin: string, signal: AbortSignal): Promise<LoadedScript | undefined> {
  return fetchable(url, origin) ? mapOf(url, origin, signal) : undefined;
}

function mapOf(url: string, origin: string, signal: AbortSignal): Promise<Loaded | undefined> {
  const now = Date.now();
  const cached = maps.get(url);
  if (cached && now - cached.at < CACHE_MS) return cached.map;
  const map = loadMap(url, origin, signal).catch(() => undefined);
  maps.delete(url);
  maps.set(url, { at: now, map });
  // The oldest go first.
  while (maps.size > CACHE_SIZE) maps.delete(maps.keys().next().value!);
  return map;
}

/** Android emulators (and Genymotion) reach this computer's loopback at these addresses. */
export const EMULATOR_HOSTS = ['10.0.2.2', '10.0.3.2'];
const EMULATOR_URL = new RegExp(`^(https?://)(?:${EMULATOR_HOSTS.map((host) => host.replace(/\./g, '\\.')).join('|')})(?=[:/]|$)`);

/**
 * Where this computer finds the dev server of a page. A page in an Android emulator (a WebView, Chrome) is loaded
 * from an alias of this computer's loopback, which leads nowhere from here.
 */
export function reachable(url: string): string {
  return url.replace(EMULATOR_URL, '$1127.0.0.1');
}

async function loadMap(url: string, origin: string, signal: AbortSignal): Promise<Loaded | undefined> {
  const script = await fetchText(reachable(url), signal);
  if (script === undefined) return undefined;
  const reference = [...script.text.matchAll(/\/\/[#@] sourceMappingURL=(\S+)/g)].at(-1)?.[1] ?? script.header;
  if (!reference) return undefined;
  const lines = lineStarts(script.text);
  const comment = Math.max(script.text.lastIndexOf('//# sourceMappingURL='), script.text.lastIndexOf('//@ sourceMappingURL='));
  // One followed by more code is a string of the script's.
  const end = comment >= 0 && !script.text.slice(comment).trimEnd().includes('\n') ? comment : script.text.length;
  const text = script.text.length <= MAX_FIND_CHARS ? script.text : undefined;
  if (reference.startsWith('data:')) return { map: new AnyMap(decodeDataUrl(reference), resolvable(url)), lines, end, text };
  const mapUrl = new URL(reference, url);
  // A map elsewhere would be a request Capybara makes for the page; it stays on the page's dev server.
  if (mapUrl.origin !== origin) return undefined;
  const map = await fetchText(reachable(mapUrl.href), signal);
  return map === undefined ? undefined : { map: new AnyMap(map.text, resolvable(mapUrl.href)), lines, end, text };
}

/**
 * trace-mapping resolves a map's sources against the map's URL, and its resolver does not read an IPv6 host: with
 * `http://[::1]:5173/src/App.tsx` a source came out as `http://[/App.tsx`. The host is swapped for a name it reads;
 * `displayPath` strips the same.
 */
const IPV6_HOST = /^([a-z][a-z\d+.-]*:\/\/)\[[^\]]*\]/i;
const resolvable = (url: string) => url.replace(IPV6_HOST, '$1ipv6.invalid');

async function fetchText(url: string, signal: AbortSignal): Promise<{ text: string; header?: string } | undefined> {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok) return undefined;
  if (Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) return undefined;
  const text = await response.text();
  if (text.length > MAX_BYTES) return undefined;
  return { text, header: response.headers.get('sourcemap') ?? response.headers.get('x-sourcemap') ?? undefined };
}

function decodeDataUrl(url: string): string {
  const comma = url.indexOf(',');
  const meta = url.slice(5, comma);
  const data = url.slice(comma + 1);
  return meta.includes(';base64') ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
}

/**
 * Capybara's own SDK packages, when this server runs from the repo: its example apps link them in, and a dev server
 * then serves them from where they are, not from `node_modules`. Their code is Capybara's, not the app's.
 */
const SDK_PACKAGES = (() => {
  const repo = /^(.*)[\\/]packages[\\/]cli[\\/](?:dist|src)[\\/]?$/.exec(fileURLToPath(new URL('.', import.meta.url)))?.[1];
  return repo ? ['core', 'web', 'protocol', 'react-native', 'node'].map((name) => ({ dir: `${repo}${sep}packages${sep}${name}${sep}`, name: `@capybara-devtools/${name}` })) : [];
})();

export function ownPackage(file: string): string | undefined {
  return SDK_PACKAGES.find((sdk) => file.startsWith(sdk.dir))?.name;
}

/** A source as people read it: `src/App.tsx` on the dev server, a file path, or the project path of a bundler URL. */
export function displayPath(source: string, origin: string): string {
  const base = resolvable(origin);
  // Vite serves a file outside the project, such as a linked package, at `/@fs/` and its absolute path.
  if (source.startsWith(`${base}/@fs/`)) return decodeURIComponent(source.slice(base.length + 4).replace(/[?#].*$/, ''));
  if (source.startsWith(`${base}/`)) return source.slice(base.length + 1).replace(/[?#].*$/, '');
  if (source.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(source).pathname);
    } catch {
      return source;
    }
  }
  const bundler = /^(?:webpack:\/\/[^/]*\/|turbopack:\/\/\/(?:\[project\]\/)?)(?:\.\/)?(.+)$/.exec(source);
  return bundler ? bundler[1]! : source;
}
