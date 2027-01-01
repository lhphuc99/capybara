import type {
  PerfCommitEntry,
  PerfFrameEntry,
  PerfInteractionEntry,
  PerfResourceEntry,
  PerfShiftEntry,
  PerfTimingEntry,
} from './perf-model.js';
import type { SessionModel } from './session-model.js';

// What names a row in each tab, so that one tab, or `capybara mcp`, can point at a row of another.

export type PanelTab = 'logs' | 'network' | 'storage' | 'state' | 'performance';

/** The lists of the Performance tab whose rows are entries the app recorded. */
export type PerfRowList = 'interactions' | 'shifts' | 'frames' | 'resources' | 'timings' | 'renders';

export interface RowRef {
  tab: PanelTab;
  /** A log's or state change's seq, a request's id, a query's key, a performance entry's `perfRowKey`. */
  key: string;
  /** Which list of the tab it is in: a store's id in State, a `PerfRowList` or `timeline` in Performance. */
  list?: string;
}

interface PerfRowEntries {
  interactions: PerfInteractionEntry;
  shifts: PerfShiftEntry;
  frames: PerfFrameEntry;
  resources: PerfResourceEntry;
  timings: PerfTimingEntry;
  renders: PerfCommitEntry;
}

/** Resources and commits come many to an event, so its seq alone does not tell them apart. */
export const perfRowKey: { [L in PerfRowList]: (entry: PerfRowEntries[L]) => string } = {
  interactions: (entry) => String(entry.id),
  shifts: (entry) => String(entry.seq),
  frames: (entry) => String(entry.seq),
  resources: (entry) => `${entry.seq}:${entry.start}:${entry.url}`,
  timings: (entry) => String(entry.seq),
  renders: (entry) => `${entry.seq}:${entry.start}`,
};

/** Whether the session still holds the row: lists drop their oldest entries, and Clear drops them all. */
export function hasRow(model: Pick<SessionModel, 'logs' | 'network' | 'state' | 'perf'>, ref: RowRef): boolean {
  switch (ref.tab) {
    case 'logs':
      return model.logs.some((entry) => String(entry.seq) === ref.key);
    case 'network':
      return model.network.some((entry) => entry.id === ref.key);
    case 'state': {
      const store = ref.list === undefined ? undefined : model.state.stores[ref.list];
      return store !== undefined && (store.entries.has(ref.key) || store.records.some((record) => String(record.seq) === ref.key));
    }
    case 'performance':
      // The timeline is a place to come back to rather than a list of rows.
      return ref.list === 'timeline' || perfRow(model.perf, ref) !== undefined;
    default:
      return false;
  }
}

export type PerfRow = { [L in PerfRowList]: { list: L; entry: PerfRowEntries[L] } }[PerfRowList];

export function perfRow(perf: SessionModel['perf'], ref: RowRef): PerfRow | undefined {
  const find = <L extends PerfRowList>(list: L, entries: readonly PerfRowEntries[L][]) => {
    const entry = entries.find((one) => perfRowKey[list](one) === ref.key);
    return entry && ({ list, entry } as PerfRow);
  };
  switch (ref.list) {
    case 'interactions':
      return find('interactions', perf.interactions);
    case 'shifts':
      return find('shifts', perf.shifts);
    case 'frames':
      return find('frames', perf.frames);
    case 'resources':
      return find('resources', perf.resources);
    case 'timings':
      return find('timings', perf.timings);
    case 'renders':
      return find('renders', perf.commits);
    default:
      return undefined;
  }
}
