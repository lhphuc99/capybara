import { PERF_MAX_LOCATE, type PerfScript, type SourcePosition } from '@capybara-devtools/protocol';
import { useEffect, useSyncExternalStore } from 'react';
import { locate } from '../../connection';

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

/** Each script's source file and line once the server has mapped it; undefined while it is being asked for. */
export function useLocations(sessionId: string, scripts: readonly PerfScript[]): (script: PerfScript) => SourcePosition | null | undefined {
  useSyncExternalStore(subscribe, () => version);

  useEffect(() => {
    const wanted = new Map<string, PerfScript>();
    for (const script of scripts) {
      if (!script.url || typeof script.char !== 'number' || script.char < 0) continue;
      const key = keyOf(sessionId, script);
      if (!found.has(key) && !asking.has(key) && !((retryAt.get(key) ?? 0) > Date.now())) wanted.set(key, script);
    }
    const keys = [...wanted.keys()].slice(0, PERF_MAX_LOCATE);
    if (keys.length === 0) return;
    for (const key of keys) asking.add(key);
    const positions = keys.map((key) => ({ url: wanted.get(key)!.url!, offset: wanted.get(key)!.char! }));
    locate(sessionId, positions).then(
      (results) => settle(keys, results),
      () => settle(keys, undefined),
    );
  }, [sessionId, scripts]);

  return (script) => {
    if (!script.url || typeof script.char !== 'number') return null;
    const key = keyOf(sessionId, script);
    if (found.has(key)) return found.get(key)!;
    return retryAt.has(key) ? null : undefined;
  };
}

/** `src/App.tsx:42:7`; the server already gives the path as people read it. */
export function sourceText(position: SourcePosition): string {
  return `${position.file}:${position.line}:${position.column}`;
}
