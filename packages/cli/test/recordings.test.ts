import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import http from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createRecordingStore, type RecordingStore, type RecordingStoreOptions } from '../src/recordings.js';
import { createServer, type CapybaraServer } from '../src/server.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'capybara-recordings-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const store = (options: Partial<RecordingStoreOptions> = {}) => createRecordingStore({ dir: join(dir, 'recordings'), ...options });
async function record(target: RecordingStore, text = '{"nodes":[]}', session = 'app-1') {
  const writer = await target.create('cpu');
  await writer.write(text);
  return { id: writer.id, ...(await writer.finish(session, { tasks: [[0, 5]] })) };
}

/** As a browser asks (`accept-encoding`), or as what cannot unzip does. */
function get(port: number, path: string, headers: Record<string, string> = {}, options: http.RequestOptions = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path, headers, ...options }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject)
      .end();
  });
}

describe('the store of recordings', () => {
  it('keeps them as files only their owner may read, under no name an app chose', async () => {
    const target = store();
    const { id, size, name, path } = await record(target, 'x'.repeat(5_000), '../../app');
    expect([size, name]).toEqual([5_000, expect.stringMatching(/^capybara-cpu-\d{8}-\d{6}\.cpuprofile$/)]);
    expect(path.startsWith(join(dir, 'recordings'))).toBe(true);
    expect(path).not.toContain('app');
    if (process.platform !== 'win32') {
      expect((statSync(path).mode & 0o777).toString(8)).toBe('600');
      expect((statSync(join(path, '../..')).mode & 0o777).toString(8)).toBe('700');
    }
    expect(target.get(id)?.sessionId).toBe('../../app');
    await target.close();
    expect(existsSync(path)).toBe(false);
  });

  it('deletes one, those of a session, and what was left off halfway', async () => {
    const target = store();
    const [one, two, other] = [await record(target), await record(target), await record(target, 'x', 'app-2')];
    const writer = await target.create('trace');
    await writer.write('{');
    await writer.abort();
    await target.remove(one.id);
    await target.removeSession('app-1');
    expect([one, two, other].map(({ path }) => existsSync(path))).toEqual([false, false, true]);
    expect(readdirSync(join(other.path, '../..'))).toEqual([other.id]);
  });

  it('drops the oldest once they take too much room, and says which', async () => {
    const evicted: string[] = [];
    const noise = (length: number) => Array.from({ length }, () => Math.random().toString(36)).join('');
    const target = store({ maxBytes: 20_000, onEvicted: (one) => evicted.push(one.id) });
    const [one, two, three] = [await record(target, noise(1_000)), await record(target, noise(1_000)), await record(target, noise(1_000))];
    expect(evicted.length).toBeGreaterThan(0);
    expect(evicted[0]).toBe(one.id);
    expect([existsSync(one.path), existsSync(three.path)]).toEqual([false, true]);
    void two;
  });

  it('leaves its files to the server it hands them to, which ends with them', async () => {
    const first = store();
    const { id, path } = await record(first);
    const kept = first.handOver();
    await first.close();
    expect(existsSync(path)).toBe(true);
    const second = store({ kept: JSON.parse(JSON.stringify(kept)) });
    expect(second.path(id)).toBe(path);
    await second.close();
    expect(existsSync(path)).toBe(false);
  });

  it('clears out what a Capybara that is gone left a day ago, and nothing else', async () => {
    const root = join(dir, 'recordings');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
    // No process has an id this high.
    const names = { dead: '99999999-aaaaaaaa', fresh: '99999998-bbbbbbbb', running: `${process.ppid}-cccccccc`, other: 'not-ours' };
    for (const name of Object.values(names)) mkdirSync(join(root, name), { recursive: true });
    for (const name of [names.dead, names.running, names.other]) utimesSync(join(root, name), old, old);
    await record(store());
    expect(Object.fromEntries(Object.entries(names).map(([key, name]) => [key, existsSync(join(root, name))]))).toEqual({ dead: false, fresh: true, running: true, other: true });
  });
});

