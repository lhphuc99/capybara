import type { IncomingMessage, ServerResponse } from 'node:http';
import { deflateSync } from 'node:zlib';
import capybara from '@capybara-devtools/web/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { WebSocketServer } from 'ws';

const users = [
  { id: 1, name: 'Ada Lovelace', email: 'ada@example.com', role: 'admin' },
  { id: 2, name: 'Alan Turing', email: 'alan@example.com', role: 'editor' },
  { id: 3, name: 'Grace Hopper', email: 'grace@example.com', role: 'viewer' },
];

/** A small fake backend so the demo works without a network connection. */
function mockApi(): Plugin {
  return {
    name: 'mock-api',
    configureServer(server) {
      server.middlewares.use('/api', (req, res) => {
        void handle(req, res);
      });
      const sockets = new WebSocketServer({ noServer: true });
      sockets.on('connection', (socket) => {
        socket.send(JSON.stringify({ type: 'welcome', users: users.length }));
        socket.on('message', (data, isBinary) => {
          if (isBinary) socket.send(data, { binary: true });
          else socket.send(JSON.stringify({ type: 'echo', received: safeParse(data.toString()) }));
        });
      });
      // Vite's own HMR socket handles its upgrades separately, by subprotocol.
      server.httpServer?.on('upgrade', (req, socket, head) => {
        if (req.url?.startsWith('/api/socket')) sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws, req));
      });
    },
    // `vite build` then `vite preview` measures the production build against the same API.
    configurePreviewServer(server) {
      server.middlewares.use('/api', (req, res) => {
        void handle(req, res);
      });
    },
  };
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': Math.random().toString(36).slice(2, 10),
      ...headers,
    });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === '/users') return json(200, users);
  const userMatch = /^\/users\/(\d+)$/.exec(url.pathname);
  if (userMatch) {
    const user = users.find((u) => u.id === Number(userMatch[1]));
    return user ? json(200, user) : json(404, { error: 'User not found' });
  }
  if (url.pathname === '/login' && req.method === 'POST') {
    const body = await readBody(req);
    return json(
      200,
      { token: 'eyJhbGciOiJIUzI1NiJ9.demo.signature', user: users[0], received: safeParse(body) },
      { 'set-cookie': 'session=abc123; Path=/; HttpOnly' },
    );
  }
  if (url.pathname === '/slow') {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return json(200, { ok: true, waitedMs: 1_500 });
  }
  if (url.pathname === '/error') return json(500, { error: 'Internal Server Error', code: 'E_DB_TIMEOUT' });
  if (url.pathname === '/slow-image') {
    // A large picture that arrives late: with ?perf=lcp, the page's Largest Contentful Paint, which then needs improvement.
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
    return res.end(heroSvg());
  }
  if (url.pathname === '/photo') {
    // A photo of a given size, which the Performance tab's "what to fix" can find too large for where it is shown.
    const clamp = (value: string | null, fallback: number, max: number) => Math.min(Math.max(Number(value) || fallback, 16), max);
    const wait = Math.min(Math.max(Number(url.searchParams.get('delay')) || 0, 0), 5_000);
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    return res.end(photo(clamp(url.searchParams.get('w'), 400, 1_600), clamp(url.searchParams.get('h'), 300, 1_200)));
  }
  if (url.pathname === '/sse/messages' || url.pathname === '/sse/chat') {
    // An AI answer streamed as server-sent events, one word at a time: named events as some APIs send them
    // (/sse/messages), or unnamed ones whose JSON carries a type, ending with [DONE] (/sse/chat).
    const named = url.pathname === '/sse/messages';
    const words = 'Capybaras are the largest living rodents, and they spend much of the day in water.'.split(' ');
    const count = Math.min(Number(url.searchParams.get('words')) || words.length, 200);
    const every = Math.min(Number(url.searchParams.get('every')) || 150, 2_000);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      ...(!named && { 'x-vercel-ai-ui-message-stream': 'v1' }),
    });
    let closed = false;
    req.on('close', () => (closed = true));
    const send = (event: string | undefined, data: unknown) => {
      if (!closed) res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
    };
    if (named) {
      send('message_start', { type: 'message_start', message: { id: 'msg_demo', model: 'demo-model', role: 'assistant' } });
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    } else {
      send(undefined, { type: 'start', messageId: 'msg_demo' });
      send(undefined, { type: 'text-start', id: 'text-1' });
    }
    for (let i = 0; i < count && !closed; i++) {
      await new Promise((resolve) => setTimeout(resolve, every));
      const word = `${words[i % words.length]}${i < count - 1 ? ' ' : ''}`;
      if (named) {
        if (i % 5 === 4) send('ping', { type: 'ping' });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } });
      } else {
        send(undefined, { type: 'text-delta', id: 'text-1', delta: word });
      }
    }
    if (named) {
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: count } });
      send('message_stop', { type: 'message_stop' });
    } else {
      send(undefined, { type: 'text-end', id: 'text-1' });
      send(undefined, { type: 'finish' });
      send(undefined, '[DONE]');
    }
    return res.end();
  }
  if (url.pathname === '/sse/updates') {
    // For EventSource: price updates as named events with ids, a plain message, then the end of the response, after
    // which the browser connects again in 2 s with Last-Event-ID.
    const last = Number(req.headers['last-event-id']) || 0;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('retry: 2000\n\n');
    for (let i = 1; i <= 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const id = last + i;
      res.write(i === 4 ? `id: ${id}\ndata: {"note":"prices checked"}\n\n` : `id: ${id}\nevent: price\ndata: {"sku":"tea-0${i}","price":${(10 + id * 0.25).toFixed(2)}}\n\n`);
    }
    return res.end();
  }
  if (url.pathname === '/beacon' && req.method === 'POST') {
    await readBody(req);
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/stream') {
    // One line every 300 ms, as AI APIs stream an answer.
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const words = ['Capybaras', 'are', 'the', 'largest', 'living', 'rodents', 'in', 'the', 'world.'];
    for (const [index, word] of words.entries()) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      res.write(`${JSON.stringify({ index, word, done: index === words.length - 1 })}\n`);
    }
    return res.end();
  }
  return json(404, { error: `No mock for ${req.method} ${url.pathname}` });
}

