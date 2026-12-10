import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ViewerConnection } from '../src/mcp-connection.js';
import { createMcpServer } from '../src/mcp.js';
import { createServer, type CapybaraServer } from '../src/server.js';

const STORES = [
  { id: 'localStorage', label: 'Local Storage', readOnly: false, canClear: true },
  { id: 'idb:products', label: 'products', group: 'IndexedDB · shop', readOnly: false, canClear: true, paged: true, canAdd: false, note: 'version 2 · key path id' },
  {
    id: 'cache:v1',
    label: 'app-v1',
    group: 'Cache Storage',
    readOnly: true,
    canClear: false,
    paged: true,
    removable: true,
    removeAction: { label: 'Remove', warning: 'A service worker fetches it again.' },
    columns: [
      { id: 'status', label: 'Status' },
      { id: 'type', label: 'Type' },
    ],
  },
  { id: 'serviceWorkers', label: 'Service workers', readOnly: true, canClear: false, paged: true, removable: true, removeAction: { label: 'Unregister', warning: 'Gone after a reload.' } },
];
const SERIALIZED = JSON.stringify({ id: 2, made: { $t: 'date', v: '2026-01-02T00:00:00.000Z' }, sizes: { $t: 'map', entries: [['s', 1]], size: 1 } });
const PRODUCTS = [
  { key: 'n:1', keyLabel: '1', value: '{"id":1,"name":"Tea"}', size: 21, truncated: false },
  { key: 'n:2', keyLabel: '2', value: SERIALIZED, size: 40, truncated: false, readOnly: true, serialized: true },
  { key: 's:apiToken', keyLabel: 'apiToken', value: '"abc123"', size: 8, truncated: false },
  { key: 'n:4', keyLabel: '4', value: '{"note":"private"}', size: 18, truncated: false, secret: true },
];

let server: CapybaraServer;
let port: number;
let app: WebSocket;
const received: Array<{ method: string; params: any }> = [];
const closers: Array<() => unknown> = [];

beforeAll(async () => {
  server = createServer({ port: 0, host: '127.0.0.1', version: 'test' });
  ({ port } = await server.start());
  app = new WebSocket(`ws://127.0.0.1:${port}/client`);
  await new Promise((resolve) => app.once('open', resolve));
  app.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.t !== 'command' || message.plugin !== 'storage') return;
    const { method, params } = message;
    received.push({ method, params });
    let result: unknown = null;
    if (method === 'list') result = STORES;
    else if (method === 'entries') {
      if (params.adapter === 'idb:products') {
        const start = params.after === undefined ? 0 : PRODUCTS.findIndex((entry) => entry.key === params.after) + 1;
        const page = PRODUCTS.slice(start, start + (params.limit ?? 100));
        const last = page[page.length - 1];
        result = { entries: page, total: PRODUCTS.length, ...(start + page.length < PRODUCTS.length && last && { next: last.key }) };
      } else if (params.adapter === 'cache:v1') {
        result = { entries: [{ key: 'GET https://shop.test/logo.png', value: '{}', size: 1_234, truncated: false, readOnly: true, meta: { status: 200, type: 'image/png' } }], total: 1 };
      } else result = { entries: [], total: params.adapter === 'serviceWorkers' ? 1 : 0 };
    } else if (method === 'get') {
      result = PRODUCTS.find((entry) => entry.key === params.key) ?? (params.key.startsWith('GET ') || params.key.startsWith('https:') ? { key: params.key, value: '{}', size: 2, truncated: false, readOnly: true } : null);
    }
    app.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result }));
  });
  app.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'web-1', appName: 'Shop', platform: 'web', sdk: { name: 'test', version: '0' }, startedAt: 1, plugins: ['storage'] } }));
  await new Promise((resolve) => setTimeout(resolve, 50));
});

afterAll(async () => {
  for (const close of closers) await close();
  app.close();
  await server.close();
});

async function connect() {
  const connection = new ViewerConnection(port);
  const mcp = createMcpServer(connection, { version: 'test' });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientSide), mcp.connect(serverSide)]);
  closers.push(() => client.close(), () => connection.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
}

