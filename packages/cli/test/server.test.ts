import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { isLocalConnection } from '../src/security.js';
import { createServer, lanAddresses, reachableAddresses, type CapybaraServer, type ServerOptions } from '../src/server.js';

let server: CapybaraServer | undefined;
let port = 0;
const sockets: WebSocket[] = [];

async function start(options: Partial<ServerOptions> = {}) {
  server = createServer({ port: 0, host: '127.0.0.1', version: 'test', commandTimeout: 300, ...options });
  ({ port } = await server.start());
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await server?.close();
  server = undefined;
});

function connect(path: string, headers: Record<string, string> = {}, { host = '127.0.0.1', ...options }: WebSocket.ClientOptions & { host?: string } = {}) {
  const ws = new WebSocket(`ws://${host}:${port}${path}`, { headers, ...options });
  sockets.push(ws);
  const messages: any[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
  const next = async (predicate: (message: any) => boolean): Promise<any> => {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const found = messages.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`Timed out; got ${JSON.stringify(messages)}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const send = (message: unknown) => ws.send(JSON.stringify(message));
  return { ws, messages, opened, next, send };
}

const viewer = () => connect('/viewer', { origin: `http://127.0.0.1:${port}` });

const lan = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

/** Status and body of a plain HTTP request for the UI, `options` as for `http.get`. */
function get(options: http.RequestOptions = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/', ...options }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

const statusOf = async (options?: http.RequestOptions) => (await get(options)).status;
const bodyOf = async (options?: http.RequestOptions) => (await get(options)).body;

const session = (id = 'app-1') => ({
  id,
  appName: 'Shop',
  platform: 'ios',
  sdk: { name: 'test', version: '0' },
  startedAt: 1,
});

const log = (seq: number) => ({ seq, ts: seq, kind: 'log', payload: { level: 'log', source: 'console', args: [`#${seq}`] } });

const stateStore = (seq: number, id = 'redux:1', info: Record<string, unknown> = {}) => ({
  seq,
  ts: seq,
  kind: 'state.store',
  payload: { store: { id, library: 'redux', label: 'Store', via: 'shim', actions: true, ...info } },
});

const stateChange = (seq: number) => ({
  seq,
  ts: seq,
  kind: 'state.change',
  payload: { store: 'redux:1', rev: seq, cause: 'action', action: { type: 'tick' }, ops: [] },
});

const stateEntries = (seq: number) => ({ seq, ts: seq, kind: 'state.entries', payload: { store: 'swr:1', upserts: [], removed: [] } });

const request = (seq: number) => ({
  seq,
  ts: seq,
  kind: 'network.request',
  payload: { id: `r${seq}`, initiator: 'fetch', method: 'GET', url: `http://api.test/${seq}`, headers: {} },
});

/** An event of a WebSocket; `ws.connect`, `ws.open`, `ws.message` and `ws.close` need only these fields here. */
const socketEvent = (seq: number, kind: string, id: string, payload: Record<string, unknown> = {}) => ({ seq, ts: seq, kind, payload: { id, ...payload } });

async function connectApp(id = 'app-1') {
  const app = connect('/client');
  await app.opened;
  app.send({ t: 'hello', protocol: 1, session: session(id) });
  const welcome = await app.next((m) => m.t === 'welcome');
  return { app, welcome };
}

/** The server stores events before passing them on, so once the viewer has them, history has them too. */
async function deliver(app: ReturnType<typeof connect>, ui: ReturnType<typeof connect>, events: { seq: number }[]) {
  app.send({ t: 'events', events });
  const last = events.at(-1)!.seq;
  await ui.next((m) => m.t === 'events' && m.events.at(-1).seq === last);
}

async function load(sessionId = 'app-1') {
  const late = viewer();
  await late.opened;
  const { sessions } = await late.next((m) => m.t === 'init');
  late.send({ t: 'history', sessionId });
  const { events } = await late.next((m) => m.t === 'history');
  return { meta: sessions.find((s: any) => s.info.id === sessionId), events };
}

describe('event relay', () => {
  it('gives a session the time it connected when the app sends no start time', async () => {
    await start();
    const app = connect('/client');
    await app.opened;
    const { startedAt: _, ...withoutStart } = session();
    app.send({ t: 'hello', protocol: 1, session: withoutStart });
    await app.next((m) => m.t === 'welcome');
    const { meta } = await load();
    expect(meta.info.startedAt).toBeGreaterThan(Date.now() - 5_000);
  });

  it('streams app events to viewers and serves history to late viewers', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    expect(await ui.next((m) => m.t === 'init')).toMatchObject({ server: { version: 'test', port }, sessions: [] });

    const { app, welcome } = await connectApp();
    expect(welcome).toEqual({ t: 'welcome', lastSeq: 0 });
    expect(await ui.next((m) => m.t === 'session')).toMatchObject({ session: { info: { id: 'app-1' }, connected: true } });

    app.send({ t: 'events', events: [log(1), log(2)] });
    expect((await ui.next((m) => m.t === 'events')).events.map((e: any) => e.seq)).toEqual([1, 2]);

    const late = viewer();
    await late.opened;
    expect(await late.next((m) => m.t === 'init')).toMatchObject({ sessions: [{ eventCount: 2, connected: true }] });
    late.send({ t: 'history', sessionId: 'app-1' });
    expect((await late.next((m) => m.t === 'history')).events).toHaveLength(2);
  });

  it('sends a long history in parts to viewers that ask, and in one message to the others', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const body = 'x'.repeat(128 * 1024);
    const responses = Array.from({ length: 40 }, (_, i) => ({
      seq: i + 1,
      ts: i + 1,
      kind: 'network.response',
      payload: { id: `r${i + 1}`, status: 200, headers: {}, body: { kind: 'text', text: body }, duration: 1 },
    }));
    await deliver(app, ui, responses);
    const histories = () => ui.messages.filter((m) => m.t === 'history');

    ui.send({ t: 'history', sessionId: 'app-1', parts: true });
    await ui.next((m) => m.t === 'history' && !m.more);
    const parts = histories();
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.more)).toEqual([...parts.slice(1).map(() => true), undefined]);
    expect(parts.flatMap((part) => part.events).map((e: any) => e.seq)).toEqual(responses.map((e) => e.seq));

    // Viewers before 0.5.1 do not ask, and would keep only the first part.
    ui.send({ t: 'history', sessionId: 'app-1' });
    const whole = await ui.next((m) => m.t === 'history' && m.events.length === responses.length);
    expect(whole.more).toBeUndefined();
  });

  it('tells a reconnecting app where to resume and drops replayed events', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const first = await connectApp();
    first.app.send({ t: 'events', events: [log(1), log(2), log(3)] });
    await ui.next((m) => m.t === 'events');
    first.app.ws.close();
    await ui.next((m) => m.t === 'session' && m.session.connected === false);

    const second = await connectApp();
    expect(second.welcome).toEqual({ t: 'welcome', lastSeq: 3 });
    second.app.send({ t: 'events', events: [log(2), log(3), log(4)] });
    const batches = await (async () => {
      await ui.next((m) => m.t === 'events' && m.events.some((e: any) => e.seq === 4));
      return ui.messages.filter((m) => m.t === 'events');
    })();
    expect(batches.at(-1).events.map((e: any) => e.seq)).toEqual([4]);
  });

  it('rejects apps that speak another protocol version', async () => {
    await start();
    const app = connect('/client');
    await app.opened;
    app.send({ t: 'hello', protocol: 99, session: session() });
    expect(await app.next((m) => m.t === 'reject')).toMatchObject({ reason: expect.stringContaining('99') });
  });

  it('clears events and removes disconnected sessions on request', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    app.send({ t: 'events', events: [log(1)] });
    await ui.next((m) => m.t === 'events');

    ui.send({ t: 'clear', sessionId: 'app-1' });
    await ui.next((m) => m.t === 'cleared');
    ui.send({ t: 'history', sessionId: 'app-1' });
    expect((await ui.next((m) => m.t === 'history')).events).toEqual([]);

    app.ws.close();
    await ui.next((m) => m.t === 'session' && !m.session.connected);
    ui.send({ t: 'remove', sessionId: 'app-1' });
    expect(await ui.next((m) => m.t === 'session.removed')).toEqual({ t: 'session.removed', sessionId: 'app-1' });
  });

  it('clears the logs or the requests on their own, and keeps the sockets still open', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    expect((await ui.next((m) => m.t === 'init')).server.clear).toEqual(['logs', 'network', 'state', 'perf']);
    const { app } = await connectApp();
    const open = [socketEvent(3, 'ws.connect', 's1', { url: 'ws://api.test/live' }), socketEvent(4, 'ws.open', 's1', { duration: 1 })];
    await deliver(app, ui, [
      log(1),
      request(2),
      ...open,
      socketEvent(5, 'ws.message', 's1', { direction: 'received', data: { kind: 'text', text: 'hi' } }),
      socketEvent(6, 'ws.connect', 's2', { url: 'ws://api.test/done' }),
      socketEvent(7, 'ws.close', 's2', { code: 1000, reason: '', wasClean: true, duration: 2 }),
      stateChange(8),
      log(9),
    ]);

    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'logs' });
    expect(await ui.next((m) => m.t === 'cleared')).toEqual({ t: 'cleared', sessionId: 'app-1', scope: 'logs' });
    expect((await load()).events.map((e: any) => e.seq)).toEqual([2, 3, 4, 5, 6, 7, 8]);

    ui.messages.length = 0;
    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'network' });
    await ui.next((m) => m.t === 'cleared' && m.scope === 'network');
    expect((await load()).events).toEqual([...open, stateChange(8)]);

    // Messages of the socket still open land in its row, for this viewer and those that load the history later.
    await deliver(app, ui, [socketEvent(10, 'ws.message', 's1', { direction: 'received', data: { kind: 'text', text: 'again' } }), log(11)]);
    ui.messages.length = 0;
    ui.send({ t: 'clear', sessionId: 'app-1' });
    await ui.next((m) => m.t === 'cleared' && m.scope === undefined);
    expect((await load()).events).toEqual(open);

    // As documented for servers that do not know a scope.
    await deliver(app, ui, [log(12)]);
    ui.messages.length = 0;
    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'storage' });
    expect(await ui.next((m) => m.t === 'cleared' && m.scope === undefined)).toEqual({ t: 'cleared', sessionId: 'app-1' });
    expect((await load()).events).toEqual(open);
  });

  it('keeps messages and parts of streams in a ring of their own, which a network clear empties but for what is still open', async () => {
    await start({ maxEventsPerSession: 7, maxMessageEvents: 4 });
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const chunk = (seq: number, id: string) => socketEvent(seq, 'network.chunk', id, { text: `data: ${seq}\n\n`, size: 12 });
    const streamOpen = [
      socketEvent(2, 'network.request', 'r1', { initiator: 'fetch', method: 'POST', url: 'https://api.test/chat', headers: {} }),
      socketEvent(3, 'network.response', 'r1', { status: 200, headers: {}, duration: 9, streaming: true }),
    ];
    const sourceOpen = [socketEvent(4, 'sse.connect', 'e1', { url: 'https://api.test/updates' }), socketEvent(5, 'sse.open', 'e1', { duration: 3 })];
    await deliver(app, ui, [
      log(1),
      ...streamOpen,
      ...sourceOpen,
      ...[6, 7, 8, 9, 10, 11].map((seq) => chunk(seq, 'r1')),
      socketEvent(12, 'sse.events', 'e1', { events: [{ event: 'message', data: 'x', lastEventId: '', at: 12 }] }),
      socketEvent(13, 'sse.connect', 'e2', { url: 'https://api.test/gone' }),
      socketEvent(14, 'sse.error', 'e2', { readyState: 2 }),
    ]);
    // Six parts and an EventSource's events did not push the log out of a ring of seven; the newest four of them stay.
    const history = await load();
    expect(history.events.map((e: any) => e.seq)).toEqual([1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14]);
    expect(history.meta.eventCount).toBe(11);

    ui.messages.length = 0;
    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'network' });
    await ui.next((m) => m.t === 'cleared' && m.scope === 'network');
    expect((await load()).events).toEqual([log(1), ...streamOpen, ...sourceOpen]);

    // Once the stream ends and the EventSource closes, the next clear leaves nothing of them.
    await deliver(app, ui, [
      socketEvent(15, 'network.response', 'r1', { status: 200, headers: {}, duration: 9, body: { kind: 'stream', summary: 'Event stream' } }),
      socketEvent(16, 'sse.close', 'e1'),
    ]);
    ui.messages.length = 0;
    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'network' });
    await ui.next((m) => m.t === 'cleared' && m.scope === 'network');
    expect((await load()).events).toEqual([log(1)]);
  });
});

