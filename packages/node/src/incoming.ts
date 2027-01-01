import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PluginContext } from '@capybara-devtools/core';
import type { RequestHandler } from '@capybara-devtools/protocol';
import { listen } from './channels.js';
import { enter } from './context.js';
import { onHeaders } from './link.js';
import { headersOf, newId, type NodeSettings } from './settings.js';

/** What a framework can say of a request: as it comes, by its headers, and more once it is answered. */
export interface Framework {
  begin?(request: IncomingMessage): { handler?: RequestHandler; linkId?: string };
  end?(request: IncomingMessage, id: string, ctx: PluginContext): { handler?: RequestHandler };
  /** A request the server made, for no request it was asked, that is the framework's rather than the app's. */
  own?(url: string): boolean;
  /** A request the server made. */
  made?(id: string, method: string, url: string): void;
}

/** What a dev server serves of its own, many per page: its modules, its tools. */
const DEV_SERVER = [/^\/_next\//, /^\/__nextjs/, /^\/@(?:vite|id|fs|react-refresh)\b/, /^\/node_modules\//, /^\/\.well-known\/appspecific\//, /^\/favicon\.ico$/];

export interface Servers {
  /** A server of this process was asked something, at this origin. */
  asked(server: Server, origin: string): void;
}

/** Records each request the process's servers are asked, and marks what their handlers do as done for it. */
export function recordIncoming(ctx: PluginContext, settings: NodeSettings, servers: Servers, framework: Framework = {}): () => void {
  return listen<{ request: IncomingMessage; response: ServerResponse; server: Server }>('http.server.request.start', ({ request, response, server }) => {
    const path = request.url ?? '/';
    const secure = (request.socket as { encrypted?: boolean }).encrypted === true;
    const origin = `${secure ? 'https' : 'http'}://${request.headers.host ?? `localhost:${request.socket.localPort ?? ''}`}`;
    servers.asked(server, origin);
    const url = `${origin}${path}`;
    // What the last request on this connection was for is over.
    enter(undefined);
    if (DEV_SERVER.some((pattern) => pattern.test(path)) || settings.ignored(url)) return;
    const id = newId();
    const start = performance.now();
    const method = request.method ?? 'GET';
    const told = framework.begin?.(request);
    ctx.emit('network.request', {
      id,
      initiator: 'other',
      method,
      url,
      headers: settings.redact(headersOf(request.headers)),
      incoming: true,
      ...(told?.linkId && { linkId: told.linkId }),
    });
    if (told?.handler) ctx.emit('network.server', { id, handler: told.handler });
    let headersAt: number | undefined;
    onHeaders(response, settings.link ? id : undefined, () => (headersAt = performance.now() - start));
    enter({ id });
    response.once('close', () => {
      try {
        const duration = performance.now() - start;
        const more = framework.end?.(request, id, ctx);
        if (more?.handler) ctx.emit('network.server', { id, handler: more.handler });
        if (!response.writableFinished) {
          ctx.emit('network.error', { id, message: 'The client went away before the answer was all sent', duration, aborted: true, ...(response.headersSent && { status: response.statusCode }) });
          return;
        }
        ctx.emit('network.response', {
          id,
          status: response.statusCode,
          ...(response.statusMessage && { statusText: response.statusMessage }),
          headers: settings.redact(headersOf(response.getHeaders())),
          ...(headersAt !== undefined && { headersAt }),
          duration,
        });
      } catch {
        // never surface SDK failures to the app
      }
    });
  });
}
