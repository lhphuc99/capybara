import {
  applySessionEvents,
  applyStateEvent,
  clearPerfRecords,
  clearStateRecords,
  emptyPerfSlice,
  emptySessionModel,
  emptyStateSlice,
  sameApp,
  serves,
  type ClearScope,
  type CommandResult,
  type MockBook,
  type NetworkEntry,
  type PerfBaseline,
  type ServerInfo,
  type ServerToViewer,
  type SessionMeta,
  type SessionModel,
  type StateEntrySummary,
  type StateEvent,
  type StateStoreInfo,
} from '@capybara-devtools/protocol';
import { useSyncExternalStore } from 'react';
import { send, type ConnectionStatus } from './connection';
import { forgetSession } from './keep';
import { showToast } from './toast';

export type { LogEntry, NetworkEntry, SocketInfo, SocketMessage } from '@capybara-devtools/protocol';

export interface SessionState extends SessionModel {
  meta: SessionMeta;
  /** History has arrived; until then live events for the session are ignored. */
  loaded: boolean;
}

export interface State {
  status: ConnectionStatus;
  server?: ServerInfo;
  sessions: Record<string, SessionState>;
  selectedId?: string;
  /** The user picked the session on screen, rather than it being the first there was. */
  picked?: boolean;
  /** What each app measured when its performance baseline was taken, by `perfAppKey`. */
  baselines: Record<string, PerfBaseline>;
  /** The mock rules of each app that has some, by `perfAppKey`. */
  mocks: Record<string, MockBook>;
}

let state: State = { status: 'connecting', sessions: {}, baselines: {}, mocks: {} };
const listeners = new Set<() => void>();
let notifyTimer: number | undefined;

