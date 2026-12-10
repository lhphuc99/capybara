import { describe, expect, it } from 'vitest';
import { devModules, networkGroupOf, type NetworkEntry } from '../src/index.js';

const entry = (id: string, url: string, extra: Partial<NetworkEntry> = {}): NetworkEntry => ({
  id,
  seq: 1,
  ts: 0,
  initiator: 'other',
  method: 'GET',
  url,
  requestHeaders: {},
  state: 'done',
  ...extra,
});

describe('groups of requests', () => {
  it('groups by what the browser loaded a request as, or by what made it', () => {
    expect(networkGroupOf({ resource: 'stylesheet', initiator: 'other' })).toBe('css');
    expect(networkGroupOf({ resource: 'eventsource', initiator: 'eventsource' })).toBe('fetch');
    expect(networkGroupOf({ initiator: 'xhr' })).toBe('fetch');
    expect(networkGroupOf({ initiator: 'websocket' })).toBe('ws');
    expect(networkGroupOf({ resource: 'manifest', initiator: 'other' })).toBe('other');
    expect(networkGroupOf({ initiator: 'beacon' })).toBe('other');
  });

  it('finds the modules of a dev server: the page’s own scripts and style sheets on a page Vite serves', () => {
    const page = 'http://localhost:5173/cart';
    const entries = [
      entry('doc', page, { resource: 'document' }),
      entry('client', 'http://localhost:5173/@vite/client', { resource: 'script' }),
      entry('app', 'http://localhost:5173/src/App.tsx', { resource: 'script' }),
      entry('css', 'http://localhost:5173/src/index.css', { resource: 'stylesheet' }),
      entry('cdn', 'https://cdn.example.com/lib.js', { resource: 'script' }),
      entry('api', 'http://localhost:5173/api/cart', { resource: 'fetch', initiator: 'fetch' }),
      // Vite's hot reload; the page's own sockets stay.
      entry('hmr', 'ws://localhost:5173/?token=x', { initiator: 'websocket', socket: { protocol: 'vite-hmr', messages: [], dropped: 0, sent: 0, received: 0, bytes: 0 } }),
      entry('live', 'ws://localhost:5173/live', { initiator: 'websocket', socket: { protocol: 'graphql-ws', messages: [], dropped: 0, sent: 0, received: 0, bytes: 0 } }),
    ];
    expect([...devModules(entries, page)]).toEqual(['client', 'app', 'css', 'hmr']);
    // A build served on its own has no dev server: its scripts stay.
    expect(devModules(entries.filter((item) => item.id !== 'client'), page).size).toBe(0);
    expect(devModules(entries, undefined).size).toBe(0);
  });
});