describe('call sites', () => {
  const site = (seq: number, id: number, stack = `    at save (https://shop.example.test/app.js:${id}:1)`) => ({ seq, ts: seq, kind: 'code.site', payload: { id, stack } });
  const named = (seq: number, id: number) => ({ ...log(seq), payload: { ...log(seq).payload, site: id } });
  const kinds = (events: any[]) => events.map((event) => (event.kind.startsWith('code.site') ? `${event.kind} ${event.payload.id}` : event.kind));

  it("passes a site's events on at once, then what the site maps to, which the history keeps through a clear", async () => {
    // A page on this computer, served by a dev server with a map for its module.
    const map = { version: 3, sources: ['App.tsx'], names: [], mappings: ';AAWI' };
    const dev = http.createServer((req, res) => {
      if (req.url !== '/src/App.tsx') return void res.writeHead(404).end();
      res.writeHead(200).end(`a();\nb();\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`);
    });
    await new Promise<void>((resolve) => dev.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(dev.address() as AddressInfo).port}`;
    try {
      await start();
      const ui = viewer();
      await ui.opened;
      const app = connect('/client');
      await app.opened;
      app.send({ t: 'hello', protocol: 1, session: { ...session(), platform: 'web', url: `${origin}/` } });
      await app.next((m) => m.t === 'welcome');
      app.send({ t: 'events', events: [site(1, 1, `    at save (${origin}/src/App.tsx:2:1)`), named(2, 1)] });
      const first = await ui.next((m) => m.t === 'events');
      expect(kinds(first.events)).toEqual(['code.site 1', 'log']);
      const mapped = await ui.next((m) => m.t === 'events' && m.events[0].kind === 'code.site.mapped');
      expect(mapped.events[0].payload.at).toMatchObject({ file: 'src/App.tsx', line: 12, column: 5, name: 'save', app: true });
      ui.send({ t: 'clear', sessionId: 'app-1' });
      await ui.next((m) => m.t === 'cleared');
      expect(kinds((await load()).events)).toEqual(['code.site 1', 'code.site.mapped 1']);
    } finally {
      await new Promise((resolve) => dev.close(resolve));
    }
  });

  it('maps only on the server: an app cannot send what a site maps to', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const forged = { seq: 2, ts: 2, kind: 'code.site.mapped', payload: { id: 1, at: { file: '/etc/passwd', line: 1, column: 1, app: true }, frames: [] } };
    await deliver(app, ui, [site(1, 1), forged, log(3)]);
    await ui.next((m) => m.t === 'events' && m.events[0].kind === 'code.site.mapped');
    const { events } = await load();
    expect(kinds(events)).toEqual(['code.site 1', 'log', 'code.site.mapped 1']);
    expect(events[2].payload.at).toBeUndefined();
  });

  it('keeps 2,000 sites, dropping the one named longest ago', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const sites = Array.from({ length: 2_000 }, (_, i) => site(i + 1, i + 1));
    // Site 1 is named again just before the 2,001st comes, so site 2 is the stalest then.
    await deliver(app, ui, [...sites, named(2_001, 1), site(2_002, 2_001)]);
    await ui.next((m) => m.t === 'events' && m.events.some((event: any) => event.kind === 'code.site.mapped' && event.payload.id === 2_001));
    const history = (await load()).events;
    const ids = (kind: string) => new Set(history.filter((event: any) => event.kind === kind).map((event: any) => event.payload.id));
    const defined = ids('code.site');
    expect(defined.size).toBe(2_000);
    expect([defined.has(1), defined.has(2), defined.has(2_001)]).toEqual([true, false, true]);
    // What the kept sites map to is kept with them; the dropped one's mapping is not.
    expect(ids('code.site.mapped')).toEqual(defined);
  });
});

describe('taking over', () => {
  it('keeps what another server recorded, and lets its apps carry on in their sessions', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [log(1), stateStore(2), stateChange(3), log(4)]);
    const before = await load();
    const recorded = server!.recorded();
    await server!.close();

    await start({ sessions: recorded });
    const after = await load();
    expect(after.meta).toMatchObject({ info: { id: 'app-1' }, connected: false, eventCount: 4 });
    expect(after.events).toEqual(before.events);

    const next = viewer();
    await next.opened;
    const again = await connectApp();
    expect(again.welcome).toEqual({ t: 'welcome', lastSeq: 4 });
    // The SDK sends again what it holds after that seq; anything older would be a duplicate.
    again.app.send({ t: 'events', events: [log(4), log(5)] });
    expect((await next.next((m) => m.t === 'events')).events.map((e: any) => e.seq)).toEqual([5]);
  });
});

describe('state events', () => {
  it('keeps them apart, so busy stores never push logs out', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    // 5000 logs and 3000 changes, interleaved, after the store registered.
    const sent = [stateStore(1), ...Array.from({ length: 8_000 }, (_, i) => (i % 8 < 5 ? log(i + 2) : stateChange(i + 2)))];
    await deliver(app, ui, sent);

    const { meta, events } = await load();
    const changes = sent.filter((e) => e.kind === 'state.change');
    const kept = [...sent.filter((e) => e.kind !== 'state.change'), ...changes.slice(-2_000)].map((e) => e.seq);
    expect(events.filter((e: any) => e.kind === 'log')).toHaveLength(5_000);
    expect(events[0]).toEqual(stateStore(1));
    expect(events.map((e: any) => e.seq)).toEqual(kept.sort((a, b) => a - b));
    expect(meta.eventCount).toBe(7_001);
  });

  it('keeps only the latest registration of each store', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [stateStore(1, 'redux:1'), stateStore(2, 'redux:2'), stateStore(3, 'redux:1', { disposed: true })]);
    expect((await load()).events).toEqual([stateStore(2, 'redux:2'), stateStore(3, 'redux:1', { disposed: true })]);
  });

  it('keeps 200 stores, forgetting the longest disposed first', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const ids = async () => (await load()).events.map((e: any) => e.payload.store.id);
    const live = Array.from({ length: 200 }, (_, i) => stateStore(i + 1, `redux:${i}`));
    // Disposed in the opposite order to how they registered.
    const disposed = [stateStore(201, 'redux:5', { disposed: true }), stateStore(202, 'redux:0', { disposed: true })];

    await deliver(app, ui, [...live, ...disposed, stateStore(203, 'redux:200')]);
    let kept = await ids();
    expect(kept).toHaveLength(200);
    expect(kept).toContain('redux:0');
    expect(kept).not.toContain('redux:5');

    // Then the other disposed store, then the live one updated longest ago.
    await deliver(app, ui, [stateStore(204, 'redux:201'), stateStore(205, 'redux:202')]);
    kept = await ids();
    expect(kept).toHaveLength(200);
    expect(kept).not.toContain('redux:0');
    expect(kept[0]).toBe('redux:2');
  });

  it('keeps as many as maxStateEvents says, apart from other events', async () => {
    await start({ maxStateEvents: 2 });
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [stateChange(1), stateEntries(2), log(3), stateChange(4)]);
    expect((await load()).events.map((e: any) => e.seq)).toEqual([2, 3, 4]);
  });

  it('clears the timeline but keeps the registered stores', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [stateStore(1), stateChange(2), stateEntries(3), log(4)]);

    ui.send({ t: 'clear', sessionId: 'app-1' });
    await ui.next((m) => m.t === 'cleared');
    expect((await load()).events).toEqual([stateStore(1)]);

    await deliver(app, ui, [stateChange(5), stateStore(6, 'redux:1', { disposed: true })]);
    expect((await load()).events).toEqual([stateChange(5), stateStore(6, 'redux:1', { disposed: true })]);
  });

  it('clears only the state timeline when the State tab asks', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [stateStore(1), stateChange(2), log(3), stateEntries(4)]);

    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'state' });
    expect(await ui.next((m) => m.t === 'cleared')).toEqual({ t: 'cleared', sessionId: 'app-1', scope: 'state' });
    expect((await load()).events).toEqual([stateStore(1), log(3)]);
  });
});

describe('commands', () => {
  it('routes a command to the app and the result back to the asking viewer', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();

    ui.send({ t: 'command', id: 'v1', sessionId: 'app-1', plugin: 'storage', method: 'list' });
    const command = await app.next((m) => m.t === 'command');
    expect(command).toMatchObject({ plugin: 'storage', method: 'list' });
    expect(command.id).not.toBe('v1');

    app.send({ t: 'result', id: command.id, ok: true, result: [{ id: 'localStorage' }] });
    expect(await ui.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'v1', ok: true, result: [{ id: 'localStorage' }] });
  });

  it('fails fast for disconnected apps and times out silent ones', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    ui.send({ t: 'command', id: 'v1', sessionId: 'nobody', plugin: 'storage', method: 'list' });
    expect(await ui.next((m) => m.id === 'v1')).toMatchObject({ ok: false, error: 'The app is not connected' });

    await connectApp();
    ui.send({ t: 'command', id: 'v2', sessionId: 'app-1', plugin: 'storage', method: 'list' });
    expect(await ui.next((m) => m.id === 'v2')).toMatchObject({ ok: false, error: 'The app did not answer in time' });
  });
});

describe('diagnosing failed requests', () => {
  it('checks a web request from this machine, and refuses sessions without a page', async () => {
    const api = http.createServer((_req, res) => res.writeHead(401).end());
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/me`;
    const failed = (seq: number) => [
      { seq, ts: seq, kind: 'network.request', payload: { id: 'r1', initiator: 'fetch', method: 'GET', url, headers: {} } },
      { seq: seq + 1, ts: seq, kind: 'network.error', payload: { id: 'r1', message: 'Failed to fetch', duration: 3, cause: 'cross-origin', credentials: true } },
    ];
    try {
      await start();
      const ui = viewer();
      await ui.opened;
      const page = connect('/client');
      await page.opened;
      page.send({ t: 'hello', protocol: 1, session: { ...session('web-1'), platform: 'web', url: 'http://localhost:6868/home' } });
      await page.next((m) => m.t === 'welcome');
      // A page served from this computer has a dev server that opens its files; an app on a phone does not.
      expect(await ui.next((m) => m.t === 'session' && m.session.info.id === 'web-1')).toMatchObject({ session: { editable: true } });
      page.send({ t: 'events', events: failed(1) });
      await ui.next((m) => m.t === 'events' && m.sessionId === 'web-1');

      ui.send({ t: 'diagnose', id: 'd1', sessionId: 'web-1', requestId: 'r1' });
      const reply = await ui.next((m) => m.id === 'd1');
      expect(reply).toMatchObject({ ok: true, result: { verdict: 'cors', sent: [`GET ${url} (without cookies)`] } });
      expect(reply.result.summary).toContain('has no Access-Control-Allow-Origin header');
      ui.send({ t: 'diagnose', id: 'd2', sessionId: 'web-1', requestId: 'gone' });
      expect(await ui.next((m) => m.id === 'd2')).toMatchObject({ ok: false, error: 'This request is no longer in the session' });

      const { app } = await connectApp('rn-1');
      expect(await ui.next((m) => m.t === 'session' && m.session.info.id === 'rn-1')).toMatchObject({ session: { editable: false } });
      app.send({ t: 'events', events: failed(1) });
      await ui.next((m) => m.t === 'events' && m.sessionId === 'rn-1');
      ui.send({ t: 'diagnose', id: 'd3', sessionId: 'rn-1', requestId: 'r1' });
      expect((await ui.next((m) => m.id === 'd3')).error).toContain('CORS applies only in browsers');
    } finally {
      await new Promise((resolve) => api.close(resolve));
    }
  });

  it('still finds a request after thousands of state events', async () => {
    const api = http.createServer((_req, res) => res.writeHead(401).end());
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/me`;
    try {
      await start();
      const ui = viewer();
      await ui.opened;
      const page = connect('/client');
      await page.opened;
      page.send({ t: 'hello', protocol: 1, session: { ...session('web-1'), platform: 'web', url: 'http://localhost:6868/home' } });
      await page.next((m) => m.t === 'welcome');
      const request = { seq: 1, ts: 1, kind: 'network.request', payload: { id: 'r1', initiator: 'fetch', method: 'GET', url, headers: {} } };
      await deliver(page, ui, [request, ...Array.from({ length: 5_000 }, (_, i) => stateChange(i + 2))]);

      ui.send({ t: 'diagnose', id: 'd1', sessionId: 'web-1', requestId: 'r1' });
      expect(await ui.next((m) => m.id === 'd1')).toMatchObject({ ok: true, result: { verdict: 'cors' } });
    } finally {
      await new Promise((resolve) => api.close(resolve));
    }
  });
});

describe('hints', () => {
  const unreadable = "Expo Go on Android (Pixel 9) can't be read through Metro: its JavaScript engine does not support debugging.";

  it('shows each hint in the UI once, and passes it on', async () => {
    const printed: string[] = [];
    await start({ onHint: (hint) => printed.push(hint) });
    const before = viewer();
    await before.opened;
    server!.hint(unreadable);
    server!.hint(unreadable);
    expect((await before.next((m) => m.t === 'server')).server.hints).toEqual([unreadable]);
    expect(printed).toEqual([unreadable]);

    // A UI opened later gets them with the rest of the server info.
    const after = viewer();
    expect((await after.next((m) => m.t === 'init')).server.hints).toEqual([unreadable]);
  });

  it('keeps the newest ten', async () => {
    await start();
    for (let i = 1; i <= 12; i++) server!.hint(`Hint ${i}`);
    const ui = viewer();
    expect((await ui.next((m) => m.t === 'init')).server.hints).toEqual(Array.from({ length: 10 }, (_, i) => `Hint ${i + 3}`));
  });
});

describe('stopping', () => {
  it('answers a viewer on this computer, after what it is still being sent, before it stops', async () => {
    let stopping: Promise<void> | undefined;
    await start({
      onStop: () => {
        stopping = server!.close();
      },
    });
    const ui = viewer();
    expect((await ui.next((m) => m.t === 'init')).server.stop).toBe(true);
    const { app } = await connectApp();
    const body = 'x'.repeat(128 * 1024);
    const responses = Array.from({ length: 128 }, (_, i) => ({
      seq: i + 1,
      ts: i + 1,
      kind: 'network.response',
      payload: { id: `r${i + 1}`, status: 200, headers: {}, body: { kind: 'text', text: body }, duration: 1 },
    }));
    await deliver(app, ui, responses);
    const closed = new Promise<void>((resolve) => ui.ws.once('close', () => resolve()));
    // 16 MB is more than the socket buffers of both ends hold, so it is still being sent when the stop comes.
    ui.send({ t: 'history', sessionId: 'app-1' });
    ui.send({ t: 'stop', id: 's1' });
    await closed;
    expect(ui.messages.at(-2).events).toHaveLength(responses.length);
    expect(ui.messages.at(-1)).toEqual({ t: 'result', id: 's1', ok: true });
    await stopping;
  });

  it('tells viewers of a server without onStop, as in the desktop app, to quit the app', async () => {
    await start();
    const ui = viewer();
    expect((await ui.next((m) => m.t === 'init')).server.stop).toBe(false);
    ui.send({ t: 'stop', id: 's1' });
    expect(await ui.next((m) => m.t === 'result')).toEqual({
      t: 'result',
      id: 's1',
      ok: false,
      error: 'This Capybara is the desktop app: quit it from its menu',
    });
  });

  it.skipIf(!lan)('stops only for this computer, even with remote UI', async () => {
    const stops: number[] = [];
    await start({ remoteUi: true, onStop: () => stops.push(1) });
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    expect((await device.next((m) => m.t === 'init')).server.stop).toBe(false);
    device.send({ t: 'stop', id: 'd1' });
    expect(await device.next((m) => m.t === 'result')).toEqual({
      t: 'result',
      id: 'd1',
      ok: false,
      error: 'Only the computer Capybara runs on can stop it',
    });
    expect(stops).toEqual([]);
  });
});

describe('in the background', () => {
  it('tells viewers on this computer where it writes its output', async () => {
    await start({ log: '/tmp/capybara-x/capybara.log' });
    const ui = viewer();
    expect((await ui.next((m) => m.t === 'init')).server.log).toBe('/tmp/capybara-x/capybara.log');
  });

  it.skipIf(!lan)('keeps it from other devices, even with remote UI', async () => {
    await start({ remoteUi: true, log: '/tmp/capybara-x/capybara.log' });
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    expect((await device.next((m) => m.t === 'init')).server.log).toBeUndefined();
  });
});

describe('access control', () => {
  it('refuses viewer sockets from other origins', async () => {
    await start();
    await expect(connect('/viewer', { origin: 'http://evil.test' }).opened).rejects.toThrow('HTTP 403');
    await expect(connect('/viewer').opened).rejects.toThrow('HTTP 403');
  });

  it('refuses DNS-rebound hosts even when origin and host agree', async () => {
    await start();
    const forged = connect('/viewer', { Host: `evil.test:${port}`, origin: `http://evil.test:${port}` });
    await expect(forged.opened).rejects.toThrow('HTTP 403');
  });

  it('accepts extra origins passed on the command line', async () => {
    await start({ allowedOrigins: ['http://localhost:5174'] });
    await expect(connect('/viewer', { origin: 'http://localhost:5174' }).opened).resolves.toBeUndefined();
  });

  it('refuses plain HTTP requests addressed to other hosts, with a page that says what to open instead', async () => {
    await start();
    expect(await statusOf({ headers: { host: 'evil.test' } })).toBe(403);
    // Such as this computer's own name on the network.
    const page = await get({ headers: { host: `devbox.local:${port}` } });
    expect(page.status).toBe(403);
    expect(page.body).toContain('Open Capybara at localhost or an IP address');
    expect(page.body).toContain(`<a href="http://localhost:${port}">`);
  });

  // Another device, as the server sees it: a peer at this machine's LAN address, on loopback.
  it.skipIf(!lan)('shows the UI and what apps sent only to this machine, while apps connect from anywhere', async () => {
    const hints: string[] = [];
    await start({ onHint: (hint) => hints.push(hint) });
    const ui = viewer();
    await ui.opened;
    const elsewhere = { localAddress: lan };
    await expect(connect('/viewer', { origin: `http://127.0.0.1:${port}` }, elsewhere).opened).rejects.toThrow('HTTP 403');
    expect(await statusOf(elsewhere)).toBe(403);
    await expect(connect('/client', {}, elsewhere).opened).resolves.toBeUndefined();
    expect(await statusOf()).toBe(200);

    // The device is told how to get in, and the terminal and the UI once which device was turned away.
    expect(await bodyOf(elsewhere)).toContain('--remote-ui');
    expect(hints).toEqual([expect.stringContaining(`${lan} was turned away`)]);
    expect(hints[0]).toContain('--remote-ui');
    expect(hints[0]).toContain('Let Other Devices Open the UI');
    expect((await ui.next((m) => m.t === 'server')).server.hints).toEqual(hints);
  });

  it.skipIf(!lan)('says which apps connect from another device', async () => {
    await start();
    const phone = connect('/client', {}, { localAddress: lan });
    await phone.opened;
    phone.send({ t: 'hello', protocol: 1, session: session('phone') });
    await phone.next((m) => m.t === 'welcome');
    await connectApp('simulator');
    expect((await load('phone')).meta.address).toBe(lan);
    expect((await load('simulator')).meta).not.toHaveProperty('address');
  });

  it('takes a server that announces itself again as the same session, with nothing recorded twice', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const node = connect('/client');
    await node.opened;
    const hello = (serves: string[]) => node.send({ t: 'hello', protocol: 1, session: { ...session(), platform: 'node', serves } });
    hello(['http://localhost:3000']);
    await node.next((m) => m.t === 'welcome');
    await deliver(node, ui, [log(1), log(2)]);
    hello(['http://localhost:3000', 'http://127.0.0.1:3000']);
    await node.next((m) => m.t === 'welcome' && m.lastSeq === 2);
    await deliver(node, ui, [log(2), log(3)]);
    const { meta, events } = await load();
    expect(meta.connected).toBe(true);
    expect(meta.info.serves).toHaveLength(2);
    expect(events).toHaveLength(3);
  });

  it.each([
    ['the server itself', {}, {}, true],
    ['a web page that says it is a server', { origin: 'http://evil.example' }, {}, false],
    ...(lan ? ([['another device', {}, { localAddress: lan }, false]] as const) : []),
  ] as const)('reads the files a server’s stacks name for %s: %#', async (_who, headers, from, reads) => {
    const app = mkdtempSync(join(tmpdir(), 'capybara-server-'));
    try {
      writeFileSync(join(app, 'a.js'), 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
      writeFileSync(join(app, 'a.js.map'), JSON.stringify({ version: 3, sources: ['src/a.ts'], names: [], mappings: ';AAEA' }));
      const stack = `Error: no\n    at read (${join(app, 'a.js')}:2:3)`;
      await start();
      const ui = viewer();
      await ui.opened;
      const node = connect('/client', headers, from);
      await node.opened;
      node.send({ t: 'hello', protocol: 1, session: { ...session(), platform: 'node', root: app, serves: ['http://localhost:3000'], opensFiles: true } });
      await node.next((m) => m.t === 'welcome');
      node.send({ t: 'events', events: [{ seq: 1, ts: 1, kind: 'code.site', payload: { id: 1, stack: `    at save (${join(app, 'a.js')}:2:3)` } }, { ...log(2), payload: { level: 'error', source: 'console', args: [{ $t: 'error', name: 'Error', message: 'no', stack }] } }] });
      const mapped = await ui.next((m) => m.t === 'events' && m.events.some((event: any) => event.kind === 'code.site.mapped'));
      const at = mapped.events.find((event: any) => event.kind === 'code.site.mapped').payload.at;
      const { meta, events } = await load();
      const error = events.find((event: any) => event.kind === 'log').payload.args[0].stack;
      if (reads) {
        expect(at).toMatchObject({ file: 'src/a.ts', line: 3, name: 'save' });
        expect(error).toBe('Error: no\n    at read (src/a.ts:3:1)');
      } else {
        expect(at).toBeUndefined();
        expect(error).toBe(stack);
      }
      expect(meta.editable).toBe(reads);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it.skipIf(!lan)('lets other devices open the UI with remoteUi', async () => {
    await start({ remoteUi: true });
    const elsewhere = { localAddress: lan };
    await expect(connect('/viewer', { origin: `http://127.0.0.1:${port}` }, elsewhere).opened).resolves.toBeUndefined();
    expect(await statusOf(elsewhere)).toBe(200);
  });

  it.skipIf(!lan)('takes the address of a Flutter app only from this machine, even with remote UI', async () => {
    await start({ remoteUi: true });
    const attached: string[] = [];
    server!.setFlutterAttach(async (uri) => {
      attached.push(uri);
      return { appName: 'shop' };
    });
    const mine = viewer();
    await mine.opened;
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    await device.opened;
    expect((await mine.next((m) => m.t === 'init')).server.flutter).toEqual({ attach: true });
    expect((await device.next((m) => m.t === 'init')).server.flutter).toEqual({ attach: false });

    device.send({ t: 'attach', id: 'd1', uri: 'http://127.0.0.1:50300/abc=/' });
    expect(await device.next((m) => m.t === 'result')).toEqual({
      t: 'result',
      id: 'd1',
      ok: false,
      error: 'Only the computer Capybara runs on can add Flutter apps',
    });
    mine.send({ t: 'attach', id: 'm1', uri: 'http://127.0.0.1:50300/abc=/' });
    expect(await mine.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'm1', ok: true, result: { appName: 'shop' } });
    expect(attached).toEqual(['http://127.0.0.1:50300/abc=/']);
  });

  it.skipIf(!lan)('lets other devices watch a page but only this machine slow it down, even with remote UI', async () => {
    await start({ remoteUi: true });
    const asked: unknown[] = [];
    server!.setPerfControl('page-1', {
      act: async (action) => {
        asked.push(action);
        return action.kind === 'monitor' ? { until: 1 } : { cpu: 4, since: 1 };
      },
    });
    const mine = viewer();
    await mine.opened;
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    await device.opened;
    device.send({ t: 'perf', id: 'd1', sessionId: 'page-1', action: { kind: 'conditions', cpu: 4 } });
    expect(await device.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'd1', ok: false, error: 'Only the computer Capybara runs on can slow a page down or record it' });
    device.send({ t: 'perf', id: 'd2', sessionId: 'page-1', action: { kind: 'monitor', ttl: 15_000 } });
    expect(await device.next((m) => m.t === 'result' && m.id === 'd2')).toEqual({ t: 'result', id: 'd2', ok: true, result: { until: 1 } });
    mine.send({ t: 'perf', id: 'm1', sessionId: 'page-1', action: { kind: 'conditions', cpu: 4 } });
    expect(await mine.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'm1', ok: true, result: { cpu: 4, since: 1 } });
    expect(asked).toEqual([{ kind: 'monitor', ttl: 15_000 }, { kind: 'conditions', cpu: 4 }]);
    // A session Capybara reads no page of, and one whose page went.
    mine.send({ t: 'perf', id: 'm2', sessionId: 'app-1', action: { kind: 'reset' } });
    expect(await mine.next((m) => m.t === 'result' && m.id === 'm2')).toMatchObject({ ok: false, error: 'The app is not connected' });
    server!.setPerfControl('page-1', undefined);
    mine.send({ t: 'perf', id: 'm3', sessionId: 'page-1', action: { kind: 'reset' } });
    expect(await mine.next((m) => m.t === 'result' && m.id === 'm3')).toMatchObject({ ok: false });
  });

  it.skipIf(!lan)('lets other devices in and out as remote UI is turned on and off while running', async () => {
    await start();
    const elsewhere = { localAddress: lan };
    const ui = viewer();
    await ui.opened;
    expect(await statusOf(elsewhere)).toBe(403);
    server!.setRemoteUi(true);
    // The device turned away before made the server send a hint already.
    await ui.next((m) => m.t === 'server' && m.server.remoteUi);
    expect(await statusOf(elsewhere)).toBe(200);
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, elsewhere);
    await device.opened;
    const closed = new Promise<number>((resolve) => device.ws.once('close', (code) => resolve(code)));
    server!.setRemoteUi(false);
    // The device is let go; this machine's viewer stays and hears of the change.
    expect(await closed).toBe(1008);
    await vi.waitFor(() => expect(ui.messages.filter((m) => m.t === 'server').at(-1).server.remoteUi).toBe(false));
    expect(await statusOf(elsewhere)).toBe(403);
  });

  it.skipIf(!lan)('opens the UI at its LAN address on this machine', async () => {
    await start({ host: lan });
    await expect(connect('/viewer', { origin: `http://${lan}:${port}` }, { host: lan }).opened).resolves.toBeUndefined();
  });

  it('tells local connections from others, IPv4 peers of a dual-stack server included', () => {
    expect(isLocalConnection({ remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' })).toBe(true);
    expect(isLocalConnection({ remoteAddress: '::ffff:127.0.0.1', localAddress: '::ffff:127.0.0.1' })).toBe(true);
    expect(isLocalConnection({ remoteAddress: '::1', localAddress: '::1' })).toBe(true);
    expect(isLocalConnection({ remoteAddress: '::ffff:192.168.1.5', localAddress: '::ffff:192.168.1.5' })).toBe(true);
    expect(isLocalConnection({ remoteAddress: '::ffff:192.168.1.7', localAddress: '::ffff:192.168.1.5' })).toBe(false);
    expect(isLocalConnection({ remoteAddress: undefined, localAddress: undefined })).toBe(false);
  });
});

describe('addresses for phones', () => {
  it('lists none when the server listens on loopback only', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    expect((await ui.next((m) => m.t === 'init')).server).toMatchObject({ addresses: [], remoteUi: false });
    expect(reachableAddresses('::1')).toEqual([]);
  });

  it('tells the UI whether other devices may open it, so it offers a QR code or the flag', async () => {
    await start({ remoteUi: true });
    const ui = viewer();
    await ui.opened;
    expect((await ui.next((m) => m.t === 'init')).server.remoteUi).toBe(true);
  });

  it('lists the LAN addresses on all interfaces, or the one address it listens on', () => {
    expect(reachableAddresses('::')).toEqual(lanAddresses());
    expect(reachableAddresses('0.0.0.0')).toEqual(lanAddresses());
    expect(reachableAddresses('192.168.1.5')).toEqual(['192.168.1.5']);
  });
});

describe('static UI', () => {
  it('serves files, falls back to index.html for routes, and blocks traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capybara-ui-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>UI</title>');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');
    try {
      await start({ uiDir: dir });
      const base = `http://127.0.0.1:${port}`;
      const index = await fetch(`${base}/`);
      expect(index.headers.get('content-type')).toContain('text/html');
      expect(await index.text()).toContain('<title>UI</title>');

      const script = await fetch(`${base}/assets/app.js`);
      expect(script.headers.get('cache-control')).toContain('immutable');
      expect(await script.text()).toBe('console.log(1)');

      expect(await (await fetch(`${base}/sessions/abc`)).text()).toContain('<title>UI</title>');
      expect((await fetch(`${base}/missing.js`)).status).toBe(404);
      // Plain `..` segments are normalized away by URL parsing; encoded slashes survive until decoding.
      expect((await fetch(`${base}/..%2f..%2fetc%2fpasswd`)).status).toBe(403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const perfEvent = (seq: number, kind: string, payload: Record<string, unknown>) => ({ seq, ts: seq, kind, payload });
const interactionAt = (seq: number) =>
  perfEvent(seq, 'perf.interaction', { id: seq, type: 'click', start: seq, duration: 48, inputDelay: 1, processing: 40, presentation: 7 });
function kindsOf(events: Array<{ kind: string }>) {
  const counts: Record<string, number> = {};
  for (const event of events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
  return counts;
}

describe('performance events', () => {
  it('keeps them apart from logs, and pins what each source measures and each navigation\'s Web Vitals', async () => {
    await start({ maxEventsPerSession: 50, maxPerfEvents: 30, maxPerfSamples: 5 });
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [
      perfEvent(1, 'perf.env', { source: 'sdk', build: 'development' }),
      perfEvent(2, 'perf.navigation', { id: 7, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      perfEvent(3, 'perf.metric', { name: 'LCP', value: 300, rating: 'good', id: 'a', navigation: 7 }),
      ...Array.from({ length: 100 }, (_, i) => (i % 2 ? log(i + 4) : interactionAt(i + 4))),
      perfEvent(104, 'perf.metric', { name: 'LCP', value: 280, rating: 'good', id: 'a', navigation: 7 }),
      ...Array.from({ length: 8 }, (_, i) => perfEvent(105 + i, 'perf.samples', { source: 'page', samples: [{ t: i, values: { domNodes: i } }] })),
    ]);

    const { meta, events } = await load();
    expect(kindsOf(events)).toEqual({ log: 50, 'perf.interaction': 30, 'perf.samples': 5, 'perf.env': 1, 'perf.navigation': 1, 'perf.metric': 1 });
    expect(events.find((e: any) => e.kind === 'perf.metric').payload.value).toBe(280);
    expect(events.map((e: any) => e.seq)).toEqual([...events.map((e: any) => e.seq)].sort((a, b) => a - b));
    expect(meta.eventCount).toBe(88);
  });

  it('keeps sampled call stacks by their size, apart from the other performance events', async () => {
    const profile = (start: number, name = 'slowFormat') => ({ start, end: start + 50, interval: 10, resources: [], frames: [{ name }], stacks: [{ frame: 0 }], times: [0, 10], stackOf: [0, 0] });
    const size = JSON.stringify(profile(1_000)).length;
    await start({ maxPerfEvents: 5, maxPerfProfiles: 3, maxPerfProfileBytes: size * 2 + 1 });
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [
      ...Array.from({ length: 4 }, (_, i) => perfEvent(i + 1, 'perf.profile', profile(1_000 + i))),
      ...Array.from({ length: 10 }, (_, i) => interactionAt(i + 5)),
      // Larger than the SDK ever sends one.
      perfEvent(15, 'perf.profile', profile(2_000, 'x'.repeat(70_000))),
    ]);
    const { events } = await load();
    expect(kindsOf(events)).toEqual({ 'perf.profile': 2, 'perf.interaction': 5 });
    expect(events.filter((e: any) => e.kind === 'perf.profile').map((e: any) => e.payload.start)).toEqual([1_002, 1_003]);

    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'perf' });
    await ui.next((m) => m.t === 'cleared' && m.scope === 'perf');
    expect(kindsOf((await load()).events)).toEqual({});
  });

  it('clears performance entries on their own, and keeps the pins through any clear', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [
      perfEvent(1, 'perf.env', { source: 'sdk' }),
      perfEvent(2, 'perf.navigation', { id: 7, type: 'navigate', url: 'http://localhost:5173/', start: 0 }),
      perfEvent(3, 'perf.metric', { name: 'INP', value: 176, rating: 'good', id: 'b', navigation: 7 }),
      interactionAt(4),
      log(5),
      stateChange(6),
      // What the page is made of, read after load and again when a viewer asked: one per navigation.
      perfEvent(7, 'perf.page', { navigation: 7, dpr: 1, viewport: null, elements: 90 }),
      perfEvent(8, 'perf.page', { navigation: 7, dpr: 1, viewport: null, elements: 95 }),
    ]);

    ui.send({ t: 'clear', sessionId: 'app-1', scope: 'perf' });
    await ui.next((m) => m.t === 'cleared' && m.scope === 'perf');
    expect(kindsOf((await load()).events)).toEqual({ 'perf.env': 1, 'perf.navigation': 1, 'perf.metric': 1, 'perf.page': 1, log: 1, 'state.change': 1 });

    ui.send({ t: 'clear', sessionId: 'app-1' });
    await ui.next((m) => m.t === 'cleared' && m.scope === undefined);
    const kept = (await load()).events;
    expect(kindsOf(kept)).toEqual({ 'perf.env': 1, 'perf.navigation': 1, 'perf.metric': 1, 'perf.page': 1 });
    expect(kept.find((event: { kind: string }) => event.kind === 'perf.page')).toMatchObject({ payload: { elements: 95 } });
  });

  it('numbers what a bridge in this process adds after the app\'s events, and still takes the app\'s next ones', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [log(1), log(2)]);

    const sink = server!.join('app-1')!;
    sink.emit('perf.env', { source: 'chrome' });
    sink.emit('perf.samples', { source: 'chrome', samples: [{ t: 1, values: { jsHeap: 1 } }] });
    const batch = await ui.next((m) => m.t === 'events' && m.events.some((e: any) => e.kind === 'perf.env'));
    expect(batch.events.map((e: any) => [e.seq, e.kind])).toEqual([
      [3, 'perf.env'],
      [4, 'perf.samples'],
    ]);

    app.send({ t: 'events', events: [log(3)] });
    await ui.next((m) => m.t === 'events' && m.events.some((e: any) => e.payload?.args?.[0] === '#3'));
    expect((await load()).events.map((e: any) => [e.seq, e.kind])).toEqual([
      [1, 'log'],
      [2, 'log'],
      [3, 'perf.env'],
      [4, 'perf.samples'],
      [5, 'log'],
    ]);

    // A reconnecting app resumes from its own numbering.
    app.ws.terminate();
    const again = await connectApp();
    expect(again.welcome.lastSeq).toBe(3);

    sink.close();
    sink.emit('perf.env', { source: 'chrome' });
    expect(server!.join('no-such-session')).toBeUndefined();
  });

  it('hands its numbering to a server that takes over', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [log(1)]);
    server!.join('app-1')!.emit('perf.env', { source: 'chrome' });
    await ui.next((m) => m.t === 'events' && m.events.some((e: any) => e.kind === 'perf.env'));
    const recorded = server!.recorded();
    expect(recorded[0]).toMatchObject({ lastSeq: 1, seq: 2 });
    for (const ws of sockets.splice(0)) ws.terminate();
    await server!.close();

    await start({ sessions: recorded });
    const next = viewer();
    await next.opened;
    const { app: resumed, welcome } = await connectApp();
    expect(welcome.lastSeq).toBe(1);
    resumed.send({ t: 'events', events: [log(2)] });
    await next.next((m) => m.t === 'events');
    expect((await load()).events.map((e: any) => [e.seq, e.kind])).toEqual([
      [1, 'log'],
      [2, 'perf.env'],
      [3, 'log'],
    ]);
  });
});

