import { hasRow, type PanelTab, type RowRef } from '@capybara-devtools/protocol';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import { focusRow } from './listKeys';
import { selectSession, sessionOf } from './store';
import { showToast } from './toast';

// One tab asking another to show a row. The tab asked for is not mounted yet when it is asked, so the request waits
// here until its panel takes it.

export interface Revealed {
  sessionId: string;
  ref: RowRef;
}

/** Steps back that are remembered. */
const MAX_TRAIL = 10;

/** `back`: a return to a row, which is as it was left. */
let wanted: (Revealed & { back?: true }) | undefined;
/** The row a list is to bring into view once it lists it; `still`: it is there already, and only takes focus. */
let sought: { list: string; key: string; still?: true } | undefined;
/** Each jump, the last one last. */
let trail: Array<{ from: Revealed; to: Revealed }> = [];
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

/**
 * Opens the tab of a row with the row selected and in view. `from` is the row the user was on, to come back to, in
 * `fromSession` when that is another: a page leads to its server.
 * False when the session no longer has the row, which a toast says.
 */
export function reveal(sessionId: string, ref: RowRef, from?: RowRef, fromSession = sessionId): boolean {
  const session = sessionOf(sessionId);
  if (!session || (session.loaded && !hasRow(session, ref))) {
    showToast('No longer recorded', 'error');
    return false;
  }
  if (from) trail = [...trail, { from: { sessionId: fromSession, ref: from }, to: { sessionId, ref } }].slice(-MAX_TRAIL);
  selectSession(sessionId);
  wanted = { sessionId, ref };
  emit();
  return true;
}

/** Where the jump that led to this tab came from; `back` returns there. */
export function useBack(tab: PanelTab): { from: Revealed; back(): void } | undefined {
  const last = useSyncExternalStore(subscribe, () => trail.at(-1));
  return last?.to.ref.tab === tab ? { from: last.from, back: () => goBack(tab) } : undefined;
}

/** False when no jump led to this tab. */
export function goBack(tab: PanelTab): boolean {
  const last = trail.at(-1);
  if (last?.to.ref.tab !== tab) return false;
  trail = trail.slice(0, -1);
  if (reveal(last.from.sessionId, last.from.ref)) wanted = { ...wanted!, back: true };
  emit();
  return true;
}

/** The user went elsewhere on their own: there is nothing to go back to, nor a row left to bring into view. */
export function forgetTrail(): void {
  if (trail.length === 0 && !sought) return;
  trail = [];
  sought = undefined;
  emit();
}

/** The tab a row was asked for in, for the app to open. */
export function useWantedTab(open: (tab: PanelTab) => void): void {
  const target = useSyncExternalStore(subscribe, () => wanted);
  const latest = useRef(open);
  useLayoutEffect(() => {
    latest.current = open;
  });
  useEffect(() => {
    if (target) latest.current(target.ref.tab);
  }, [target]);
}

/**
 * Hands a panel the row it was asked to show, once, when it is mounted with the session it is of. `back`: the user
 * returns to it, so the panel still shows it as it was left.
 */
export function useRevealed(tab: PanelTab, sessionId: string, take: (ref: RowRef, back: boolean) => void): void {
  const target = useSyncExternalStore(subscribe, () => wanted);
  const latest = useRef(take);
  useLayoutEffect(() => {
    latest.current = take;
  });
  useEffect(() => {
    if (!target || target.ref.tab !== tab || target.sessionId !== sessionId) return;
    wanted = undefined;
    latest.current(target.ref, target.back === true);
    emit();
  }, [target, tab, sessionId]);
}

/** Asks the list of that name to bring a row into view and give it focus, as soon as it lists it. */
export function seekRow(list: string, key: string | number, still = false): void {
  sought = { list, key: String(key), ...(still && { still: true as const }) };
  emit();
}

/** For a list: `scrollToIndex` of the row sought in it. */
export function useSoughtRow(list: string, listRef: RefObject<HTMLElement | null>, keys: readonly (string | number)[], scrollToIndex: (index: number) => void): void {
  const target = useSyncExternalStore(subscribe, () => (sought?.list === list ? sought : undefined));
  const latest = useRef(scrollToIndex);
  useLayoutEffect(() => {
    latest.current = scrollToIndex;
  });
  useEffect(() => {
    if (!target) return;
    const index = keys.findIndex((key) => String(key) === target.key);
    if (index < 0) return;
    sought = undefined;
    emit();
    if (!target.still) latest.current(index);
    focusRow(listRef, target.key);
  }, [target, keys, listRef]);
}
