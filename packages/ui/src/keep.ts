import { useCallback, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';

// How each tab was left. Switching tabs unmounts a panel, so what it showed is held out here, for as long as this
// page is open.

const kept = new Map<string, unknown>();
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Names what is kept for one session, which goes with it (`forgetSession`); other names last across sessions. */
export const ofSession = (sessionId: string, name: string) => `${sessionId}\n${name}`;

/**
 * `useState` for something a tab should still show when the user comes back to it. Under another name, as for another
 * session, it is another value.
 */
export function useKept<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [first] = useState(initial);
  const read = () => (kept.has(name) ? (kept.get(name) as T) : first);
  const value = useSyncExternalStore(subscribe, read);
  const set = useCallback(
    (next: SetStateAction<T>) => {
      const current = kept.has(name) ? (kept.get(name) as T) : first;
      const value = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
      if (Object.is(value, current)) return;
      kept.set(name, value);
      emit();
    },
    [name, first],
  );
  return [value, set];
}

/** Read and written without rendering, for what changes as often as a list scrolls. */
export const keptPlace = <T>(name: string) => kept.get(name) as T | undefined;
export const keepPlace = (name: string, place: unknown) => void kept.set(name, place);

export function forgetSession(sessionId: string): void {
  const prefix = ofSession(sessionId, '');
  for (const name of [...kept.keys()]) if (name.startsWith(prefix)) kept.delete(name);
}

/** For tests, which share this module. */
export function forgetAll(): void {
  kept.clear();
}