describe('a performance baseline', () => {
  const page = (id: string, url: string) => ({ ...session(id), platform: 'web', url });
  const press = (seq: number, duration: number, selector = 'button#save') =>
    perfEvent(seq, 'perf.interaction', { id: seq, type: 'click', target: { selector, text: 'Save' }, start: seq * 100, duration, inputDelay: 1, processing: duration - 20, presentation: 19 });
  async function connectPage(id: string, url: string) {
    const app = connect('/client');
    await app.opened;
    app.send({ t: 'hello', protocol: 1, session: page(id, url) });
    await app.next((m) => m.t === 'welcome');
    return app;
  }

  it('keeps what an app measured, for every viewer and for the page after it reloads, until it is cleared', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    expect((await ui.next((m) => m.t === 'init')).baselines).toBeUndefined();
    const before = await connectPage('load-1', 'http://localhost:5173/cart');
    await deliver(before, ui, [
      perfEvent(1, 'perf.env', { source: 'sdk', build: 'development' }),
      perfEvent(2, 'perf.navigation', { id: 7, type: 'navigate', url: 'http://localhost:5173/cart', start: 0 }),
      perfEvent(3, 'perf.metric', { name: 'INP', value: 968, rating: 'poor', id: 'a', navigation: 7 }),
      press(4, 640),
      press(5, 968),
      press(6, 48, 'button#other'),
    ]);

    ui.send({ t: 'baseline', id: 'b1', sessionId: 'load-1' });
    const told = await ui.next((m) => m.t === 'baseline');
    expect(told.app).toBe('Shop http://localhost:5173');
    expect(told.baseline).toMatchObject({
      session: 'load-1',
      seq: 6,
      url: 'http://localhost:5173/cart',
      build: 'development',
      metrics: { INP: 968 },
      interactions: [
        { key: 'pointer button#save', duration: 968 },
        { key: 'pointer button#other', duration: 48 },
      ],
      // What there was to fix then, to say what is gone once it was fixed.
      insights: ['inp-processing:button#save'],
    });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'b1')).toMatchObject({ ok: true, result: { metrics: { INP: 968 } } });

    // Clearing the lists to measure again keeps it, and so does the reload that starts a new session.
    ui.send({ t: 'clear', sessionId: 'load-1', scope: 'perf' });
    await ui.next((m) => m.t === 'cleared');
    await connectPage('load-2', 'http://localhost:5173/');
    const late = viewer();
    await late.opened;
    expect(Object.keys((await late.next((m) => m.t === 'init')).baselines)).toEqual(['Shop http://localhost:5173']);

    late.send({ t: 'baseline', id: 'b2', sessionId: 'load-2', clear: true });
    expect(await ui.next((m) => m.t === 'baseline' && m.baseline === null)).toEqual({ t: 'baseline', app: 'Shop http://localhost:5173', baseline: null });
    expect(await late.next((m) => m.t === 'result' && m.id === 'b2')).toEqual({ t: 'result', id: 'b2', ok: true });
  });

  it('is not taken of nothing, nor for a session that is gone', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectPage('load-1', 'http://localhost:5173/');
    ui.send({ t: 'baseline', id: 'b1', sessionId: 'load-1' });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'b1')).toMatchObject({ ok: false, error: 'Nothing is measured yet to take a baseline of' });
    ui.send({ t: 'baseline', id: 'b2', sessionId: 'nope' });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'b2')).toMatchObject({ ok: false, error: 'This session is gone' });
    expect(ui.messages.some((m) => m.t === 'baseline')).toBe(false);
  });
});

