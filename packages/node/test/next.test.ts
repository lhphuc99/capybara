import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveClient } from '../src/index.js';
import { onRequestError, register } from '../src/next.js';
import { withCapybara } from '../src/next-config.js';
import { handlerOf } from '../src/next-request.js';
import { fakeCapybara, listen, until } from './helpers.js';

const META = Symbol.for('NextInternalRequestMeta');
let app: string;

// As Next.js 16.4.2 writes it; the key is made up.
const MANIFEST = {
  node: {
    '6004959dc7f80b909ef84d640a8206f28d0be97aca': { workers: {}, filename: 'examples/shop/app/server/actions.ts', exportedName: 'reserve' },
    '40aa': { workers: {}, filename: 'examples/shop/app/server/actions.ts', exportedName: '$$RSC_SERVER_ACTION_0' },
  },
  edge: {},
  encryptionKey: 'bm90LWEtcmVhbC1rZXk=',
};

const request = (headers: Record<string, string>, more: object = {}) => ({ headers, method: 'GET', url: '/', ...more }) as unknown as IncomingMessage;

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), 'capybara-next-'));
  mkdirSync(join(app, 'app/server'), { recursive: true });
  mkdirSync(join(app, '.next/dev/server'), { recursive: true });
  writeFileSync(join(app, 'app/server/actions.ts'), '');
  writeFileSync(join(app, '.next/dev/server/server-reference-manifest.json'), JSON.stringify(MANIFEST));
  vi.spyOn(process, 'cwd').mockReturnValue(app);
});

afterEach(() => {
  getActiveClient()?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(app, { recursive: true, force: true });
});

describe('what answers a request', () => {
  it('by its headers', () => {
    expect(handlerOf(request({ rsc: '1' }))).toEqual({ kind: 'rsc' });
    expect(handlerOf(request({ rsc: '1', 'next-router-prefetch': '1' }))).toEqual({ kind: 'prefetch' });
    expect(handlerOf(request({}))).toEqual({ kind: 'other' });
  });

  it('a server action, by its name and its file in the app, in a monorepo too', () => {
    expect(handlerOf(request({ 'next-action': '6004959dc7f80b909ef84d640a8206f28d0be97aca' }))).toEqual({ kind: 'action', name: 'reserve', file: 'app/server/actions.ts' });
    expect(handlerOf(request({ 'next-action': '40aa' }))).toEqual({ kind: 'action', file: 'app/server/actions.ts' });
    expect(handlerOf(request({ 'next-action': 'unknown' }))).toEqual({ kind: 'action' });
  });

  it('with the route Next.js matched', () => {
    const definition = { kind: 'APP_PAGE', page: '/shop/[id]/page', pathname: '/shop/[id]', filename: join(app, 'app/shop/[id]/page.tsx') };
    expect(handlerOf(request({}, { [META]: { match: { definition } } }))).toEqual({ kind: 'page', route: '/shop/[id]', file: 'app/shop/[id]/page.tsx' });
    expect(handlerOf(request({ rsc: '1' }, { [META]: { match: { definition } } }))).toMatchObject({ kind: 'rsc', route: '/shop/[id]' });
    expect(handlerOf(request({}, { [META]: { match: { definition: { ...definition, kind: 'APP_ROUTE', filename: '/elsewhere/route.ts' } } } }))).toEqual({ kind: 'route', route: '/shop/[id]' });
  });

  it('still by its headers when what Next.js keeps has another shape', () => {
    for (const meta of [undefined, null, 3, {}, { match: null }, { match: { definition: 'page' } }, { match: { definition: { kind: 7, filename: 7 } } }]) {
      expect(handlerOf(request({ rsc: '1' }, { [META]: meta }))).toMatchObject({ kind: 'rsc' });
    }
    writeFileSync(join(app, '.next/dev/server/server-reference-manifest.json'), '{"node": 3');
    expect(handlerOf(request({ 'next-action': '40aa' }))).toEqual({ kind: 'action' });
  });
});

