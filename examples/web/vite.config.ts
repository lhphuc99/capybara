import type { IncomingMessage, ServerResponse } from 'node:http';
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

// Lets Chrome sample the page's JavaScript, so the Performance tab says which functions ran in a slow interaction.
// VITE_CAPYBARA_PROFILE=0 serves the page without it, to measure without sampling.
const profiling = process.env.VITE_CAPYBARA_PROFILE === '0' ? {} : { 'Document-Policy': 'js-profiling' };

export default defineConfig({
  plugins: [react(), mockApi()],
  server: { headers: profiling },
  preview: { headers: profiling },
});
