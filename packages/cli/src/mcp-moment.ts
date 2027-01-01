import { momentOf, momentText, MOMENT_WINDOW_MS, perfRow, perfRowKey, type MomentAnchor, type MomentItem, type MomentTab, type ServerSession, type SessionMeta, type SessionModel } from '@capybara-devtools/protocol';
import type { Redactor } from './mcp-redact.js';
import { clock, duration, sessionHeader } from './mcp-text.js';

export interface MomentQuery {
  log?: number;
  request?: string;
  change?: number;
  interaction?: number;
  at?: string;
  before?: number;
  after?: number;
  tabs?: MomentTab[];
}

const ANCHORS = ['log', 'request', 'change', 'interaction', 'at'] as const;

/** What `get_moment` answers: everything recorded around one entry or time, each line with the id to read it further by. */
export function momentReply(meta: SessionMeta, model: SessionModel, query: MomentQuery, redact: Redactor, servers: readonly ServerSession[] = []): string {
  const given = ANCHORS.filter((name) => query[name] !== undefined);
  if (given.length !== 1) throw new Error(`Pass one of ${ANCHORS.join(', ')}${given.length > 1 ? `, not ${given.join(' and ')}` : ''}.`);
  const anchor = anchorOf(model, query);
  const moment = momentOf(model, anchor, { before: query.before, after: query.after, tabs: query.tabs, pageUrl: meta.info.url, redact, servers });
  if (!moment) {
    throw new Error('This page never told when its clock began, so its performance entries cannot be placed among the others. Ask around a log, request or state change, or a time.');
  }
  const around = `${clock(moment.at)}${moment.end === undefined ? '' : `, which took ${duration(moment.end - moment.at)}`}`;
  const header = `${sessionHeader(meta)}: what happened from ${duration(moment.at - moment.from)} before to ${duration(moment.to - (moment.end ?? moment.at))} after ${around}.`;
  const others = moment.items.filter((item) => !item.anchor).length;
  if (others === 0) return `${header}\n${momentText(moment, (item) => idOf(model, item))}\nNothing else was recorded then. Pass a longer before or after to look further.`;
  return [
    header,
    'Oldest first. The order does not say what caused what: only [during] (it began while the entry asked about was under way) and [same request] are certain.',
    momentText(moment, (item) => idOf(model, item)),
    'Read one further with get_logs (seq), get_request, get_websocket or get_stream (id), get_state_actions (seq) or get_performance (section: interactions, frames or renders).',
  ].join('\n');
}

function anchorOf(model: SessionModel, query: MomentQuery): MomentAnchor {
  if (query.at !== undefined) return { at: readTime(query.at, model) };
  if (query.log !== undefined) {
    if (!model.logs.some((entry) => entry.seq === query.log)) throw new Error(`There is no log entry #${query.log} in this session. get_logs lists them.`);
    return { tab: 'logs', key: String(query.log) };
  }
  if (query.request !== undefined) {
    if (!model.network.some((entry) => entry.id === query.request)) throw new Error(`There is no request ${query.request} in this session. get_network lists the ids.`);
    return { tab: 'network', key: query.request };
  }
  if (query.change !== undefined) {
    const store = Object.values(model.state.stores).find((view) => view.records.some((record) => record.seq === query.change));
    if (!store) throw new Error(`There is no state change #${query.change} in this session. get_state_actions lists them.`);
    return { tab: 'state', list: store.info.id, key: String(query.change) };
  }
  const interaction = model.perf.interactions.find((entry) => entry.seq === query.interaction);
  if (!interaction) throw new Error(`There is no interaction with seq ${query.interaction} in this session. get_performance with section: interactions lists them.`);
  return { tab: 'performance', list: 'interactions', key: perfRowKey.interactions(interaction) };
}

/** A time as the other tools print it, taken as the last time the clock showed it while the session was recorded. */
function readTime(text: string, model: SessionModel): number {
  const epoch = /^\d{12,}$/.test(text.trim()) ? Number(text) : undefined;
  if (epoch !== undefined) return epoch;
  const parts = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(text.trim());
  if (!parts) throw new Error(`Could not read the time ${JSON.stringify(text)}. Write it as the other tools print it, e.g. 09:41:16.378, or as ms since the epoch.`);
  const newest = Math.max(model.logs.at(-1)?.ts ?? 0, model.network.at(-1)?.ts ?? 0, ...Object.values(model.state.stores).map((store) => store.records.at(-1)?.ts ?? 0));
  const last = newest || Date.now();
  const date = new Date(last);
  date.setHours(Number(parts[1]), Number(parts[2]), Number(parts[3] ?? 0), Number((parts[4] ?? '0').padEnd(3, '0')));
  // Late in a session that ran past midnight, an evening time was yesterday's.
  if (date.getTime() > last + MOMENT_WINDOW_MS) date.setDate(date.getDate() - 1);
  return date.getTime();
}

function idOf(model: SessionModel, { ref, server }: MomentItem): string {
  if (server) return `(${ref.tab === 'logs' ? 'log' : 'id'} ${ref.key} in session ${server})`;
  switch (ref.tab) {
    case 'logs':
      return `(log ${ref.key})`;
    case 'network':
      return `(id ${ref.key})`;
    case 'state':
      // A query has no seq: get_queries reads it by its key, which the line already shows.
      return /^\d+$/.test(ref.key) && !model.state.stores[ref.list ?? '']?.entries.has(ref.key) ? `(change ${ref.key})` : '';
    default: {
      const row = ref.list === 'timeline' ? undefined : perfRow(model.perf, ref);
      return row ? `(${row.list} seq ${row.entry.seq})` : '';
    }
  }
}
