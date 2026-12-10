import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { posix } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { openInEditor } from '../src/editor.js';
import { createServer } from '../src/server.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const lan = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

const NEXT_FILES = new Set(['/repo/examples/nextjs/app/page.tsx', '/repo/packages/ui/src/Button.tsx']);

/** A dev server as far as opening files goes: Vite's answers, Next.js's, or those of one that opens none. */
async function devServer(kind: 'vite' | 'next' | 'other') {
  const requested: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dev');
    requested.push(`${url.pathname}${url.search}`);
    if (kind === 'vite') {
      // Vite answers every path it does not know with the app's page.
      if (url.pathname === '/__open-in-editor') return void res.writeHead(200).end();
      return void res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><div id="root"></div>');
    }
    if (kind === 'next' && url.pathname === '/__nextjs_launch-editor') {
      // As Next.js does, a relative path from the app's folder: here examples/nextjs in a workspace.
      const file = url.searchParams.get('file') ?? '';
      const found = NEXT_FILES.has(posix.isAbsolute(file) ? file : posix.join('/repo/examples/nextjs', file));
      return found ? void res.writeHead(204).end() : void res.writeHead(404).end('Not Found');
    }
    res.writeHead(404, { 'content-type': 'text/html' }).end('<!doctype html><h1>404</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requested };
}

describe('opening a source file in the editor', () => {
  const signal = () => AbortSignal.timeout(5_000);

  it('asks Vite and Next.js each in its own way', async () => {
    const vite = await devServer('vite');
    await openInEditor(vite.origin, 'src/App.tsx', 12, 7, signal());
    expect(vite.requested.at(-1)).toBe('/__open-in-editor?file=src%2FApp.tsx%3A12%3A7');

    const next = await devServer('next');
    await openInEditor(next.origin, 'app/page.tsx', 3, undefined, signal());
    expect(next.requested).toEqual(['/__nextjs_launch-editor?file=app%2Fpage.tsx&line1=3&column1=1']);
  });

  it('opens a file Turbopack names from the root of a workspace, trying each folder above the app, then that one first', async () => {
    const next = await devServer('next');
    await openInEditor(next.origin, 'examples/nextjs/app/page.tsx', 30, 24, signal());
    expect(next.requested.map((path) => new URL(path, 'http://dev').searchParams.get('file'))).toEqual([
      'examples/nextjs/app/page.tsx',
      '../examples/nextjs/app/page.tsx',
      '../../examples/nextjs/app/page.tsx',
    ]);
    // A package of the workspace beside the app: the same root.
    next.requested.length = 0;
    await openInEditor(next.origin, 'packages/ui/src/Button.tsx', 3, 1, signal());
    expect(next.requested).toEqual(['/__nextjs_launch-editor?file=..%2F..%2Fpackages%2Fui%2Fsrc%2FButton.tsx&line1=3&column1=1']);
    await expect(openInEditor(next.origin, 'examples/nextjs/app/gone.tsx', 1, 1, signal())).rejects.toThrow('The dev server did not find examples/nextjs/app/gone.tsx');
  });

  it('asks the dev server on this computer for a page an Android emulator loaded from 10.0.2.2', async () => {
    const vite = await devServer('vite');
    const port = new URL(vite.origin).port;
    await openInEditor(`http://10.0.2.2:${port}`, 'src/App.tsx', 12, 7, signal());
    expect(vite.requested.at(-1)).toBe('/__open-in-editor?file=src%2FApp.tsx%3A12%3A7');
  });

  it('says when the dev server did not find the file, or opens no files', async () => {
    const next = await devServer('next');
    await expect(openInEditor(next.origin, 'app/gone.tsx', 1, 1, signal())).rejects.toThrow('The dev server did not find app/gone.tsx');
    const other = await devServer('other');
    await expect(openInEditor(other.origin, 'src/App.tsx', 1, 1, signal())).rejects.toThrow('no dev server that opens files');
    await expect(openInEditor(other.origin, '', 1, 1, signal())).rejects.toThrow('No file given');
    expect(other.requested).toHaveLength(2);
  });

  async function relay(options: { remoteUi?: boolean } = {}) {
    const server = createServer({ port: 0, host: options.remoteUi ? '0.0.0.0' : '127.0.0.1', version: 'test', ...options });
    const { port } = await server.start();
    cleanups.push(() => server.close());
    const open = (path: string, headers: Record<string, string> = {}, extra: WebSocket.ClientOptions = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, ...extra });
      cleanups.push(() => ws.terminate());
      const messages: any[] = [];
      ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
      return { ws, messages, opened: new Promise((resolve) => ws.once('open', resolve)) };
    };
    const app = async (id: string, url?: string) => {
      const client = open('/client');
      await client.opened;
      client.ws.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id, appName: 'Shop', platform: url ? 'web' : 'ios', sdk: { name: 'test', version: '0' }, startedAt: 1, ...(url && { url }) } }));
      await vi.waitFor(() => expect(client.messages.some((m) => m.t === 'welcome')).toBe(true));
    };
    const viewer = async (extra: WebSocket.ClientOptions = {}) => {
      const ui = open('/viewer', { origin: `http://127.0.0.1:${port}` }, extra);
      await ui.opened;
      await vi.waitFor(() => expect(ui.messages.some((m) => m.t === 'init')).toBe(true));
      const ask = async (message: Record<string, unknown>) => {
        ui.ws.send(JSON.stringify(message));
        await vi.waitFor(() => expect(ui.messages.some((m) => m.t === 'result' && m.id === message.id)).toBe(true), { timeout: 3_000 });
        return ui.messages.find((m) => m.t === 'result' && m.id === message.id);
      };
      return { ask, info: ui.messages.find((m) => m.t === 'init').server };
    };
    return { app, viewer };
  }

  it('is done for a viewer on this computer, for a page of this computer', async () => {
    const dev = await devServer('vite');
    const server = await relay();
    await server.app('web-1', `${dev.origin}/cart`);
    await server.app('app-1');
    const ui = await server.viewer();
    expect(ui.info.edit).toBe(true);
    expect(await ui.ask({ t: 'edit', id: 'e1', sessionId: 'web-1', file: 'src/pages/cart.tsx', line: 42, column: 11 })).toEqual({ t: 'result', id: 'e1', ok: true });
    expect(dev.requested.at(-1)).toBe('/__open-in-editor?file=src%2Fpages%2Fcart.tsx%3A42%3A11');
    expect(await ui.ask({ t: 'edit', id: 'e2', sessionId: 'app-1', file: 'App.tsx', line: 1, column: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('served from this computer') });
    expect(await ui.ask({ t: 'edit', id: 'e3', sessionId: 'nope', file: 'App.tsx', line: 1, column: 1 })).toMatchObject({ ok: false, error: 'This session is gone' });
  });

  it.skipIf(!lan)('is refused to a viewer on another device, even with remote UI', async () => {
    const dev = await devServer('vite');
    const server = await relay({ remoteUi: true });
    await server.app('web-1', `${dev.origin}/`);
    const device = await server.viewer({ localAddress: lan });
    expect(device.info.edit).toBe(false);
    expect(await device.ask({ t: 'edit', id: 'e1', sessionId: 'web-1', file: 'src/App.tsx', line: 1, column: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('Only the computer Capybara runs on') });
    expect(dev.requested).toEqual([]);
  });
});