describe('a Next.js server', () => {
  it('tells of its actions, its data cache and its errors, never of its key nor its own lines', async () => {
    const capybara = await fakeCapybara();
    vi.stubEnv('NODE_ENV', 'development');
    register({ port: capybara.port });
    const thrown = new Error('not a cart');
    const upstream = await listen((_, response) => void response.end('{}'));
    const { url, close } = await listen(async (incoming, response) => {
      await fetch(`${upstream.url}/stock`);
      Object.assign(incoming, {
        fetchMetrics: [
          { url: `${upstream.url}/stock`, method: 'GET', status: 200, start: Date.now() - 5, end: Date.now(), cacheStatus: 'skip', cacheReason: 'cache: no-store' },
          { url: `${upstream.url}/prices`, method: 'GET', status: 200, start: Date.now() - 2, end: Date.now() - 1, cacheStatus: 'hit', cacheReason: 'revalidate: 60' },
          { nonsense: true },
        ],
      });
      console.error('\u001b[31m\u001b[1m⨯\u001b[22m\u001b[39m', thrown);
      onRequestError(thrown, {}, { routePath: '/shop', routeType: 'render' });
      console.log(' \u001b[32m✓\u001b[39m Compiled in 3ms');
      console.log(' GET /shop \u001b[32m200\u001b[39m in 12ms');
      console.warn('\u001b[33m⚠\u001b[39m fetch without a cache');
      console.log('the app’s');
      response.end('ok');
    });
    const answer = await fetch(`${url}/shop`, { method: 'POST', headers: { 'next-action': '6004959dc7f80b909ef84d640a8206f28d0be97aca', 'x-nextjs-request-id': 'n1' } });
    await answer.text();
    await until(() => capybara.of('network.server').length >= 3, 'what the server says');

    const requests = capybara.of('network.request');
    const incoming = requests.find((one) => one.incoming && one.url === `${url}/shop`)!;
    expect(incoming.linkId).toBe('n1');
    const told = (id: string) => Object.assign({}, ...capybara.of('network.server').filter((one) => one.id === id));
    expect(told(incoming.id).handler).toEqual({ kind: 'action', name: 'reserve', file: 'app/server/actions.ts' });

    const made = requests.filter((one) => one.during === incoming.id);
    expect(made.map((one) => [one.url, told(one.id).cache])).toEqual([
      [`${upstream.url}/stock`, { status: 'skip', reason: 'cache: no-store' }],
      [`${upstream.url}/prices`, { status: 'hit', reason: 'revalidate: 60' }],
    ]);
    const logs = capybara.of('log');
    expect(logs.map((log) => log.source)).toEqual(['uncaught', 'console', 'console']);
    expect(logs.every((log) => log.during === incoming.id)).toBe(true);
    expect(JSON.stringify(capybara.events)).not.toContain(MANIFEST.encryptionKey);

    await close();
    await upstream.close();
    await capybara.close();
  });

  it('is left alone in the edge runtime and in production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    expect(register()).toBeUndefined();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NODE_ENV', 'production');
    expect(register()).toBeUndefined();
  });
});

describe('withCapybara', () => {
  it('adds its header in development, and keeps the app’s', async () => {
    const own = { source: '/a', headers: [{ key: 'X-A', value: '1' }] };
    vi.stubEnv('NODE_ENV', 'development');
    const config = withCapybara({ reactStrictMode: true, headers: async () => [own] });
    expect(config.reactStrictMode).toBe(true);
    expect(await config.headers()).toEqual([{ source: '/:path*', headers: [{ key: 'Document-Policy', value: 'js-profiling' }] }, own]);
    vi.stubEnv('NODE_ENV', 'production');
    const built = { headers: async () => [own] };
    expect(withCapybara(built)).toBe(built);
  });
});