describe('mock rules', () => {
  const draft = { match: { kind: 'contains', url: '/api/cart' }, action: 'respond', status: 500 };
  const mocks = (ui: ReturnType<typeof connect>) => ui.messages.filter((m) => m.t === 'mocks').at(-1);
  async function connectMockable(id = 'app-1', info: Record<string, unknown> = { plugins: ['network', 'mock'] }) {
    const app = connect('/client');
    await app.opened;
    app.send({ t: 'hello', protocol: 1, session: { ...session(id), ...info } });
    await app.next((m) => m.t === 'welcome');
    return app;
  }

  it('reach the app after its welcome and whenever they change, and go on through its reload', async () => {
    await start();
    const ui = viewer();
    expect((await ui.next((m) => m.t === 'init')).server.mock).toBe(true);
    const app = await connectMockable();
    expect(await app.next((m) => m.t === 'mocks')).toEqual({ t: 'mocks', rules: [] });
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'set', rule: draft });
    const { result } = await ui.next((m) => m.t === 'result');
    expect(result).toMatchObject({ ...draft, enabled: true, by: 'ui' });
    expect(await app.next((m) => m.t === 'mocks' && m.rules.length === 1)).toEqual({ t: 'mocks', rules: [result] });
    expect(mocks(ui)).toEqual({ t: 'mocks', app: 'Shop ios', rules: [result] });
    // The reload is a session of its own, of the same app.
    const reloaded = await connectMockable('app-2');
    expect(await reloaded.next((m) => m.t === 'mocks')).toEqual({ t: 'mocks', rules: [result] });
    const second = viewer();
    expect((await second.next((m) => m.t === 'init')).mocks).toEqual({ 'Shop ios': { rules: [result] } });

    ui.send({ t: 'mock', id: 'b', sessionId: 'app-2', op: 'off' });
    expect(await app.next((m) => m.t === 'mocks' && m.off)).toMatchObject({ rules: [{ id: result.id, enabled: true }] });
    ui.send({ t: 'mock', id: 'c', sessionId: 'app-2', op: 'on' });
    ui.send({ t: 'mock', id: 'd', sessionId: 'app-2', op: 'set', rule: { ...draft, id: result.id, status: 404 } });
    await ui.next((m) => m.t === 'result' && m.id === 'd');
    expect(mocks(ui)).toMatchObject({ rules: [{ id: result.id, status: 404 }] });
    expect(mocks(ui).off).toBeUndefined();
    ui.send({ t: 'mock', id: 'e', sessionId: 'app-2', op: 'remove', ruleId: result.id });
    await ui.next((m) => m.t === 'result' && m.id === 'e');
    expect(mocks(ui).rules).toEqual([]);
    ui.send({ t: 'mock', id: 'f', sessionId: 'app-2', op: 'remove', ruleId: result.id });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'f')).toMatchObject({ ok: false, error: 'This rule is gone' });
  });

  it('come as a set from a file, all of them or none', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const app = await connectMockable();
    const ask = async (id: string, op: object) => {
      ui.send({ t: 'mock', id, sessionId: 'app-1', op: 'load', ...op });
      return ui.next((m) => m.t === 'result' && m.id === id);
    };
    ui.send({ t: 'mock', id: 'own', sessionId: 'app-1', op: 'set', rule: draft });
    await ui.next((m) => m.t === 'result' && m.id === 'own');
    const one = { match: { kind: 'exact', url: '/one' }, action: 'fail' };
    const two = { match: { kind: 'exact', url: '/two' }, action: 'block', enabled: false };
    expect(await ask('a', { rules: [one, { ...two, action: 'nope' }] })).toMatchObject({ ok: false, error: expect.stringContaining('Rule 2: action is one of') });
    expect(mocks(ui).rules).toHaveLength(1);
    expect(await ask('b', { rules: [one, two] })).toMatchObject({ ok: true });
    expect(mocks(ui).rules.map((rule: any) => [rule.match.url, rule.enabled])).toEqual([['/one', true], ['/two', false], ['/api/cart', true]]);
    expect(new Set(mocks(ui).rules.map((rule: any) => rule.id)).size).toBe(3);
    await ask('c', { rules: [two], replace: true });
    expect(await app.next((m) => m.t === 'mocks' && m.rules.length === 1 && m.rules[0].match.url === '/two')).toBeDefined();
    expect(await ask('d', { rules: Array.from({ length: 50 }, () => one) })).toMatchObject({ ok: false, error: expect.stringContaining('at most 50 rules') });
    expect(await ask('e', { rules: 'x' })).toMatchObject({ ok: false });
  });

  it('start an app off once, when the CLI is given a file of them', async () => {
    const one = { match: { kind: 'exact' as const, url: '/one' }, action: 'fail' as const };
    await start({ mockSeeds: [{ app: 'Shop', rules: [one] }, { app: 'Other', rules: [{ ...one, match: { kind: 'exact', url: '/other' } }] }] });
    const ui = viewer();
    await ui.opened;
    const app = await connectMockable();
    const { rules } = await app.next((m) => m.t === 'mocks' && m.rules.length > 0);
    expect(rules).toMatchObject([one]);
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'remove', ruleId: rules[0].id });
    await ui.next((m) => m.t === 'result');
    // Taken away, it stays away: after a reload, and in the background.
    const reloaded = await connectMockable('app-2');
    expect(await reloaded.next((m) => m.t === 'mocks')).toEqual({ t: 'mocks', rules: [] });
    const kept = server!.kept();
    expect(kept.seeded).toEqual(['Shop ios']);
    await server!.close();
    await start({ kept, mockSeeds: [{ app: 'Shop', rules: [one] }] });
    expect(await (await connectMockable()).next((m) => m.t === 'mocks')).toEqual({ t: 'mocks', rules: [] });
  });

  it('are refused with why: one that cannot be, and an app nothing can mock', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectMockable();
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'set', rule: { ...draft, status: 99 } });
    expect(await ui.next((m) => m.t === 'result')).toMatchObject({ ok: false, error: expect.stringContaining('200 to 599') });
    const old = await connectMockable('old', { appName: 'Old', plugins: ['network'] });
    ui.send({ t: 'mock', id: 'b', sessionId: 'old', op: 'set', rule: draft });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'b')).toMatchObject({ ok: false, error: expect.stringContaining('update its Capybara SDK') });
    expect(old.messages.map((m) => m.t)).toEqual(['welcome']);
    // Read through Chrome too, its requests can be mocked there.
    const applied: unknown[] = [];
    server!.join('old', { plugins: ['mock'], onCommand: async () => null });
    server!.setMockControl('old', (book) => applied.push(book));
    ui.send({ t: 'mock', id: 'c', sessionId: 'old', op: 'set', rule: draft });
    const { result } = await ui.next((m) => m.t === 'result' && m.id === 'c');
    expect(applied).toEqual([{ rules: [] }, { rules: [result] }]);
  });

  it('turn themselves off after as many requests as asked', async () => {
    const said: string[] = [];
    await start({ onMocks: (line) => said.push(line) });
    const ui = viewer();
    await ui.opened;
    const app = await connectMockable();
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'set', rule: { ...draft, times: 2 } });
    const { result } = await ui.next((m) => m.t === 'result');
    const mocked = (seq: number, action = 'respond') => ({ seq, ts: seq, kind: 'network.mock', payload: { id: 'r', rule: result.id, action, label: '' } });
    await deliver(app, ui, [mocked(1), mocked(2, 'skipped')]);
    await app.next((m) => m.t === 'mocks' && m.rules[0]?.used === 1 && m.rules[0].enabled);
    await deliver(app, ui, [mocked(3)]);
    await app.next((m) => m.t === 'mocks' && m.rules[0]?.used === 2 && !m.rules[0].enabled);
    ui.send({ t: 'mock', id: 'b', sessionId: 'app-1', op: 'enable', ruleId: result.id });
    await ui.next((m) => m.t === 'result' && m.id === 'b');
    expect(mocks(ui).rules[0]).toMatchObject({ enabled: true });
    expect(mocks(ui).rules[0].used).toBeUndefined();
    expect(said.map((line) => line.split(':')[0])).toEqual(['Mocks are on for Shop ios', 'Mocks are off for Shop ios.', 'Mocks are on for Shop ios']);
  });

  it('are taken over with the baselines by the server in the background', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectMockable();
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'set', rule: draft });
    const { result } = await ui.next((m) => m.t === 'result');
    const kept = server!.kept();
    expect(kept).toEqual({ baselines: {}, mocks: { 'Shop ios': { rules: [result] } } });
    await server!.close();
    await start({ kept });
    const app = await connectMockable();
    expect(await app.next((m) => m.t === 'mocks')).toEqual({ t: 'mocks', rules: [result] });
  });

  it.skipIf(!lan)('can be read from other devices but changed only from this computer, even with remote UI', async () => {
    await start({ remoteUi: true });
    await connectMockable();
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    expect((await device.next((m) => m.t === 'init')).server.mock).toBe(false);
    device.send({ t: 'mock', id: 'd', sessionId: 'app-1', op: 'set', rule: draft });
    expect(await device.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'd', ok: false, error: 'Only the computer Capybara runs on can mock requests' });
    const ui = viewer();
    await ui.opened;
    ui.send({ t: 'mock', id: 'a', sessionId: 'app-1', op: 'set', rule: draft });
    expect(await device.next((m) => m.t === 'mocks')).toMatchObject({ app: 'Shop ios', rules: [draft] });
  });
});

