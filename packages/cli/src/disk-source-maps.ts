import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageOf } from '@capybara-devtools/protocol';
import { AnyMap, originalPositionFor, type TraceMap } from '@jridgewell/trace-mapping';
import { displayPath, MAX_BYTES, ownPackage, type MappedPlace } from './source-maps.js';

// A server's stacks name files of this computer: what its bundler wrote, or its own source. They are mapped through
// the maps next to them. Any program can connect and say anything in a stack, so what is read is kept to scripts, and
// the maps they name, inside the folder the server runs in; whether that folder is to be believed is the caller's say.

const SCRIPT = /\.[cm]?js$/;
const CACHE_SIZE = 100;

interface Loaded {
  /** When the script was written; a bundler writes it again after an edit. */
  changed: number;
  /** Null for a script without a map, which is the source itself. */
  map: Promise<{ map: TraceMap; ignored: Set<string> } | null>;
}

const scripts = new Map<string, Loaded>();

/** Maps frames of a server that runs in `root`. A frame it cannot place at all is undefined. */
export function mapDiskPlaces(frames: ReadonlyArray<{ url: string; line: number; column: number }>, root: string): Promise<Array<MappedPlace | undefined>> {
  return Promise.all(frames.map((frame) => mapOne(frame, root).catch(() => undefined)));
}

async function mapOne(frame: { url: string; line: number; column: number }, root: string): Promise<MappedPlace | undefined> {
  const { line, column } = frame;
  if (frame.url.startsWith('node:')) return { file: frame.url, line, column, ignored: true, package: 'node' };
  const file = frame.url.startsWith('file:') ? fileURLToPath(frame.url) : frame.url;
  if (!isAbsolute(file)) return undefined;
  const own = ownPackage(file);
  if (own || packageOf(file)) return { file, line, column, ignored: true, ...(own && { package: own }) };
  const plain: MappedPlace = { file: shownFrom(root, file), line, column, ignored: false };
  const loaded = (await inside(root, file)) === undefined ? undefined : await load(root, file);
  if (!loaded) return plain;
  const found = originalPositionFor(loaded.map, { line, column: column - 1 });
  // In a bundle, a line with no source is the bundler's own.
  if (found.source === null || found.line === null || found.column === null) return undefined;
  const source = displayPath(found.source, 'no-origin:');
  const sdk = ownPackage(source);
  return { file: shownFrom(root, source), line: found.line, column: found.column + 1, ignored: loaded.ignored.has(found.source), ...(sdk && { package: sdk }) };
}

/** From the folder the server runs in, as its own files are written. */
function shownFrom(root: string, file: string): string {
  if (!isAbsolute(file)) return file;
  const path = relative(root, file);
  return path.startsWith('..') || isAbsolute(path) ? file : path.split(sep).join('/');
}

/** The file itself, links followed, when it is in the folder. */
async function inside(root: string, file: string): Promise<string | undefined> {
  const [folder, real] = await Promise.all([realpath(root), realpath(file)]);
  return real.startsWith(folder.endsWith(sep) ? folder : folder + sep) ? real : undefined;
}

async function load(root: string, script: string): Promise<{ map: TraceMap; ignored: Set<string> } | null | undefined> {
  if (!SCRIPT.test(script)) return null;
  const read = await readText(script, scripts.get(script)?.changed);
  if (read === undefined) return undefined;
  const cached = scripts.get(script);
  if (cached && read.text === undefined) return cached.map;
  const loaded: Loaded = { changed: read.changed, map: mapFor(root, script, read.text ?? '').catch(() => null) };
  scripts.delete(script);
  scripts.set(script, loaded);
  while (scripts.size > CACHE_SIZE) scripts.delete(scripts.keys().next().value!);
  return loaded.map;
}

async function mapFor(root: string, script: string, text: string): Promise<{ map: TraceMap; ignored: Set<string> } | null> {
  const reference = [...text.matchAll(/^\/\/[#@] sourceMappingURL=(\S+)\s*$/gm)].at(-1)?.[1];
  if (!reference) return null;
  let json: string | undefined;
  let from = script;
  if (reference.startsWith('data:')) {
    const comma = reference.indexOf(',');
    const data = reference.slice(comma + 1);
    json = reference.slice(0, comma).includes(';base64') ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
  } else if (!/^[a-z][\w+.-]*:/i.test(reference)) {
    const file = resolve(script, '..', decodeURIComponent(reference));
    const real = await inside(root, file);
    if (real?.endsWith('.map')) {
      // By the name the server has for it, which is what its folder is told from.
      from = file;
      json = (await readText(real))?.text;
    }
  }
  if (json === undefined) return null;
  const map = new AnyMap(json, `file://${from.split(sep).map(encodeURIComponent).join('/')}`);
  return { map, ignored: new Set((map.ignoreList ?? []).map((index) => map.resolvedSources[index]).filter((source) => source !== undefined)) };
}

/** Undefined for what is no file or is too large; without its text when it has not changed since `known`. */
async function readText(file: string, known?: number): Promise<{ changed: number; text?: string } | undefined> {
  const handle = await open(file, 'r');
  try {
    const about = await handle.stat();
    if (!about.isFile() || about.size > MAX_BYTES) return undefined;
    return about.mtimeMs === known ? { changed: about.mtimeMs } : { changed: about.mtimeMs, text: await handle.readFile('utf8') };
  } finally {
    await handle.close();
  }
}