describe('storage through MCP: IndexedDB, Cache Storage and service workers', () => {
  it('lists the stores with their group, and counts a paged one without reading a page', async () => {
    const call = await connect();
    received.length = 0;
    expect((await call('get_storage')).text).toBe(
      [
        'Shop (session web-1) storage:',
        '- localStorage: Local Storage (0 keys)',
        '- idb:products: IndexedDB · shop › products (4 keys; values can be set, no key added; version 2 · key path id)',
        '- cache:v1: Cache Storage › app-v1 (1 key; read-only, but remove_storage removes one)',
        '- serviceWorkers: Service workers (1 key; read-only, but remove_storage unregisters one)',
      ].join('\n'),
    );
    expect(received.filter(({ method }) => method === 'entries').map(({ params }) => params)).toEqual([
      { adapter: 'localStorage' },
      { adapter: 'idb:products', limit: 0 },
      { adapter: 'cache:v1', limit: 0 },
      { adapter: 'serviceWorkers', limit: 0 },
    ]);
  });

  it('reads a store a page at a time, naming typed keys, showing what JSON cannot hold, and hiding secrets', async () => {
    const call = await connect();
    const first = (await call('get_storage', { adapter: 'idb:products', limit: 2 })).text;
    expect(first).toBe(
      [
        'Shop (session web-1) · idb:products: 2 of 4 keys match (the app sent 2, a page).',
        '- 1 · key n:1 (21 B): {"id":1,"name":"Tea"}',
        '- 2 · key n:2 (40 B): {id: 2, made: 2026-01-02T00:00:00.000Z, sizes: Map(1)}',
        'More: pass after="n:2" for the next page.',
      ].join('\n'),
    );
    const second = (await call('get_storage', { adapter: 'idb:products', limit: 2, after: 'n:2' })).text;
    expect(second).toContain('- apiToken · key s:apiToken (8 B): [hidden]');
    expect(second).toContain('- 4 · key n:4 (18 B): [hidden]');
    expect(second).not.toContain('More:');
    const full = (await call('get_storage', { adapter: 'idb:products', key: 'n:2' })).text;
    expect(full).toContain('2 · key n:2 (40 B):');
    expect(full).toContain("(it holds what JSON would change, so set_storage cannot write it back)");
    expect((await call('get_storage', { adapter: 'cache:v1' })).text).toContain('- GET https://shop.test/logo.png (1.2 KB) [status 200, type image/png]: {}');
  });

  it('writes only what JSON keeps, and removes a cached response or a service worker, which it cannot set', async () => {
    const call = await connect();
    received.length = 0;
    expect(await call('set_storage', { adapter: 'idb:products', key: 'n:2', value: '{"id":2}' })).toEqual({
      isError: true,
      text: 'n:2 holds what JSON would change (a Date, a Map, binary data); setting it from here would lose that, so it is not set.',
    });
    expect((await call('set_storage', { adapter: 'idb:products', key: 'n:1', value: '{"id":1,"name":"Green tea"}' })).isError).toBe(false);
    expect(await call('set_storage', { adapter: 'cache:v1', key: 'GET https://shop.test/logo.png', value: '{}' })).toEqual({ isError: true, text: 'app-v1 is read-only.' });
    expect((await call('remove_storage', { adapter: 'cache:v1', key: 'GET https://shop.test/logo.png' })).text).toBe(
      'Shop (session web-1) · cache:v1: removed GET https://shop.test/logo.png.',
    );
    expect((await call('remove_storage', { adapter: 'serviceWorkers', key: 'https://shop.test/' })).isError).toBe(false);
    expect(received.filter(({ method }) => ['set', 'remove'].includes(method))).toEqual([
      { method: 'set', params: { adapter: 'idb:products', key: 'n:1', value: '{"id":1,"name":"Green tea"}' } },
      { method: 'remove', params: { adapter: 'cache:v1', key: 'GET https://shop.test/logo.png' } },
      { method: 'remove', params: { adapter: 'serviceWorkers', key: 'https://shop.test/' } },
    ]);
  });
});
