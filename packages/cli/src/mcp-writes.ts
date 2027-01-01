import {
  conditionsLabel,
  FLUTTER_VM_SDK,
  formatBytes,
  PERF_CACHE_NOTE,
  PERF_MAX_CPU_RATE,
  type PerfAction,
  type PerfConditions,
  isFlutterSession,
  readsWithoutSdk,
  sameApp,
  type ClearScope,
  type SessionMeta,
  type StateEntryOp,
  type StateEntrySummary,
  type StorageAdapterInfo,
} from '@capybara-devtools/protocol';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ViewerConnection } from './mcp-connection.js';
import type { StateHistory, StoreEntry } from './mcp-history.js';
import { isCache, listStores, storeTitle } from './mcp-state.js';
import { count, duration, pickSession, sessionHeader } from './mcp-text.js';

/** What the tools that change things share with the ones that read. */
export interface WriteToolContext {
  connection: ViewerConnection;
  run: (produce: () => Promise<string>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  openState: (id: string | undefined) => Promise<{ meta: SessionMeta; history: StateHistory }>;
  currentStores: (meta: SessionMeta, history: StateHistory) => Promise<{ stores: StoreEntry[]; failure?: string }>;
  pickStore: (meta: SessionMeta, stores: StoreEntry[], name: string) => { store: StoreEntry; others: number };
  findEntry: (
    meta: SessionMeta,
    caches: StoreEntry[],
    key: string,
    path: [],
  ) => Promise<{ store: StoreEntry; result: { summary: StateEntrySummary } }>;
}

export const WRITE_INSTRUCTIONS = `Some tools change things: set_storage, remove_storage and clear_storage edit the app's storage, act_on_query refetches, invalidates or resets TanStack Query and SWR entries, reload_app reloads a page or an app that runs the SDK, and clear_session and remove_session clear what Capybara recorded. Use them only when the user asks, e.g. to try the app with a made-up user or a feature flag turned on. set_performance_baseline changes nothing in the app: it keeps what a page measures now, so that get_performance says how each number changed after a fix; take it before changing code that is slow, and after the change reload_app reloads the page to measure it again. set_performance_conditions slows a page read through Chrome down (CPU, network, cache) as a slower phone or connection would, through reloads until it is turned off; get_performance marks what was measured under it. record_performance records such a page (a trace, a CPU profile, coverage, a heap snapshot) when its own measurements do not say which code is slow, unused or leaking.`;

const session = z.string().optional().describe('Session id from list_sessions. Defaults to the newest connected app, one on this computer first.');
const adapter = z.string().describe('Store id from get_storage, e.g. localStorage or async-storage.');
const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
/** A page takes a while to load again, and a React Native app to fetch its bundle. */
const RELOAD_WAIT_MS = 15_000;

const CLEARED: Record<ClearScope | 'all', string> = {
  all: 'the logs, requests, WebSocket messages, state changes and performance entries',
  logs: 'the logs',
  network: 'the requests and WebSocket messages',
  state: 'the state changes',
  perf: 'the performance entries',
};
const KEPT: Record<ClearScope, string> = {
  logs: 'requests, state changes and performance entries stay',
  network: 'WebSocket connections still open stay, so their next messages are recorded; logs, state changes and performance entries stay too',
  state: 'the stores stay, and their current state can still be read',
  perf: 'the Web Vitals of each page load stay',
};

/** Why `reload_app` cannot reload an app, and what to do instead. */
function cannotReload(meta: SessionMeta): string {
  const { sdk } = meta.info;
  if (readsWithoutSdk(meta.info)) {
    const via = sdk.name === FLUTTER_VM_SDK ? 'the Dart VM service' : 'Metro';
    return `${sessionHeader(meta)} is read through ${via}, without the Capybara SDK, so Capybara cannot reload it. Ask the user to reload it.`;
  }
  if (isFlutterSession(meta.info)) return `Capybara cannot reload ${sessionHeader(meta)}, a Flutter app. Ask the user to hot restart it (R in flutter run).`;
  return `${sessionHeader(meta)} runs ${sdk.name} ${sdk.version}, which cannot be reloaded from Capybara. Its latest version can.`;
}

const OPS = ['refetch', 'invalidate', 'reset', 'cancel', 'remove', 'revalidate', 'clear'] as const satisfies readonly StateEntryOp[];
const DONE: Record<StateEntryOp, string> = {
  refetch: 'refetched',
  invalidate: 'invalidated',
  reset: 'reset',
  cancel: 'cancelled',
  remove: 'removed',
  revalidate: 'revalidated',
  clear: 'cleared',
};

export function registerWriteTools(server: McpServer, context: WriteToolContext): void {
  const { connection, run } = context;

  const connectedApp = async (id: string | undefined, consequence: string) => {
    const { sessions } = await connection.listSessions();
    const meta = pickSession(sessions, id);
    if (!meta.connected) throw new Error(`${sessionHeader(meta)} is not connected, so ${consequence}.`);
    return meta;
  };
  const findAdapter = async (meta: SessionMeta, id: string): Promise<StorageAdapterInfo> => {
    const adapters = await connection.stores(meta);
    const found = adapters.find((candidate) => candidate.id === id);
    if (found) return found;
    if (adapters.length === 0) throw new Error(`${sessionHeader(meta)} has no storage Capybara can read.`);
    throw new Error(`${sessionHeader(meta)} has no store ${id}. Its stores: ${adapters.map((candidate) => candidate.id).join(', ')}.`);
  };
  const writable = (store: StorageAdapterInfo) => {
    if (store.readOnly) throw new Error(`${store.label} is read-only.${store.note ? ` ${store.note}` : ''}`);
    return store;
  };
  // A cache's responses and service workers are not written, but one can be removed.
  const removable = (store: StorageAdapterInfo) => (store.removable ? store : writable(store));

  server.registerTool(
    'set_storage',
    {
      title: 'Set a storage key',
      description:
        "Sets a key in the app's storage (localStorage, sessionStorage, cookies, IndexedDB, AsyncStorage, MMKV) to a value, adding the key if it is missing. The value is stored as the text given; for JSON, pass the JSON text. In IndexedDB, values are JSON, keys keep their type as get_storage lists them (n:42, s:abc), and a value holding what JSON cannot (a Date, a Map, binary data) is not written over. The app must be connected.",
      inputSchema: { session, adapter, key: z.string().describe('The key to set.'), value: z.string().describe('The new value, as text.') },
      annotations: changes,
    },
    (args) =>
      run(async () => {
        const meta = await connectedApp(args.session, 'its storage cannot be changed');
        const store = writable(await findAdapter(meta, args.adapter));
        if (store.paged) {
          const existing = await connection.store(meta.info.id, store, 'get', { adapter: store.id, key: args.key });
          if (existing?.readOnly) throw new Error(`${args.key} holds what JSON would change (a Date, a Map, binary data); setting it from here would lose that, so it is not set.`);
        }
        await connection.store(meta.info.id, store, 'set', { adapter: store.id, key: args.key, value: args.value });
        return `${sessionHeader(meta)} · ${store.id}: set ${args.key} (${formatBytes(Buffer.byteLength(args.value))}).`;
      }),
  );

  server.registerTool(
    'remove_storage',
    {
      title: 'Remove a storage key',
      description:
        "Removes one key from the app's storage. From Cache Storage, it removes a cached response, so a service worker that answers from it fetches it again; for a service worker, it unregisters it. The app must be connected.",
      inputSchema: { session, adapter, key: z.string().describe('The key to remove.') },
      annotations: changes,
    },
    (args) =>
      run(async () => {
        const meta = await connectedApp(args.session, 'its storage cannot be changed');
        const store = removable(await findAdapter(meta, args.adapter));
        const existing = await connection.store(meta.info.id, store, 'get', { adapter: store.id, key: args.key });
        if (!existing) return `${sessionHeader(meta)} · ${store.id} has no key ${args.key}; nothing was removed.`;
        await connection.store(meta.info.id, store, 'remove', { adapter: store.id, key: args.key });
        return `${sessionHeader(meta)} · ${store.id}: removed ${args.key}.`;
      }),
  );

  server.registerTool(
    'clear_storage',
    {
      title: 'Clear a store',
      description: "Removes every key of one of the app's stores, e.g. all of localStorage. The app must be connected.",
      inputSchema: { session, adapter },
      annotations: changes,
    },
    (args) =>
      run(async () => {
        const meta = await connectedApp(args.session, 'its storage cannot be changed');
        const store = writable(await findAdapter(meta, args.adapter));
        if (!store.canClear) throw new Error(`${store.label} cannot be cleared; remove_storage removes its keys one at a time.`);
        const keys = await connection.store(meta.info.id, store, 'entries', { adapter: store.id }).then(
          (listing) => listing.total,
          () => undefined,
        );
        await connection.store(meta.info.id, store, 'clear', { adapter: store.id });
        return `${sessionHeader(meta)} · ${store.id}: cleared${keys === undefined ? '' : ` ${count(keys, 'key')}`}.`;
      }),
  );

  server.registerTool(
    'act_on_query',
    {
      title: 'Refetch, invalidate or reset a query',
      description:
        'Runs an action on one TanStack Query or SWR entry, as the buttons of the State tab do. TanStack Query: refetch, invalidate, reset (back to its initial data), cancel (a fetch in flight) or remove (from the cache). SWR: revalidate, clear (drop the cached data) or reset (drop it and fetch again). The app must be connected.',
      inputSchema: {
        session,
        key: z.string().describe('A key from get_queries.'),
        op: z.enum(OPS).describe('What to do with the entry.'),
        store: z.string().optional().describe('The cache, an id or label from get_state; needed only when the key is in more than one.'),
      },
      annotations: { ...changes, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const { meta, history } = await context.openState(args.session);
        if (!meta.connected) throw new Error(`${sessionHeader(meta)} is not connected, so its queries cannot be changed.`);
        const { stores } = await context.currentStores(meta, history);
        let caches: StoreEntry[];
        if (args.store) {
          const { store } = context.pickStore(meta, stores, args.store);
          if (!isCache(store.info)) throw new Error(`${storeTitle(store.info)} is not a TanStack Query or SWR cache.`);
          caches = [store];
        } else {
          caches = listStores(stores).shown.filter((store) => isCache(store.info) && !store.info.disposed);
        }
        if (caches.length === 0) throw new Error(`${sessionHeader(meta)} has no TanStack Query or SWR cache. get_state lists its stores.`);
        const { store, result } = await context.findEntry(meta, caches, args.key, []);
        const { summary } = result;
        // As in the State tab: a mutation only reports what happened.
        if (summary.kind === 'mutation') throw new Error(`${summary.label} is a mutation, which has nothing to ${args.op}.`);
        const ops = store.info.ops ?? [];
        if (!ops.includes(args.op)) {
          throw new Error(`${storeTitle(store.info)} cannot ${args.op} an entry${ops.length > 0 ? `; it can ${ops.join(', ')}` : ''}.`);
        }
        const outcome = await connection.state(meta.info.id, 'act', { store: store.info.id, key: summary.key, op: args.op });
        const where = `${sessionHeader(meta)} · ${storeTitle(store.info)}`;
        return outcome.done ? `${where}: ${DONE[args.op]} ${summary.label}.` : `${where}: ${outcome.note ?? `${args.op} did nothing`}.`;
      }),
  );

  server.registerTool(
    'clear_session',
    {
      title: "Clear a session's records",
      description:
        "Clears what Capybara recorded for an app: everything, as Clear everything in the UI's app menu does, or one tab's part, as that tab's Clear button does: scope logs, network (requests and WebSocket messages; sockets still open stay), state (the state changes; the stores stay) or perf (performance entries; each page load's Web Vitals stay). The app keeps running and what it does next is recorded as before.",
      inputSchema: {
        session,
        scope: z.enum(['all', 'logs', 'network', 'state', 'perf']).optional().describe('all (the default), logs, network, state or perf.'),
      },
      annotations: changes,
    },
    (args) =>
      run(async () => {
        const { server, sessions } = await connection.listSessions();
        const meta = pickSession(sessions, args.session);
        const scope = args.scope === undefined || args.scope === 'all' ? undefined : args.scope;
        // A server that does not know the scope clears everything.
        if ((scope === 'logs' || scope === 'network') && !server.clear?.includes(scope)) {
          throw new Error(
            `The Capybara running (${server.version}) clears logs and requests only together with everything else, and nothing was cleared. ` +
              'Update it to clear one part, or call clear_session without a scope to clear everything recorded for the app.',
          );
        }
        await connection.clear(meta.info.id, scope);
        return `Cleared ${CLEARED[scope ?? 'all']} recorded for ${sessionHeader(meta)}${scope ? `; ${KEPT[scope]}` : ''}.`;
      }),
  );

  server.registerTool(
    'reload_app',
    {
      title: 'Reload the app',
      description:
        "Reloads a web page, or a React Native app that runs the Capybara SDK, as its reload does, and waits for it to connect again: a reload starts a new session, which the other tools then read by default. Use it to measure a page again after a code change (the Web Vitals of get_performance compare with a baseline only after a reload), or to record what a page does as it loads. What the app keeps in memory is lost.",
      inputSchema: { session },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await connectedApp(args.session, 'it cannot be reloaded');
        if (!meta.info.plugins?.includes('app')) throw new Error(cannotReload(meta));
        const started = Date.now();
        const stop = new AbortController();
        // Waits from before the reload is asked for, as the page may be back before the answer is read.
        const next = connection.nextSession(
          (candidate) => candidate.connected && candidate.info.id !== meta.info.id && sameApp(meta, candidate),
          RELOAD_WAIT_MS,
          stop.signal,
        );
        try {
          await connection.app(meta.info.id, 'reload', undefined);
        } catch (error) {
          // The page may go before its answer leaves; its socket closing says the reload has begun.
          if (!(error instanceof Error && /disconnected/.test(error.message))) {
            stop.abort();
            throw error;
          }
        }
        const fresh = await next;
        if (!fresh) return `Asked ${sessionHeader(meta)} to reload, but it has not connected again within ${RELOAD_WAIT_MS / 1000} s.`;
        return `Reloaded ${sessionHeader(meta)}: it connected again after ${duration(Date.now() - started)} as ${sessionHeader(fresh)}, which tools without a session now read.`;
      }),
  );