describe('requests sent from the app', () => {
  it.skipIf(!lan)('are asked for from this computer only, even with remote UI', async () => {
    await start({ remoteUi: true });
    const app = connect('/client');
    await app.opened;
    app.send({ t: 'hello', protocol: 1, session: { ...session(), plugins: ['network', 'resend'] } });
    await app.next((m) => m.t === 'welcome');
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    await device.opened;
    const message = { t: 'command', sessionId: 'app-1', plugin: 'resend', method: 'send', params: { url: 'https://a.test/' } };
    device.send({ ...message, id: 'd' });
    expect(await device.next((m) => m.t === 'result')).toMatchObject({ ok: false, error: expect.stringContaining('Only the computer Capybara runs on') });
    const ui = viewer();
    await ui.opened;
    ui.send({ ...message, id: 'a' });
    expect(await app.next((m) => m.t === 'command')).toMatchObject({ plugin: 'resend', params: { url: 'https://a.test/' } });
    expect(app.messages.filter((m) => m.t === 'command')).toHaveLength(1);
  });
});

describe('sources that join a session', () => {
  it('answer the commands of the plugins they name, while the app answers the rest', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const app = connect('/client');
    await app.opened;
    app.send({ t: 'hello', protocol: 1, session: { ...session(), plugins: ['console', 'storage'] } });
    await app.next((m) => m.t === 'welcome');
    const asked: unknown[] = [];
    const sink = server!.join('app-1', {
      plugins: ['browser'],
      onCommand: async (plugin, method, params) => {
        asked.push([plugin, method, params]);
        if (method === 'fail') throw new Error('Not here');
        return { cookies: 2 };
      },
    })!;
    const joined = await ui.next((m) => m.t === 'session' && m.session.info.plugins?.includes('browser'));
    expect(joined.session.info.plugins).toEqual(['console', 'storage', 'browser']);

    ui.send({ t: 'command', id: 'c1', sessionId: 'app-1', plugin: 'browser', method: 'cookies', params: { url: 'x' } });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'c1')).toEqual({ t: 'result', id: 'c1', ok: true, result: { cookies: 2 } });
    ui.send({ t: 'command', id: 'c2', sessionId: 'app-1', plugin: 'browser', method: 'fail' });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'c2')).toEqual({ t: 'result', id: 'c2', ok: false, error: 'Not here' });
    expect(asked).toEqual([
      ['browser', 'cookies', { url: 'x' }],
      ['browser', 'fail', undefined],
    ]);

    // The app's own plugins still go to the app.
    ui.send({ t: 'command', id: 'c3', sessionId: 'app-1', plugin: 'storage', method: 'list' });
    const command = await app.next((m) => m.t === 'command');
    expect(command).toMatchObject({ plugin: 'storage', method: 'list' });
    app.send({ t: 'result', id: command.id, ok: true, result: [] });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'c3')).toMatchObject({ ok: true, result: [] });

    sink.close();
    await ui.next((m) => m.t === 'session' && !m.session.info.plugins?.includes('browser'));
    ui.send({ t: 'command', id: 'c4', sessionId: 'app-1', plugin: 'browser', method: 'cookies' });
    const after = await app.next((m) => m.t === 'command' && m.plugin === 'browser');
    expect(after.method).toBe('cookies');
  });

  it('say what they record with the session, and learn that the viewer asking is on this computer', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const from: unknown[] = [];
    const noted = server!.join('app-1', { note: 'Fetch requests come from the SDK.' })!;
    expect((await ui.next((m) => m.t === 'session' && m.session.notes)).session.notes).toEqual(['Fetch requests come from the SDK.']);
    server!.join('app-1', {
      plugins: ['browser'],
      onCommand: async (_plugin, _method, _params, asker) => {
        from.push(asker);
        return null;
      },
    });
    ui.send({ t: 'command', id: 'c1', sessionId: 'app-1', plugin: 'browser', method: 'list' });
    await ui.next((m) => m.t === 'result' && m.id === 'c1');
    expect(from).toEqual([{ local: true }]);
    ui.send({ t: 'command', id: 'c2', sessionId: 'app-1', plugin: 'storage', method: 'list' });
    expect(await app.next((m) => m.t === 'command')).toMatchObject({ plugin: 'storage', local: true });
    noted.close();
    expect((await ui.next((m) => m.t === 'session' && !m.session.notes)).session.notes).toBeUndefined();
  });

  it('leave the plugins of an app that lists none as they were', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectApp();
    server!.join('app-1', { plugins: ['browser'], onCommand: async () => null });
    const meta = await ui.next((m) => m.t === 'session' && m.session.info.id === 'app-1');
    expect(meta.session.info.plugins).toBeUndefined();
  });
});