/**
 * Tea bushes in rows, detailed enough to weigh about 45 KB: Chrome leaves images under 0.05 bits per pixel out of
 * LCP, taking them for placeholders, and a few shapes over 960 by 360 pixels would be one. Not more detailed than
 * that: thousands of shapes take long to draw without a GPU, as in headless Chrome.
 */
const photos = new Map<string, Buffer>();
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A PNG of noise, which no compression shrinks: its weight is what its size says. Made once for each size. */
function photo(width: number, height: number): Buffer {
  const key = `${width}x${height}`;
  const made = photos.get(key);
  if (made) return made;
  // Rows of RGB, each led by a filter byte of 0.
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  let seed = 7;
  for (let i = 0; i < raw.length; i++) {
    if (i % row === 0) continue;
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    raw[i] = seed >>> 24;
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  photos.set(key, png);
  return png;
}

/**
 * `?perf=nostore` sends the page with `Cache-Control: no-store`, which keeps the browser from restoring it from the
 * back/forward cache: go elsewhere and back, and the Performance tab says why the page loaded again.
 */
function noStore(): Plugin {
  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (/[?&]perf=[^&#]*\bnostore\b/.test(req.url ?? '')) {
      const set = res.setHeader.bind(res);
      // The dev server sets its own caching for the page later; this one stays.
      res.setHeader = ((name: string, value: number | string | readonly string[]) => set(name, name.toLowerCase() === 'cache-control' ? 'no-store' : value)) as typeof res.setHeader;
      set('Cache-Control', 'no-store');
    }
    next();
  };
  return {
    name: 'no-store',
    configureServer: (server) => void server.middlewares.use(handle),
    configurePreviewServer: (server) => void server.middlewares.use(handle),
  };
}

function heroSvg(): string {
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const leaves: string[] = [];
  for (let i = 0; i < 600; i++) {
    const x = (random() * 960).toFixed(1);
    const y = (120 + random() * 240).toFixed(1);
    leaves.push(`<ellipse cx="${x}" cy="${y}" rx="${(6 + random() * 12).toFixed(1)}" ry="${(4 + random() * 6).toFixed(1)}" fill="hsl(${Math.round(90 + random() * 50)} ${Math.round(35 + random() * 30)}% ${Math.round(28 + random() * 30)}%)"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="360" viewBox="0 0 960 360"><rect width="960" height="360" fill="#f6d9a8"/><circle cx="760" cy="80" r="50" fill="#f4a259"/>${leaves.join('')}</svg>`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The plugin runs init() first in the page while the dev server runs. VITE_CAPYBARA=1 keeps the SDK in a production
// build too (`vite build`, `vite preview`), e.g. to measure performance without the dev server's overhead.
// VITE_CAPYBARA_PORT matches a Capybara started with --port. VITE_CAPYBARA_PERFORMANCE=0 turns the Performance tab's
// measuring off, and VITE_CAPYBARA_PROFILE=0 the header that lets Chrome sample which functions ran, to compare the
// page with and without them.
const { VITE_CAPYBARA, VITE_CAPYBARA_PORT, VITE_CAPYBARA_PERFORMANCE, VITE_CAPYBARA_PROFILE } = process.env;

export default defineConfig({
  plugins: [
    react(),
    capybara({
      // VITE_CAPYBARA=0 serves the page without the SDK, as a page Capybara reads through Chrome.
      enabled: VITE_CAPYBARA !== '0',
      appName: 'Example web app',
      port: Number(VITE_CAPYBARA_PORT) || undefined,
      init: { performance: VITE_CAPYBARA_PERFORMANCE !== '0' },
      build: VITE_CAPYBARA === '1',
      profile: VITE_CAPYBARA_PROFILE !== '0',
    }),
    mockApi(),
    noStore(),
  ],
});