  server.registerTool(
    'set_performance_conditions',
    {
      title: 'Slow a page down',
      description:
        "Slows down a web page that Capybara reads through Chrome: its CPU, its network (as DevTools' presets), or its cache, in the page and every frame and worker of it, as a slower phone or connection would. It stays through reloads until it is turned off, so reload_app then measures the page load under it; get_performance marks what was measured under it, and compares with a baseline only what was measured the same way. Give only what to change. Only pages opened in Capybara's Chrome (or a Chrome it reads) can be slowed down, and only from this computer.",
      inputSchema: {
        session,
        cpu: z.number().min(1).max(PERF_MAX_CPU_RATE).optional().describe('How many times slower the CPU runs: 1 is full speed, 4 a mid-range phone, 6 a low-end one, 20 the slowest.'),
        network: z.enum(['off', 'fast-4g', 'slow-4g', '3g', 'offline']).optional().describe("A network preset as DevTools has it, or off."),
        disable_cache: z.boolean().optional().describe('Load every resource again, as on a first visit.'),
        reset: z.boolean().optional().describe('Back to full speed: no CPU or network slowdown, the cache on.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await connectedApp(args.session, 'it cannot be slowed down');
        const action: PerfAction = args.reset
          ? { kind: 'reset' }
          : {
              kind: 'conditions',
              ...(args.cpu !== undefined && { cpu: args.cpu }),
              ...(args.network !== undefined && { network: args.network }),
              ...(args.disable_cache !== undefined && { cacheDisabled: args.disable_cache }),
            };
        if (action.kind === 'conditions' && Object.keys(action).length === 1) throw new Error('Give cpu, network or disable_cache to change, or reset.');
        const conditions = await connection.perf<PerfConditions>(meta.info.id, action).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (/(?:cannot|neither) slow this app down/.test(message)) {
            throw new Error(`${sessionHeader(meta)} is not read through Chrome, so Capybara cannot slow it down. Only pages opened in Capybara's Chrome (capybara --chrome <url>, or Open in Chrome in the UI) can be.`);
          }
          throw error;
        });
        const label = conditionsLabel(conditions);
        if (!label) return `${sessionHeader(meta)} runs at full speed now.`;
        return [
          `Capybara slows ${sessionHeader(meta)} down now: ${label}. It stays through reloads until it is turned off (reset).`,
          'Reload the page (reload_app) to measure its load under it; interactions done from now on are measured under it.',
          ...(conditions.cacheDisabled ? [PERF_CACHE_NOTE] : []),
        ].join('\n');
      }),
  );

  server.registerTool(
    'set_performance_baseline',
    {
      title: 'Set the performance baseline',
      description:
        'Keeps what a web page measures now (its Web Vitals and the slowest interaction with each element) as the baseline of its app, so that get_performance afterwards says how each changed. Take it before changing the code, have the same interactions done again after, then read get_performance. It stays through page reloads and clear_session until Capybara restarts. With clear, forgets the baseline.',
      inputSchema: {
        session,
        clear: z.boolean().optional().describe('Forget the baseline instead of taking one.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const { sessions } = await connection.listSessions();
        const meta = pickSession(sessions, args.session);
        const baseline = await connection.takeBaseline(meta.info.id, args.clear === true);
        if (!baseline) return `Forgot the performance baseline of ${sessionHeader(meta)}.`;
        const vitals = Object.entries(baseline.metrics)
          .map(([name, value]) => `${name} ${name === 'CLS' ? value.toFixed(3) : duration(value)}`)
          .join(', ');
        const slowest = baseline.interactions[0];
        return [
          `Took the performance baseline of ${sessionHeader(meta)}: ${vitals || 'no Web Vitals yet'}; ${count(baseline.interactions.length, 'interaction')}${slowest ? `, the slowest ${duration(slowest.duration)}` : ''}${baseline.insights ? `; ${count(baseline.insights.length, 'thing')} to fix (get_performance section insights)` : ''}.`,
          'After the change, have the same interactions done again, then call get_performance: it says how each changed, and section insights lists what is gone since. The Web Vitals compare after the page was reloaded (reload_app does it), since they count everything since it loaded.',
        ].join('\n');
      }),
  );

  server.registerTool(
    'remove_session',
    {
      title: 'Remove a session',
      description: 'Removes a disconnected session and what Capybara recorded for it from the list of apps.',
      inputSchema: { session: z.string().describe('Id of a disconnected session from list_sessions.') },
      annotations: changes,
    },
    (args) =>
      run(async () => {
        const { sessions } = await connection.listSessions();
        const meta = pickSession(sessions, args.session);
        if (meta.connected) {
          throw new Error(`${sessionHeader(meta)} is connected, and only disconnected sessions can be removed. clear_session clears what it recorded.`);
        }
        await connection.remove(meta.info.id);
        return `Removed ${sessionHeader(meta)}.`;
      }),
  );
}