describe('workers of a page', () => {
  const worker = (id = 'w1', name = 'search', shift = 250) => ({ sessionId: 'app-1', thread: { id, name, url: `http://localhost:5173/${name}.js` }, shift });
  const own = (id = 'w1') => ({ ...session(id), appName: 'search (worker)' });
  async function connectWorker(join: object | undefined = worker(), id = 'w1', options: Parameters<typeof connect>[2] = {}) {
    const ws = connect('/client', {}, options);
    await ws.opened;
    ws.send({ t: 'hello', protocol: 1, session: own(id), ...(join && { join }) });
    return { ws, welcome: await ws.next((m) => m.t === 'welcome') };
  }
  const workersOf = async () => {
    const { meta, events } = await load();
    return { now: meta.workers, kinds: events.filter((e: any) => e.kind.startsWith('thread.')).map((e: any) => `${e.kind} ${e.payload.id}`) };
  };

  it("adds what a worker does to its page's session, under its name, with its own count of events", async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    await deliver(app, ui, [log(1), log(2), log(3)]);
    const { ws, welcome } = await connectWorker();
    // 0, whatever the page is at: seq counts per connection.
    expect(welcome.lastSeq).toBe(0);
    ws.send({ t: 'events', events: [log(1)] });
    await ui.next((m) => m.t === 'events' && m.events[0].thread === 'w1');
    const { meta, events } = await load();
    expect(events.map((e: any) => [e.seq, e.kind, e.thread])).toEqual([
      [1, 'log', undefined],
      [2, 'log', undefined],
      [3, 'log', undefined],
      [4, 'thread.start', undefined],
      [5, 'log', 'w1'],
    ]);
    expect(events[3].payload).toEqual({ id: 'w1', name: 'search', url: 'http://localhost:5173/search.js' });
    expect(meta.workers).toBe(1);
  });

  it("puts a worker's clock on the page's, and tells its call sites from the page's", async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const site = (seq: number) => ({ seq, ts: seq, kind: 'code.site', payload: { id: 1, stack: `    at run (https://shop.example.test/a.js:${seq}:1)` } });
    await deliver(app, ui, [site(1)]);
    const { ws } = await connectWorker();
    ws.send({
      t: 'events',
      events: [
        site(1),
        { ...log(2), mono: 40, payload: { ...log(2).payload, site: 1 } },
        { seq: 3, ts: 3, mono: 400, kind: 'perf.task', payload: { start: 50, duration: 300, cause: 'message' } },
      ],
    });
    await ui.next((m) => m.t === 'events' && m.events.some((e: any) => e.kind === 'perf.task'));
    const { events } = await load();
    const sites = events.filter((e: any) => e.kind === 'code.site').map((e: any) => e.payload.id);
    expect(new Set(sites).size).toBe(2);
    expect(events.find((e: any) => e.kind === 'log')).toMatchObject({ mono: 290, payload: { site: sites[1] } });
    expect(events.find((e: any) => e.kind === 'perf.task')).toMatchObject({ mono: 650, payload: { start: 300 }, thread: 'w1' });
  });

  it('says when a worker ended, and leaves the page connected', async () => {
    await start();
    await connectApp();
    const { ws } = await connectWorker();
    ws.ws.close();
    await vi.waitFor(async () => expect(await workersOf()).toEqual({ now: undefined, kinds: ['thread.start w1', 'thread.end w1'] }));
    expect((await load()).meta.connected).toBe(true);
  });

  it('takes a worker that dropped out back, without what it sent before', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectApp();
    const first = await connectWorker();
    first.ws.send({ t: 'events', events: [log(1), log(2)] });
    await ui.next((m) => m.t === 'events' && m.events.at(-1).thread === 'w1');
    first.ws.ws.close();
    await vi.waitFor(async () => expect((await workersOf()).now).toBeUndefined());
    const again = await connectWorker();
    expect(again.welcome.lastSeq).toBe(2);
    again.ws.send({ t: 'events', events: [log(2), log(3)] });
    await vi.waitFor(async () => expect((await load()).events.filter((e: any) => e.kind === 'log').map((e: any) => e.payload.args[0])).toEqual(['#1', '#2', '#3']));
    // Running again, as the history has it.
    expect(await workersOf()).toEqual({ now: 1, kinds: ['thread.start w1'] });
  });

  it('waits for a page that has yet to connect', async () => {
    await start();
    const ws = connect('/client');
    await ws.opened;
    ws.send({ t: 'hello', protocol: 1, session: own(), join: worker() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ws.messages).toEqual([]);
    await connectApp();
    await ws.next((m) => m.t === 'welcome');
    expect((await workersOf()).now).toBe(1);
    const { sessions } = await (async () => {
      const ui = viewer();
      await ui.opened;
      return ui.next((m) => m.t === 'init');
    })();
    expect(sessions).toHaveLength(1);
  });

  it('gives a worker of a page it does not know a session of its own', { timeout: 10_000 }, async () => {
    await start();
    const ws = connect('/client');
    await ws.opened;
    ws.send({ t: 'hello', protocol: 1, session: own(), join: worker() });
    await vi.waitFor(() => expect(ws.messages.some((m) => m.t === 'welcome')).toBe(true), 5_000);
    expect((await load('w1')).meta.info.appName).toBe('search (worker)');
  });

  it.skipIf(!lan)('adds nothing to a page that is not connected from the same address', { timeout: 10_000 }, async () => {
    await start();
    await connectApp();
    const ws = connect('/client', {}, { localAddress: lan });
    await ws.opened;
    ws.send({ t: 'hello', protocol: 1, session: own(), join: worker() });
    await vi.waitFor(() => expect(ws.messages.some((m) => m.t === 'welcome')).toBe(true), 5_000);
    expect((await load()).meta.workers).toBeUndefined();
    expect((await load('w1')).meta.address).toBe(lan);
  });

  it('reads 16 workers of a page at a time; the next is an app of its own', async () => {
    await start();
    await connectApp();
    for (let i = 1; i <= 16; i++) await connectWorker(worker(`w${i}`), `w${i}`);
    await connectWorker(worker('w17'), 'w17');
    expect((await load()).meta.workers).toBe(16);
    expect((await load('w17')).meta.connected).toBe(true);
  });

  it('believes no worker that says others came or went, or what a site maps to', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectApp();
    const { ws } = await connectWorker();
    ws.send({
      t: 'events',
      events: [
        { seq: 1, ts: 1, kind: 'thread.start', payload: { id: 'x', name: 'x', url: 'x' } },
        { seq: 2, ts: 2, kind: 'thread.end', payload: { id: 'w1' } },
        { seq: 3, ts: 3, kind: 'code.site.mapped', payload: { id: 1, at: { file: '/etc/passwd', line: 1, column: 1, app: true }, frames: [] } },
        log(4),
      ],
    });
    await ui.next((m) => m.t === 'events' && m.events[0].thread === 'w1');
    expect((await load()).events.map((e: any) => e.kind)).toEqual(['thread.start', 'log']);
  });

  it('asks the page rather than a worker, and takes no answer from one', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    const { app } = await connectApp();
    const { ws } = await connectWorker();
    ui.send({ t: 'command', sessionId: 'app-1', command: { id: 'c1', plugin: 'storage', method: 'keys' } });
    const asked = await app.next((m) => m.t === 'command');
    ws.send({ t: 'result', id: asked.command?.id ?? asked.id, ok: true, value: 'forged' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ui.messages.some((m) => m.t === 'result' && m.value === 'forged')).toBe(false);
    expect(ws.messages.some((m) => m.t === 'command')).toBe(false);
  });

  it('is taken over with its workers, so that one that comes back goes on where it was', async () => {
    await start();
    const ui = viewer();
    await ui.opened;
    await connectApp();
    const { ws } = await connectWorker();
    ws.send({ t: 'events', events: [{ seq: 1, ts: 1, kind: 'code.site', payload: { id: 1, stack: '' } }, log(2)] });
    await ui.next((m) => m.t === 'events' && m.events.at(-1).thread === 'w1' && m.events.at(-1).kind === 'log');
    const recorded = server!.recorded();
    await server!.close();
    await start({ sessions: recorded });
    await connectApp();
    const again = await connectWorker();
    expect(again.welcome.lastSeq).toBe(2);
    const next = viewer();
    await next.opened;
    again.ws.send({ t: 'events', events: [{ ...log(3), payload: { ...log(3).payload, site: 1 } }] });
    const { events } = await next.next((m) => m.t === 'events' && m.events[0].kind === 'log');
    const defined = (await load()).events.find((e: any) => e.kind === 'code.site');
    expect(events[0].payload.site).toBe(defined.payload.id);
  });
});

