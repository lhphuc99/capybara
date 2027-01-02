import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getActiveClient, init, reportError, type NodeInitOptions } from '../src/index.js';
import { fakeCapybara, listen, until } from './helpers.js';

type Fake = Awaited<ReturnType<typeof fakeCapybara>>;
type Listening = Awaited<ReturnType<typeof listen>>;

let capybara: Fake;
let upstream: Listening;
const open: Listening[] = [];
const environment = process.env.NODE_ENV;

const start = (options: NodeInitOptions = {}) => init({ port: capybara.port, appName: 'orders', ...options });
const serve = async (handler: http.RequestListener) => {
  const server = await listen(handler);
  open.push(server);
  return server;
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const get = (url: string, agent?: http.Agent) => new Promise<void>((done) => http.get(url, { agent }, (answer) => void answer.resume().on('end', () => done())));

beforeEach(async () => {
  process.env.NODE_ENV = 'development';
  capybara = await fakeCapybara();
  // In this same process, so its requests are recorded too; told apart by their path.
  upstream = await listen((request, response) => void response.setHeader('x-from', 'upstream').end(request.url));
});

afterEach(async () => {
  getActiveClient()?.stop();
  for (const server of open.splice(0)) await server.close();
  await upstream.close();
  await capybara.close();
  process.env.NODE_ENV = environment;
});

describe('init', () => {
  it('does nothing in production unless told to, nor twice', () => {
    process.env.NODE_ENV = 'production';
    expect(start()).toBeUndefined();
    const client = start({ allowProduction: true });
    expect(client).toBeDefined();
    expect(start({ allowProduction: true })).toBe(client);
    expect(init({ enabled: false })).toBeUndefined();
  });

  it('connects with the first request, and tells what it serves', async () => {
    start();
    console.log('at start');
    const { url } = await serve((_, response) => void response.end('ok'));
    await wait(50);
    expect(capybara.sessions).toHaveLength(0);
    await fetch(url);
    await until(() => capybara.sessions.length === 1, 'the session');
    expect(capybara.sessions[0]).toMatchObject({ appName: 'orders', platform: 'node', serves: [url], root: process.cwd(), pid: process.pid });
    await until(() => capybara.of('log').length === 1, 'the log from before');
  });

  it('tells of each address it is asked at, as one session', async () => {
    start();
    const [first, second] = [await serve((_, response) => void response.end('ok')), await serve((_, response) => void response.end('ok'))];
    await fetch(first.url);
    await until(() => capybara.sessions.length === 1, 'the session');
    await fetch(second.url);
    await until(() => capybara.sessions[0]!.serves!.length === 2, 'the second address');
    expect(capybara.sessions).toHaveLength(1);
    expect(capybara.sessions[0]!.serves).toEqual([first.url, second.url]);
  });

  it('connects at once when eager', async () => {
    start({ eager: true });
    await until(() => capybara.sessions.length === 1, 'the session');
  });

  it('leaves once its last server closes, and comes back with the next', async () => {
    const client = start()!;
    const first = await serve((_, response) => void response.end('ok'));
    await fetch(first.url);
    await until(() => client.connected, 'the connection');
    await first.close();
    expect(client.connected).toBe(false);
    const second = await serve((_, response) => void response.end('ok'));
    await fetch(second.url);
    await until(() => client.connected, 'the connection again');
  });
});

describe('what a request is for', () => {
  it('is known to each log and request of its handler, with many at once on shared connections', async () => {
    start();
    const { url } = await serve(async (request, response) => {
      const n = request.url!.split('=')[1]!;
      console.log('begin', n);
      await wait(Math.random() * 8);
      await fetch(`${upstream.url}/fetched?n=${n}`).then((answer) => answer.text());
      await get(`${upstream.url}/got?n=${n}`);
      console.log('end', n);
      response.end(n);
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    await Promise.all(Array.from({ length: 20 }, (_, n) => get(`${url}/work?n=${n}`, agent)));
    agent.destroy();
    await until(() => capybara.of('log').length === 40, 'the logs');

    const requests = capybara.of('network.request');
    const nOf = (one: { url: string }) => one.url.split('=')[1];
    const asked = new Map(requests.filter((one) => one.incoming && one.url.includes('/work')).map((one) => [one.id, nOf(one)]));
    expect(asked.size).toBe(20);
    for (const log of capybara.of('log')) expect(asked.get(log.during!)).toBe(log.args[1]);
    const made = requests.filter((one) => !one.incoming && /\/(fetched|got)/.test(one.url));
    expect(made).toHaveLength(40);
    for (const one of made) expect(asked.get(one.during!)).toBe(nOf(one));
    expect(new Set(made.map((one) => one.initiator))).toEqual(new Set(['fetch', 'http']));
    // A request is not done for itself.
    for (const one of requests) expect(one.during).not.toBe(one.id);
  });
});

describe('an answer', () => {
  const tagOf = (answer: Response) => /capy;desc="(\w+)"/.exec(answer.headers.get('server-timing') ?? '')?.[1];

  const ways: Array<[how: string, give: (response: http.ServerResponse) => void]> = [
    ['nothing', () => {}],
    ['setHeader', (response) => void response.setHeader('Server-Timing', 'db;dur=5')],
    ['setHeader with several', (response) => void response.setHeader('Server-Timing', ['db;dur=5', 'app;dur=1'])],
    ['writeHead', (response) => void response.writeHead(201, { 'server-timing': 'db;dur=5' })],
    ['writeHead with a reason', (response) => void response.writeHead(201, 'Made', { 'Server-Timing': 'db;dur=5' })],
    ['writeHead with a list', (response) => void response.writeHead(201, ['Server-Timing', 'db;dur=5'])],
  ];
  it.each(ways)('carries the id of its request beside the app’s own timing, given with %s', async (how, give) => {
    start();
    const { url } = await serve((_, response) => {
      give(response);
      response.end('ok');
    });
    const answer = await fetch(`${url}/tagged`);
    expect(tagOf(answer)).toBeDefined();
    if (how !== 'nothing') expect(answer.headers.get('server-timing')).toContain('db;dur=5');
    await until(() => capybara.of('network.response').length >= 2, 'the responses');
    const incoming = capybara.of('network.request').find((one) => one.incoming)!;
    expect(incoming.id).toBe(tagOf(answer));
    const response = capybara.of('network.response').find((one) => one.id === incoming.id)!;
    expect(response.status).toBe(how.startsWith('writeHead') ? 201 : 200);
  });

  it('is left as it was with link: false', async () => {
    start({ link: false });
    const { url } = await serve((_, response) => void response.end('ok'));
    expect((await fetch(url)).headers.get('server-timing')).toBeNull();
  });

  it('that the client did not wait for is told as such', async () => {
    start();
    const { url } = await serve((_, response) => void response.write('half'));
    const abort = new AbortController();
    const answer = await fetch(`${url}/left`, { signal: abort.signal });
    abort.abort();
    await answer.text().catch(() => {});
    await until(() => capybara.of('network.error').length > 0, 'the error');
    const incoming = capybara.of('network.request').find((one) => one.incoming)!;
    expect(capybara.of('network.error').find((one) => one.id === incoming.id)).toMatchObject({ aborted: true, status: 200 });
  });
});

describe('requests', () => {
  it('that fail say why', async () => {
    start({ eager: true });
    const closed = await serve(() => {});
    await closed.close();
    await fetch(`${closed.url}/nobody`).catch(() => {});
    await new Promise<void>((done) => http.get(`${closed.url}/nobody`).on('error', () => done()));
    await until(() => capybara.of('network.error').length >= 2, 'the errors');
    for (const error of capybara.of('network.error')) expect(error.message).toMatch(/ECONNREFUSED/);
  });

  it('of the dev server’s own, ignored ones, and Capybara’s connection are left out', async () => {
    start({ ignore: ['/health', /secret$/g] });
    const { url } = await serve((_, response) => {
      console.log('asked');
      response.end('ok');
    });
    for (const path of ['/_next/static/a.js', '/@vite/client', '/health?x=1', '/a/secret', '/a/secret', '/shown']) await fetch(url + path);
    await until(() => capybara.of('log').length === 6, 'the logs');
    expect(capybara.of('network.request').filter((one) => one.incoming).map((one) => one.url)).toEqual([`${url}/shown`]);
    expect(capybara.of('network.request').some((one) => one.url.includes(`:${capybara.port}`))).toBe(false);
    // What ran for one left out is not put down to the request before it on the same connection.
    expect(capybara.of('log').map((log) => log.during !== undefined)).toEqual([false, false, false, false, false, true]);
  });

  it('hides the headers it is told to', async () => {
    start({ network: { redactHeaders: ['X-Key'] } });
    const { url } = await serve((_, response) => void response.end('ok'));
    await fetch(url, { headers: { 'x-key': 'abc', 'x-other': 'def' } });
    await until(() => capybara.of('network.request').length >= 2, 'the requests');
    for (const one of capybara.of('network.request')) expect(one.headers).toMatchObject({ 'x-key': '[redacted]', 'x-other': 'def' });
  });
});

it('tells of an error it is handed once, with what is known of it', async () => {
  start({ eager: true });
  const error = new Error('no such cart');
  reportError(error, { route: '/cart' });
  reportError(error);
  await until(() => capybara.of('log').length > 0, 'the log');
  await wait(20);
  expect(capybara.of('log')).toHaveLength(1);
  expect(capybara.of('log')[0]).toMatchObject({ level: 'error', source: 'uncaught', args: [{ message: 'no such cart' }, { route: '/cart' }] });
});
