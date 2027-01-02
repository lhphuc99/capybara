import { PERF_MAX_LOCATE, placeText, placeToLocate, type CodePlace, type PerfScript, type ScriptPosition, type SourcePosition } from '@capybara-devtools/protocol';
import { useEffect, useSyncExternalStore } from 'react';
import { locate } from '../connection';

// Source positions of scripts, asked for when a detail pane shows them and kept for the rest of the visit: the dev
// server's source maps are read once per script. null means it could not be mapped, which is not asked again; when
// asking failed (the server busy or gone), it is asked again a while later.

const found = new Map<string, SourcePosition | null>();
const asking = new Set<string>();
/** When a position whose asking failed may be asked for again. */
const retryAt = new Map<string, number>();
const RETRY_MS = 30_000;
const listeners = new Set<() => void>();
let version = 0;

function keyOf(sessionId: string, script: Pick<PerfScript, 'url' | 'char'>): string {
  return `${sessionId}\n${script.url}\n${script.char}`;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function settle(keys: string[], results: Array<SourcePosition | null> | undefined) {
  keys.forEach((key, index) => {
    asking.delete(key);
    if (results) {
      found.set(key, results[index] ?? null);
      retryAt.delete(key);
    } else {
      retryAt.set(key, Date.now() + RETRY_MS);
    }
  });
  version++;
  for (const listener of listeners) listener();
}

/** Asks the server for the positions not known yet, nor being asked for, nor failed a moment ago. */
function ask(sessionId: string, wanted: Map<string, ScriptPosition>) {
  const keys = [...wanted.keys()].filter((key) => !found.has(key) && !asking.has(key) && !((retryAt.get(key) ?? 0) > Date.now())).slice(0, PERF_MAX_LOCATE);
  if (keys.length === 0) return;
  for (const key of keys) asking.add(key);
  locate(
    sessionId,
    keys.map((key) => wanted.get(key)!),
  ).then(
    (results) => settle(keys, results),
    () => settle(keys, undefined),
  );
}

const answer = (key: string): SourcePosition | null | undefined => {
  if (found.has(key)) return found.get(key)!;
  return retryAt.has(key) ? null : undefined;
};

/** Each script's source file and line once the server has mapped it; undefined while it is being asked for. */
export function useLocations(sessionId: string, scripts: readonly PerfScript[]): (script: PerfScript) => SourcePosition | null | undefined {
  useSyncExternalStore(subscribe, () => version);

  useEffect(() => {
    const wanted = new Map<string, ScriptPosition>();
    for (const script of scripts) {
      if (!script.url || typeof script.char !== 'number' || script.char < 0) continue;
      wanted.set(keyOf(sessionId, script), { url: script.url, offset: script.char });
    }
    ask(sessionId, wanted);
  }, [sessionId, scripts]);

  return (script) => (!script.url || typeof script.char !== 'number' ? null : answer(keyOf(sessionId, script)));
}

/**
 * Where places of the page's code are in its source files: at once for one that is a source file already, else once
 * the server has mapped it (undefined meanwhile, null when it cannot).
 */
export function usePlaces(sessionId: string, places: ReadonlyArray<CodePlace | undefined>): (place: CodePlace | undefined) => SourcePosition | null | undefined {
  const mapped = useMapped(sessionId, places);
  return (place) => {
    const position = mapped(place);
    // A chunk the page took for the app's own can turn out to hold a package: that is no place in the app's code.
    return position && /(?:^|[\\/])node_modules[\\/]/.test(position.file) ? null : position;
  };
}

/** As `usePlaces`, packages' files included: what tells a package's function in a production bundle. */
export function useMapped(sessionId: string, places: ReadonlyArray<CodePlace | undefined>): (place: CodePlace | undefined) => SourcePosition | null | undefined {
  useSyncExternalStore(subscribe, () => version);

  useEffect(() => {
    const wanted = new Map<string, ScriptPosition>();
    for (const place of places) {
      const sought = place && placeToLocate(place);
      if (sought) wanted.set(`${sessionId}\n${sought.key}`, sought.position);
    }
    ask(sessionId, wanted);
  }, [sessionId, places]);

  return (place) => {
    if (!place) return null;
    const sought = placeToLocate(place);
    const position = sought && answer(`${sessionId}\n${sought.key}`);
    // The file is known meanwhile, and when the function in it is not found.
    return 'file' in place ? (position ?? place) : position;
  };
}

/** `src/App.tsx:42:7`; the server already gives the path as people read it. */
export function sourceText(position: SourcePosition): string {
  return placeText(position);
}

/** A path as short as still tells the file: one inside the project as it is, one elsewhere on the computer by its end. */
export function shortFile(file: string): string {
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(file)) return file;
  const parts = file.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : file;
}