describe('the Chrome pages are read through', () => {
  const control = () => {
    const actions: unknown[] = [];
    let listener: (() => void) | undefined;
    let state: 'idle' | 'open' = 'idle';
    return {
      actions,
      set(next: 'idle' | 'open') {
        state = next;
        listener?.();
      },
      control: {
        status: () => ({ state, browsers: state === 'open' ? [{ id: 'b1', kind: 'own' as const, name: 'Chrome 158', tabs: 1 }] : [] }),
        act: async (action: unknown) => {
          actions.push(action);
          if ((action as { kind: string }).kind === 'close') throw new Error('Nothing to close');
          return { targetId: 'T1' };
        },
        subscribe(next: () => void) {
          listener = next;
          return () => (listener = undefined);
        },
      },
    };
  };

  it('is told to viewers on this computer, kept up to date, and used through chrome messages', async () => {
    await start();
    const chrome = control();
    server!.setChrome(chrome.control);
    const ui = viewer();
    await ui.opened;
    expect((await ui.next((m) => m.t === 'init')).server.chrome).toEqual({ state: 'idle', browsers: [] });
    chrome.set('open');
    const update = await ui.next((m) => m.t === 'server' && m.server.chrome?.state === 'open');
    expect(update.server.chrome.browsers).toEqual([{ id: 'b1', kind: 'own', name: 'Chrome 158', tabs: 1 }]);

    ui.send({ t: 'chrome', id: 'o1', action: { kind: 'open', url: 'http://localhost:5173/' } });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'o1')).toEqual({ t: 'result', id: 'o1', ok: true, result: { targetId: 'T1' } });
    ui.send({ t: 'chrome', id: 'o2', action: { kind: 'close' } });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'o2')).toEqual({ t: 'result', id: 'o2', ok: false, error: 'Nothing to close' });
    expect(chrome.actions).toEqual([{ kind: 'open', url: 'http://localhost:5173/' }, { kind: 'close' }]);

    server!.setChrome(undefined);
    await ui.next((m) => m.t === 'server' && m.server.chrome === undefined);
    ui.send({ t: 'chrome', id: 'o3', action: { kind: 'tabs' } });
    expect(await ui.next((m) => m.t === 'result' && m.id === 'o3')).toMatchObject({ ok: false, error: 'Reading pages through Chrome is turned off' });
  });

  it.skipIf(!lan)('is neither told to nor used by other devices, even with remote UI', async () => {
    await start({ remoteUi: true });
    const chrome = control();
    server!.setChrome(chrome.control);
    const device = connect('/viewer', { origin: `http://127.0.0.1:${port}` }, { localAddress: lan });
    await device.opened;
    expect((await device.next((m) => m.t === 'init')).server.chrome).toBeUndefined();
    device.send({ t: 'chrome', id: 'd1', action: { kind: 'open', url: 'http://localhost:5173/' } });
    expect(await device.next((m) => m.t === 'result')).toEqual({ t: 'result', id: 'd1', ok: false, error: 'Only the computer Capybara runs on can use its Chrome' });
    expect(chrome.actions).toEqual([]);
  });
});
