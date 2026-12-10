import type { CodeSiteMappedPayload, CodeSitePayload, SiteFrame } from '@capybara-devtools/protocol';
import { mapPlaces, reachable, type MappedPlace } from './source-maps.js';
import { parseFrame, type Frame } from './stack-frames.js';
import { isBundleUrl, symbolicateFrames, type MetroPlace } from './symbolicate.js';

/** What the server knows of a session that a call site is mapped with. */
export interface SiteContext {
  /** The page's dev server on this computer; missing for other pages and for apps. */
  webOrigin?: string;
  /** `SessionInfo.siteIgnore`, read: files whose frames are not the app's call site. */
  ignore: Array<string | RegExp>;
  /** The folder that holds the app's node_modules, once a frame showed it: absolute paths are shown from there. */
  root?: string;
}

export interface SiteMapper {
  /** What the frames of a new call site map to. Resolves within the time limit, with what is unmapped by then left raw. */
  map(site: CodeSitePayload, context: SiteContext): Promise<CodeSiteMappedPayload>;
}

export interface SiteMapperOptions {
  signal: AbortSignal;
  /** Milliseconds to wait for the dev server or Metro. Default 5 s. */
  timeout?: number;
  /** Least time between two requests to Metro, which a busy app would otherwise send many of. Default 500 ms. */
  metroInterval?: number;
  now?: () => number;
}

/** A frame's place as a mapping source gives it; null when the source could not map it. */
type Place = (MappedPlace & { collapse?: boolean }) | null;

/** Frames of the app's own a mapped site keeps, past the place it names, for an app that logs through a wrapper. */
const APP_FRAMES_KEPT = 3;
/** Frames a mapped site keeps at least, and at most. */
const MIN_FRAMES = 20;
const MAX_FRAMES = 50;
/** Mapped frames, by script URL and place, shared by the sites that have them. */
const FRAME_CACHE_SIZE = 5_000;
/** Dev servers serve new code at the same URL after an edit (Next.js webpack, Metro), so a mapping is kept this long. */
const FRAME_CACHE_MS = 30_000;
const NEXT_FRAMES = '/__nextjs_original-stack-frames';

