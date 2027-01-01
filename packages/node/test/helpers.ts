import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import type { EventKind, EventPayloads, SessionInfo } from '@capybara-devtools/protocol';

export interface Received {
  seq: number;
  ts: number;
  kind: EventKind;
  payload: any;
}

/** What an SDK connects to: takes the session's events as Capybara's server does. */
export async function fakeCapybara() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const events: Received[] = [];
  const sessions: SessionInfo[] = [];
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t === 'hello') {
        sessions.push(message.session);
        socket.send(JSON.stringify({ t: 'welcome', lastSeq: 0 }));
      }
      if (message.t === 'events') events.push(...message.events);
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    events,
    sessions,
    of: <K extends EventKind>(kind: K) => events.filter((event) => event.kind === kind).map((event) => event.payload as EventPayloads[K]),
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise((done) => server.close(done));
    },
  };
}

export async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      if (server.listening) await new Promise((done) => server.close(done));
    },
  };
}

export async function until(test: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 3_000;
  while (!test()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 5));
  }
}