function setState(next: State): void {
  state = next;
  if (notifyTimer !== undefined) return;
  // One render per ~frame however many messages arrive. setTimeout rather than
  // requestAnimationFrame so a hidden tab still catches up.
  notifyTimer = window.setTimeout(() => {
    notifyTimer = undefined;
    for (const listener of listeners) listener();
  }, 16);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether this viewer may have the session's source files opened in the editor. */
export function canOpenFiles(state: State, sessionId: string | undefined): boolean {
  if (state.server?.edit !== true || sessionId === undefined) return false;
  // Older servers do not say, and tried every page.
  return state.sessions[sessionId]?.meta.editable ?? true;
}

/** The session as it is now, outside of a render. */
export const sessionOf = (id: string): SessionState | undefined => state.sessions[id];

/** `selector` must return something already in the state (not a new object), or React re-renders forever. */
export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

// ---------------------------------------------------------------------------
// Server messages
// ---------------------------------------------------------------------------

export function setStatus(status: ConnectionStatus): void {
  setState({ ...state, status });
}

export function receive(message: Exclude<ServerToViewer, CommandResult>): void {
  switch (message.t) {
    case 'init': {
      const sessions: Record<string, SessionState> = {};
      for (const meta of message.sessions) sessions[meta.info.id] = emptySession(meta);
      const keep = state.selectedId && sessions[state.selectedId] ? state.selectedId : undefined;
      const selectedId = keep ?? pickDefault(sessions);
      historyParts.clear();
      asked.clear();
      setState({ ...state, picked: keep !== undefined && state.picked === true, server: message.server, sessions, selectedId, baselines: message.baselines ?? {}, mocks: message.mocks ?? {} });
      if (selectedId) requestHistory(selectedId);
      break;
    }
    case 'server':
      setState({ ...state, server: message.server });
      break;
    case 'baseline': {
      const { [message.app]: _previous, ...others } = state.baselines;
      setState({ ...state, baselines: message.baseline ? { ...others, [message.app]: message.baseline } : others });
      break;
    }
    case 'mocks': {
      const { t: _, app, ...book } = message;
      const { [app]: _previous, ...others } = state.mocks;
      setState({ ...state, mocks: book.rules.length > 0 ? { ...others, [app]: book } : others });
      break;
    }
    case 'session': {
      const id = message.session.info.id;
      const existing = state.sessions[id];
      const sessions = {
        ...state.sessions,
        [id]: existing ? { ...existing, meta: message.session } : emptySession(message.session),
      };
      const current = state.selectedId ? sessions[state.selectedId] : undefined;
      let selectedId = state.selectedId;
      // A reloaded app shows up as a new session; follow it when the one on screen went offline.
      if (
        !current ||
        // A server is asked for its page before the page can connect.
        (!state.picked && message.session.connected && current.meta.info.platform === 'node' && serves(current.meta.info, message.session.info)) ||
        (id !== state.selectedId && message.session.connected && !current.meta.connected && sameApp(current.meta, message.session))
      ) {
        selectedId = id;
      }
      setState({ ...state, sessions, selectedId });
      if (selectedId === id && !sessions[id]!.loaded) requestHistory(id);
      break;
    }
    case 'session.removed': {
      const { [message.sessionId]: _removed, ...sessions } = state.sessions;
      forgetSession(message.sessionId);
      const selectedId = state.selectedId === message.sessionId ? pickDefault(sessions) : state.selectedId;
      setState({ ...state, sessions, selectedId });
      if (selectedId && selectedId !== state.selectedId && !sessions[selectedId]!.loaded) requestHistory(selectedId);
      break;
    }
    case 'history': {
      const session = state.sessions[message.sessionId];
      if (!session) break;
      // The first part starts over; the session shows once the last is in.
      const base: SessionState = historyParts.has(message.sessionId)
        ? session
        : { ...session, lastSeq: 0, logs: [], network: [], state: emptyStateSlice(), perf: emptyPerfSlice() };
      if (message.more) historyParts.add(message.sessionId);
      else historyParts.delete(message.sessionId);
      updateSession(applySessionEvents({ ...base, loaded: !message.more }, message.events));
      break;
    }
    case 'events': {
      const session = state.sessions[message.sessionId];
      if (session?.loaded) updateSession(applySessionEvents(session, message.events));
      break;
    }
    case 'cleared': {
      const session = state.sessions[message.sessionId];
      if (!session) break;
      const { scope } = message;
      const all = scope === undefined;
      // lastSeq is kept: the app keeps counting, so later events still apply. Live sockets, EventSources and
      // streamed responses stay, without what came so far, so what arrives next still has a row to land in. A
      // stream keeps its parser, which may be halfway through an event.
      const live = (entry: NetworkEntry) =>
        entry.streaming === true || ((entry.socket !== undefined || entry.initiator === 'eventsource') && (entry.state === 'open' || entry.state === 'pending'));
      const emptied = (entry: NetworkEntry): NetworkEntry => {
        if (entry.socket) return { ...entry, socket: { ...entry.socket, messages: [], dropped: 0, sent: 0, received: 0, bytes: 0 } };
        if (!entry.stream) return entry;
        const { skippedBytes: _bytes, skippedEvents: _events, ...stream } = entry.stream;
        return { ...entry, stream: { ...stream, events: [], dropped: 0, received: 0, bytes: 0 } };
      };
      const network = () => session.network.filter(live).map(emptied);
      updateSession({
        ...session,
        ...((all || scope === 'logs') && { logs: [] }),
        ...((all || scope === 'network') && { network: network() }),
        ...((all || scope === 'state') && { state: clearStateRecords(session.state) }),
        ...((all || scope === 'perf') && { perf: clearPerfRecords(session.perf) }),
      });
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// User actions
// ---------------------------------------------------------------------------

export function selectSession(id: string): void {
  const session = state.sessions[id];
  if (!session || id === state.selectedId) return;
  setState({ ...state, selectedId: id, picked: true });
  if (!session.loaded) requestHistory(id);
}

/** Has a session's history sent without showing it, for what another session shows of it. */
export function loadSession(id: string): void {
  const session = state.sessions[id];
  if (!session || session.loaded || asked.has(id)) return;
  requestHistory(id);
}

/** Sessions whose history came in part and has more to come. */
const historyParts = new Set<string>();
/** Sessions whose history was asked for on this connection. */
const asked = new Set<string>();

/** In parts: in one message, a busy session's history can be more than a string can hold. */
function requestHistory(id: string): void {
  asked.add(id);
  send({ t: 'history', sessionId: id, parts: true });
}

/** Without a scope, clears what every tab shows; the UI always runs on the server it talks to, so it knows them all. */
export function clearSession(id: string, scope?: ClearScope): void {
  sendAction(scope ? { t: 'clear', sessionId: id, scope } : { t: 'clear', sessionId: id });
}

/** Clears the recorded state changes and leaves logs and requests alone. */
export function clearStateTimeline(id: string): void {
  sendAction({ t: 'clear', sessionId: id, scope: 'state' });
}

/** Clears the performance entries; each navigation's Web Vitals stay, since they belong to the page load. */
export function clearPerformance(id: string): void {
  sendAction({ t: 'clear', sessionId: id, scope: 'perf' });
}

export function removeSession(id: string): void {
  sendAction({ t: 'remove', sessionId: id });
}

/** The server does these, so while it is unreachable the button would seem to do nothing. */
function sendAction(message: Parameters<typeof send>[0]): void {
  if (!send(message)) showToast('The Capybara server is offline. Try again once it reconnects.', 'error');
}

/** Adds or updates stores the `stores` command found, e.g. ones the server lost when it restarted. */
export function mergeStateStores(sessionId: string, stores: StateStoreInfo[]): void {
  const session = state.sessions[sessionId];
  if (!session) return;
  const owned = new WeakSet<object>();
  let slice = session.state;
  for (const store of stores) {
    slice = applyStateEvent(slice, { seq: 0, ts: Date.now(), kind: 'state.store', payload: { store } }, owned);
  }
  updateSession({ ...session, state: slice });
}

/** Replaces a store's entries with the list the `entries` command read; `clear` and trimming drop the patches. */
export function loadStateEntries(sessionId: string, store: string, entries: StateEntrySummary[]): void {
  const session = state.sessions[sessionId];
  if (!session) return;
  const event: StateEvent = {
    seq: 0,
    ts: Date.now(),
    kind: 'state.entries',
    payload: { store, upserts: entries, removed: [], reset: true },
  };
  updateSession({ ...session, state: applyStateEvent(session.state, event) });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptySession(meta: SessionMeta): SessionState {
  return { meta, loaded: false, ...emptySessionModel() };
}

function updateSession(session: SessionState): void {
  setState({ ...state, sessions: { ...state.sessions, [session.meta.info.id]: session } });
}

/**
 * The newest app still connected, one on this computer first: any device on the network can connect as an app. And a
 * page before a server, which is the page's other half.
 */
function pickDefault(sessions: Record<string, SessionState>): string | undefined {
  const sorted = Object.values(sessions).sort(
    (a, b) =>
      Number(b.meta.connected) - Number(a.meta.connected) ||
      Number(!b.meta.address) - Number(!a.meta.address) ||
      Number(a.meta.info.platform === 'node') - Number(b.meta.info.platform === 'node') ||
      b.meta.info.startedAt - a.meta.info.startedAt,
  );
  return sorted[0]?.meta.info.id;
}