export function createSiteMapper(options: SiteMapperOptions): SiteMapper {
  const timeout = options.timeout ?? 5_000;
  const metroInterval = options.metroInterval ?? 500;
  const clock = options.now ?? Date.now;
  const cache = new Map<string, { at: number; place: Promise<Place> }>();
  let metroQueue: Array<{ frame: Frame; resolve: (place: Place) => void }> = [];
  let metroScheduled = false;
  let metroLast = -Infinity;

  const sendMetro = () => {
    metroScheduled = false;
    metroLast = clock();
    const batch = metroQueue;
    metroQueue = [];
    const signal = AbortSignal.any([AbortSignal.timeout(timeout), options.signal]);
    void symbolicateFrames(
      batch.map((item) => item.frame),
      signal,
    )
      .catch(() => [] as Array<MetroPlace | undefined>)
      .then((places) => {
        batch.forEach((item, index) => {
          item.resolve(metroPlace(places[index]));
        });
      });
  };
  const viaMetro = (frame: Frame) =>
    new Promise<Place>((resolve) => {
      metroQueue.push({ frame, resolve });
      if (metroScheduled) return;
      metroScheduled = true;
      setTimeout(sendMetro, Math.max(0, metroInterval - (clock() - metroLast)));
    });

  /** Each frame's place, from the cache or the source that maps its kind of script. */
  const placesOf = (frames: Frame[], context: SiteContext): Array<Promise<Place>> => {
    const now = clock();
    const fresh: Array<{ index: number; frame: Frame }> = [];
    const places: Array<Promise<Place> | undefined> = frames.map((frame, index) => {
      const key = `${frame.url}:${frame.line}:${frame.column}`;
      const cached = cache.get(key);
      if (cached && now - cached.at < FRAME_CACHE_MS) return cached.place;
      fresh.push({ index, frame });
      return undefined;
    });
    const settle = (index: number, place: Promise<Place>) => {
      places[index] = place;
      const frame = frames[index]!;
      const key = `${frame.url}:${frame.line}:${frame.column}`;
      cache.delete(key);
      cache.set(key, { at: now, place });
      while (cache.size > FRAME_CACHE_SIZE) cache.delete(cache.keys().next().value!);
    };
    const signal = AbortSignal.any([AbortSignal.timeout(timeout), options.signal]);
    const web: typeof fresh = [];
    const next: typeof fresh = [];
    for (const item of fresh) {
      if (isBundleUrl(item.frame.url)) settle(item.index, viaMetro(item.frame));
      else if (context.webOrigin && item.frame.url.startsWith('webpack-internal:')) next.push(item);
      else if (context.webOrigin) web.push(item);
      else settle(item.index, Promise.resolve(null));
    }
    if (web.length > 0) {
      const mapped = mapPlaces(
        web.map((item) => item.frame),
        context.webOrigin!,
        signal,
      ).catch(() => [] as Array<MappedPlace | undefined>);
      web.forEach((item, i) => {
        settle(item.index, mapped.then((list) => list[i] ?? null));
      });
    }
    if (next.length > 0) {
      const mapped = nextPlaces(
        next.map((item) => item.frame),
        context.webOrigin!,
        signal,
      ).catch(() => [] as Place[]);
      next.forEach((item, i) => {
        settle(item.index, mapped.then((list) => list[i] ?? null));
      });
    }
    return places.map((place) => place ?? Promise.resolve(null));
  };

  return {
    async map(site, context) {
      const frames = site.stack
        .split('\n')
        .map((text, index, lines) => parseFrame(text, lines, index))
        .filter((frame): frame is Frame => frame !== undefined);
      // What is not mapped in time stays raw, so a slow dev server cannot hold the site back for long.
      const late = new Promise<'late'>((resolve) => {
        const timer = setTimeout(() => resolve('late'), timeout + 100);
        timer.unref?.();
      });
      const places = await Promise.all(placesOf(frames, context).map((place) => Promise.race([place, late]).catch(() => null)));
      return mappedSite(
        site.id,
        frames,
        places.map((place) => (place === 'late' ? null : place)),
        context,
      );
    },
  };
}

/** Turns places into the frames of a mapped site and picks its call site. Also learns `context.root`. */
export function mappedSite(id: number, frames: Frame[], places: Place[], context: SiteContext): CodeSiteMappedPayload {
  for (const place of places) {
    if (!context.root && place && isAbsolute(place.file)) context.root = rootOf(place.file);
  }
  const all: SiteFrame[] = frames.map((frame, index) => {
    const place = places[index];
    const resumed = frame.bareAsync || frame.name?.startsWith('async ');
    const name = frame.bareAsync ? undefined : frame.name?.replace(/^async /, '');
    if (!place) return { ...(name && { name }), file: frame.url, line: frame.line, column: frame.column, app: false, raw: true, ...(resumed && { async: true }) };
    const file = shown(place.file, context.root);
    const pkg = place.package ?? packageOf(place.file);
    const app = !place.ignored && !place.collapse && !pkg && !ignoredBy(context.ignore, file, place.file);
    const fnName = place.name && !frame.bareAsync ? place.name : name;
    return { ...(fnName && { name: fnName }), file, line: place.line, column: place.column, app, ...(resumed && { async: true }), ...(pkg && { package: pkg }) };
  });
  return { id, ...pickFrame(all), frames: trimmed(all) };
}

/** The frame a site is shown at: the first of the app's own. Without one, the package the top frame is of. */
export function pickFrame(frames: readonly SiteFrame[]): Pick<CodeSiteMappedPayload, 'at' | 'via'> {
  const at = frames.find((frame) => frame.app);
  if (at) return { at };
  const top = frames.find((frame) => frame.package && !frame.package.startsWith('@capybara-devtools/'));
  return top?.package ? { via: top.package } : {};
}

