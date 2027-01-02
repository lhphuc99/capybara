import type { ClientRequest, IncomingMessage } from 'node:http';
import type { PluginContext } from '@capybara-devtools/core';
import { listen } from './channels.js';
import { current } from './context.js';
import type { Framework } from './incoming.js';
import { headersOf, messageOf, newId, type NodeSettings } from './settings.js';

/** Node tells of a request a server makes, not of its body. */
const NO_BODY = { kind: 'unknown', summary: 'Not recorded on a server' } as const;

interface Started {
  id: string;
  start: number;
  answered?: boolean;
}

/** undici's own request, as its channels hand it on from the first to the last. */
interface UndiciRequest {
  origin?: string | URL;
  method: string;
  path: string;
  headers?: string | Array<string | string[]>;
  upgrade?: unknown;
}

/** Records the requests the server makes: fetch, and everything over `http.request`, as axios and got. */
export function recordOutgoing(ctx: PluginContext, settings: NodeSettings, framework: Framework = {}): () => void {
  const requests = new WeakMap<object, Started>();
  const begin = (key: object, initiator: 'fetch' | 'http', method: string, url: string, headers: Record<string, string>) => {
    if (isCapybara(url, settings) || settings.ignored(url) || (!current() && framework.own?.(url))) return;
    const started = { id: newId(), start: performance.now() };
    requests.set(key, started);
    ctx.emit('network.request', { id: started.id, initiator, method, url, headers: settings.redact(headers) });
    framework.made?.(started.id, method, url);
  };
  const answer = (key: object, status: number, statusText: string | undefined, headers: Record<string, string>) => {
    const started = requests.get(key);
    if (!started || started.answered) return;
    started.answered = true;
    ctx.emit('network.response', { id: started.id, status, ...(statusText && { statusText }), headers: settings.redact(headers), body: NO_BODY, duration: performance.now() - started.start });
  };
  const fail = (key: object, error: unknown) => {
    const started = requests.get(key);
    if (!started || started.answered) return;
    started.answered = true;
    const aborted = (error as { name?: string } | undefined)?.name === 'AbortError';
    ctx.emit('network.error', { id: started.id, message: messageOf(error), duration: performance.now() - started.start, aborted });
  };
  const stops = [
    listen<{ request: UndiciRequest }>('undici:request:create', ({ request }) => {
      // A WebSocket's handshake is not a request of the app's.
      if (request.upgrade) return;
      begin(request, 'fetch', request.method, `${String(request.origin ?? '').replace(/\/$/, '')}${request.path}`, undiciHeaders(request.headers));
    }),
    listen<{ request: object; response: { statusCode: number; statusText?: string; headers?: Buffer[] } }>('undici:request:headers', ({ request, response }) => {
      answer(request, response.statusCode, response.statusText, undiciHeaders(response.headers?.map(String)));
    }),
    listen<{ request: object; error: unknown }>('undici:request:error', ({ request, error }) => fail(request, error)),
    listen<{ request: ClientRequest }>('http.client.request.start', ({ request }) => {
      if (request.getHeader('upgrade')) return;
      const host = request.getHeader('host') ?? request.host;
      begin(request, 'http', request.method, `${request.protocol}//${String(host)}${request.path}`, headersOf(request.getHeaders()));
    }),
    listen<{ request: object; response: IncomingMessage }>('http.client.response.finish', ({ request, response }) => {
      answer(request, response.statusCode ?? 0, response.statusMessage, headersOf(response.headers));
    }),
    listen<{ request: object; error: unknown }>('http.client.request.error', ({ request, error }) => fail(request, error)),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

function isCapybara(url: string, { capybara }: NodeSettings): boolean {
  try {
    const { hostname, port, pathname } = new URL(url);
    return Number(port) === capybara.port && (hostname === capybara.host || pathname === '/client');
  } catch {
    return false;
  }
}

/** Names and values in turn; undici 5, in Node 20 and before, has one text of lines. */
function undiciHeaders(headers: string | Array<string | string[]> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: string) => {
    const key = name.toLowerCase();
    out[key] = key in out ? `${out[key]}, ${value}` : value;
  };
  if (typeof headers === 'string') {
    for (const line of headers.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon > 0) add(line.slice(0, colon), line.slice(colon + 1).trim());
    }
  } else if (headers) for (let i = 0; i + 1 < headers.length; i += 2) add(String(headers[i]), [headers[i + 1]!].flat().join(', '));
  return out;
}
