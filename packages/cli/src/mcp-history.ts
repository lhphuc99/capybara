import {
  applySessionEvents,
  emptySessionModel,
  type CapybaraEvent,
  type LogEntry,
  type NetworkEntry,
  type SiteInfo,
  type PerfSlice,
  type SessionLimits,
  type SessionModel,
  type StateRecord,
  type StateStoreInfo,
} from '@capybara-devtools/protocol';

/** The server keeps a bounded history already; the UI's own limits would hide part of it. */
const EVERYTHING: SessionLimits = {
  logs: Infinity,
  requests: Infinity,
  socketMessages: Infinity,
  records: Infinity,
  navigations: Infinity,
  interactions: Infinity,
  shifts: Infinity,
  frames: Infinity,
  resources: Infinity,
  timings: Infinity,
  commits: Infinity,
  samples: Infinity,
};

/** Rebuilds all of a session from its events, with the UI's reducer. */
export function readSession(events: CapybaraEvent[]): SessionModel {
  return applySessionEvents(emptySessionModel(), events, EVERYTHING);
}

/** Rebuilds logs, requests and sockets from a session's events, with the UI's reducer, and where they were made. */
export function readEvents(events: CapybaraEvent[]): { logs: LogEntry[]; requests: NetworkEntry[]; sites: Map<number, SiteInfo>; threads: SessionModel['threads'] } {
  const { logs, network, sites, threads } = readSession(events);
  return { logs, requests: network, sites, threads };
}

/** One `state.change`, tagged with its store. */
export type ChangeEntry = StateRecord;

export interface StoreEntry {
  info: StateStoreInfo;
  /** Its changes in the history. */
  changes: number;
  last?: ChangeEntry;
}

export interface StateHistory {
  /** By id, in the order the history first names them. */
  stores: Map<string, StoreEntry>;
  /** Oldest first, across stores. */
  changes: ChangeEntry[];
}

/** Rebuilds the stores and their changes from a session's events, with the UI's reducer. */
export function readStateEvents(events: CapybaraEvent[]): StateHistory {
  const views = Object.values(readSession(events).state.stores);
  return {
    stores: new Map(views.map((view) => [view.info.id, { info: view.info, changes: view.records.length, last: view.records.at(-1) }])),
    changes: views.flatMap((view) => view.records).sort((a, b) => a.seq - b.seq),
  };
}

/** Rebuilds the performance entries from a session's events, with the UI's reducer. */
export function readPerf(events: CapybaraEvent[]): PerfSlice {
  return readSession(events).perf;
}