/** The npm package a file belongs to, from the last `node_modules` in its path. */
export function packageOf(file: string): string | undefined {
  const match = /(?:^|[\\/])node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/@][^\\/]*)/g;
  let last: string | undefined;
  for (const found of file.matchAll(match)) last = found[1];
  return last?.replace('\\', '/');
}

/** `SessionInfo.siteIgnore` as patterns: `/source/flags` is a regular expression, anything else plain text. */
export function siteIgnorePatterns(entries: unknown): Array<string | RegExp> {
  if (!Array.isArray(entries)) return [];
  const patterns: Array<string | RegExp> = [];
  for (const entry of entries.slice(0, 50)) {
    if (typeof entry !== 'string' || entry === '' || entry.length > 200) continue;
    const literal = /^\/(.+)\/([dgimsuvy]*)$/.exec(entry);
    if (!literal) {
      patterns.push(entry);
      continue;
    }
    try {
      patterns.push(new RegExp(literal[1]!, literal[2]!.replace(/[gy]/g, '')));
    } catch {
      // a pattern that does not compile is left out
    }
  }
  return patterns;
}

function ignoredBy(patterns: Array<string | RegExp>, ...files: string[]): boolean {
  return patterns.some((pattern) => files.some((file) => (typeof pattern === 'string' ? file.includes(pattern) : pattern.test(file))));
}

/** The frames a mapped site keeps: enough to show where the app's own frames start and go on. */
function trimmed(frames: SiteFrame[]): SiteFrame[] {
  let seen = 0;
  let end = frames.length;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.app && ++seen === APP_FRAMES_KEPT) {
      end = i + 1;
      break;
    }
  }
  return frames.slice(0, Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, end)));
}

const isAbsolute = (file: string) => file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file);

/** The folder above the first node_modules of an absolute path, with its separator. */
function rootOf(file: string): string | undefined {
  const found = /[\\/]node_modules[\\/]/.exec(file);
  return found ? file.slice(0, found.index + 1) : undefined;
}

/** An absolute path from the app's folder, once known; Metro and Turbopack give absolute paths. */
function shown(file: string, root: string | undefined): string {
  return root && isAbsolute(file) && file.startsWith(root) ? file.slice(root.length) : file;
}

function metroPlace(place: MetroPlace | undefined): Place {
  return place ? { file: place.file, line: place.line, column: place.column, ...(place.name && { name: place.name }), ignored: false, collapse: place.collapse } : null;
}

/**
 * Next.js's webpack dev build runs modules evaluated under `webpack-internal:///` URLs, which only its dev server maps.
 * Next 16 reads 1-based `line1` and `column1`; earlier versions `lineNumber` and `column`.
 */
async function nextPlaces(frames: Frame[], origin: string, signal: AbortSignal): Promise<Place[]> {
  const response = await fetch(`${reachable(origin)}${NEXT_FRAMES}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: frames.map((frame) => ({
        file: frame.url,
        methodName: frame.name ?? '<unknown>',
        arguments: [],
        line1: frame.line,
        column1: frame.column,
        lineNumber: frame.line,
        column: frame.column,
      })),
      isServer: false,
      isEdgeServer: false,
      isAppDirectory: true,
    }),
    signal,
    redirect: 'error',
  });
  if (!response.ok) return [];
  const results = (await response.json()) as unknown;
  if (!Array.isArray(results)) return [];
  return frames.map((_, index) => {
    const result = results[index] as { status?: unknown; value?: { originalStackFrame?: Record<string, unknown> } } | undefined;
    const found = result?.status === 'fulfilled' ? result.value?.originalStackFrame : undefined;
    const file = found?.file;
    const line = found?.line1 ?? found?.lineNumber;
    const column = found?.column1 ?? found?.column;
    if (typeof file !== 'string' || file.startsWith('webpack-internal:') || typeof line !== 'number' || typeof column !== 'number') return null;
    return {
      file: file.replace(/^(?:\.\/|\[project\]\/)/, ''),
      line,
      column,
      ...(typeof found?.methodName === 'string' && found.methodName && { name: found.methodName }),
      ignored: found?.ignored === true,
    };
  });
}