describe('recordings of a server', () => {
  let server: CapybaraServer | undefined;
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await server?.close();
    server = undefined;
  });
  const lan = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

  async function start(options = {}) {
    server = createServer({ port: 0, host: '127.0.0.1', version: 'test', recordingsDir: join(dir, 'recordings'), ...options });
    return (await server.start()).port;
  }
  async function connect(port: number, path: string, options: WebSocket.ClientOptions = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, options);
    sockets.push(socket);
    const messages: any[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    const next = async (match: (message: any) => boolean) => {
      for (let i = 0; i < 400; i++) {
        const found = messages.find(match);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Timed out; got ${JSON.stringify(messages).slice(0, 500)}`);
    };
    return { socket, messages, next, send: (message: object) => socket.send(JSON.stringify(message)) };
  }
  const viewer = (port: number, options: WebSocket.ClientOptions = {}) => connect(port, '/viewer', { origin: `http://127.0.0.1:${port}`, ...options });
  async function app(port: number) {
    const socket = await connect(port, '/client');
    socket.send({ t: 'hello', protocol: 1, session: { id: 'app-1', appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1 } });
    await socket.next((message) => message.t === 'welcome');
    return socket;
  }
  async function recorded(port: number) {
    const page = await app(port);
    const made = await record(server!.recordings.store, '{"samples":[1,2,3]}');
    const payload = { id: made.id, kind: 'cpu' as const, state: 'done' as const, startedAt: 1, size: made.size, file: made.name };
    server!.recordings.tell('app-1', payload);
    return { page, ...made };
  }
  const historyOf = async (port: number) => {
    const ui = await viewer(port);
    ui.send({ t: 'history', sessionId: 'app-1' });
    return (await ui.next((message) => message.t === 'history')).events as any[];
  };

  it('gives the file and its view, zipped to a browser and plain to others, under its name', async () => {
    const port = await start();
    const { id, name } = await recorded(port);
    const zipped = await get(port, `/recordings/${id}`, { 'accept-encoding': 'gzip, br' });
    expect(zipped.status).toBe(200);
    expect(zipped.headers).toMatchObject({ 'content-encoding': 'gzip', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
    expect(gunzipSync(zipped.body).toString()).toBe('{"samples":[1,2,3]}');
    const plain = await get(port, `/recordings/${id}/view`);
    expect([plain.headers['content-encoding'], JSON.parse(plain.body.toString())]).toEqual([undefined, { tasks: [[0, 5]] }]);
  });

  it('finds nothing for other names, and nothing outside the recording', async () => {
    const port = await start();
    const { id } = await recorded(port);
    for (const path of ['nope', `${id}/shots/0`, `${id}/shots/..%2Ffile.gz`, `${id}/shots/../view.gz`, `${id}/../${id}`, `${id}/other`]) expect([path, (await get(port, `/recordings/${path}`)).status]).toEqual([path, 404]);
    expect((await get(port, `/recordings/${id}`, {}, { method: 'POST' })).status).toBe(405);
    expect((await get(port, `/recordings/${id}`, { host: 'evil.test' })).status).toBe(403);
  });

  it.skipIf(!lan)('keeps files to this computer, though the UI is open to others', async () => {
    const port = await start({ remoteUi: true });
    const { id } = await recorded(port);
    const from = { localAddress: lan };
    expect((await get(port, '/', {}, from)).status).toBe(200);
    expect((await get(port, `/recordings/${id}`, {}, from)).status).toBe(403);
    const other = await viewer(port, from);
    other.send({ t: 'perf', id: 'p1', sessionId: 'app-1', action: { kind: 'forget', id } });
    expect((await other.next((message) => message.id === 'p1')).error).toContain('Only the computer Capybara runs on');
  });

  it('tells of the latest of each in the history, through a clear, and until it is deleted', async () => {
    const port = await start();
    const { id, path } = await recorded(port);
    const ui = await viewer(port);
    ui.send({ t: 'clear', sessionId: 'app-1' });
    await ui.next((message) => message.t === 'cleared');
    expect((await historyOf(port)).filter((event) => event.kind === 'perf.recording').map((event) => event.payload.state)).toEqual(['done']);
    ui.send({ t: 'perf', id: 'p1', sessionId: 'app-1', action: { kind: 'forget', id } });
    expect((await ui.next((message) => message.id === 'p1')).ok).toBe(true);
    await ui.next((message) => message.t === 'events' && message.events[0].payload.state === 'removed');
    expect(existsSync(path)).toBe(false);
    expect((await historyOf(port)).some((event) => event.kind === 'perf.recording')).toBe(false);
  });

  it('deletes them with their session, and believes no app that says it has one', async () => {
    const port = await start();
    const { page, path } = await recorded(port);
    page.send({ t: 'events', events: [{ seq: 1, ts: 1, kind: 'perf.recording', payload: { id: 'forged', kind: 'heap', state: 'done', startedAt: 1 } }, { seq: 2, ts: 2, kind: 'log', payload: { level: 'log', source: 'console', args: ['after'] } }] });
    const ui = await viewer(port);
    await ui.next((message) => message.t === 'events' || message.t === 'init');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.stringify(await historyOf(port))).not.toContain('forged');
    page.socket.close();
    await ui.next((message) => message.t === 'session' && !message.session.connected);
    ui.send({ t: 'remove', sessionId: 'app-1' });
    await ui.next((message) => message.t === 'session.removed');
    await expect.poll(() => existsSync(path)).toBe(false);
  });

  it('goes to the server that takes over with its session', async () => {
    const port = await start();
    const { id, path } = await recorded(port);
    const sessions = JSON.parse(JSON.stringify(server!.recorded()));
    await server!.close();
    const next = await start({ sessions });
    expect((await get(next, `/recordings/${id}`)).status).toBe(200);
    expect((await historyOf(next)).some((event) => event.kind === 'perf.recording' && event.payload.id === id)).toBe(true);
    await server!.close();
    server = undefined;
    expect(existsSync(path)).toBe(false);
  });
});
