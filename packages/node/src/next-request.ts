import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isAbsolute, join, relative } from 'node:path';
import type { PluginContext } from '@capybara-devtools/core';
import type { RequestHandler } from '@capybara-devtools/protocol';
import { current } from './context.js';
import type { Framework } from './incoming.js';
import { newId } from './settings.js';

// What Next.js knows of a request. Its request headers are public; the rest is Next.js's own (checked with 16.4), so
// each source is read on its own and its absence only leaves something out.

/** Next.js's development server, telling the records of its requests apart. */
export function nextFramework(): Framework {
  return {
    made: noteRequest,
    // It looks for newer versions of itself, and tells its makers how it is used.
    own: (url) => /^https:\/\/(?:telemetry\.nextjs\.org|registry\.npmjs\.org)\//.test(url),
    begin(request) {
      const handler = byHeaders(request);
      // Given in development to each navigation and server action of the client router.
      const linkId = header(request, 'x-nextjs-request-id');
      return { ...(handler && { handler }), ...(linkId && { linkId }) };
    },
    end(request, id, ctx) {
      recordCached(request, id, ctx);
      const handler = handlerOf(request);
      return handler.kind === 'other' && !handler.route ? {} : { handler };
    },
  };
}

const header = (request: IncomingMessage, name: string) => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

function byHeaders(request: IncomingMessage): RequestHandler | undefined {
  const action = header(request, 'next-action');
  if (action) return { kind: 'action', ...actionOf(action) };
  if (header(request, 'next-router-prefetch')) return { kind: 'prefetch' };
  if (header(request, 'rsc')) return { kind: 'rsc' };
  return undefined;
}

const KINDS: Record<string, RequestHandler['kind']> = { APP_PAGE: 'page', APP_ROUTE: 'route', PAGES: 'page', PAGES_API: 'route', IMAGE: 'asset' };

/** With the route that matched, which Next.js keeps on the request. */
export function handlerOf(request: IncomingMessage): RequestHandler {
  const known = byHeaders(request);
  try {
    const meta = (request as unknown as Record<symbol, { match?: { definition?: { kind?: string; pathname?: string; filename?: string } } } | undefined>)[Symbol.for('NextInternalRequestMeta')];
    const match = meta?.match?.definition;
    if (!match) return known ?? { kind: 'other' };
    const file = known?.file ?? (typeof match.filename === 'string' ? shown(match.filename) : undefined);
    return { kind: known?.kind ?? KINDS[match.kind ?? ''] ?? 'other', ...(match.pathname && { route: match.pathname }), ...(known?.name && { name: known.name }), ...(file && { file }) };
  } catch {
    return known ?? { kind: 'other' };
  }
}

/** From the app's folder, as its own files are; a path elsewhere says nothing more than its name. */
function shown(file: string): string | undefined {
  const path = isAbsolute(file) ? relative(process.cwd(), file) : file;
  // The compiled one is no file of the app's.
  return path.startsWith('..') || path.startsWith('.next') ? undefined : path;
}

/** The manifest's are from the root of the repository, which is above the app's folder in a monorepo. */
function inApp(file: string): string {
  const parts = file.split('/');
  for (let i = 0; i < parts.length; i++) {
    const path = parts.slice(i).join('/');
    if (existsSync(join(process.cwd(), path))) return path;
  }
  return file;
}

const MANIFESTS = ['.next/dev/server/server-reference-manifest.json', '.next/server/server-reference-manifest.json'];
let actions: { file: string; changed: number; named: Map<string, { name?: string; file?: string }> } | undefined;

/**
 * A server action's function and file, by the id its request carries. Of Next.js's manifest only those two are read:
 * it also holds the key the actions' arguments are encrypted with.
 */
function actionOf(id: string): { name?: string; file?: string } {
  try {
    for (const name of MANIFESTS) {
      const file = join(process.cwd(), name);
      const changed = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (changed === undefined) continue;
      if (actions?.file !== file || actions.changed !== changed) {
        const { node } = JSON.parse(readFileSync(file, 'utf8')) as { node?: Record<string, { filename?: unknown; exportedName?: unknown }> };
        const named = new Map<string, { name?: string; file?: string }>();
        for (const [key, entry] of Object.entries(node ?? {})) {
          const { exportedName, filename } = entry;
          named.set(key, {
            // One written inside a component has no name of its own.
            ...(typeof exportedName === 'string' && !exportedName.startsWith('$$') && { name: exportedName }),
            ...(typeof filename === 'string' && { file: inApp(filename) }),
          });
        }
        actions = { file, changed, named };
      }
      return actions.named.get(id) ?? {};
    }
  } catch {
    // no manifest, or another shape
  }
  return {};
}

interface FetchMetric {
  url: string;
  method: string;
  status: number;
  start: number;
  end: number;
  cacheStatus: string;
  cacheReason?: string;
}

/** Ids of the requests each incoming one made, for the cache state Next.js tells of only once it is answered. */
const made = new Map<string, Array<{ id: string; method: string; url: string }>>();

function noteRequest(id: string, method: string, url: string): void {
  const handling = current();
  if (!handling) return;
  const list = made.get(handling.id) ?? [];
  list.push({ id, method, url });
  made.set(handling.id, list);
  if (made.size > 200) made.delete(made.keys().next().value!);
}

/** What its data cache did with each fetch of the request; one it answered never left the server, so only this tells of it. */
function recordCached(request: IncomingMessage, during: string, ctx: PluginContext): void {
  const sent = made.get(during) ?? [];
  made.delete(during);
  const { fetchMetrics } = request as { fetchMetrics?: FetchMetric[] };
  if (!Array.isArray(fetchMetrics)) return;
  for (const metric of fetchMetrics) {
    if (typeof metric?.url !== 'string' || typeof metric.cacheStatus !== 'string') continue;
    const method = metric.method || 'GET';
    const cache = { status: metric.cacheStatus, ...(metric.cacheReason && { reason: metric.cacheReason }) };
    const index = sent.findIndex((one) => one.method === method && same(one.url, metric.url));
    if (index >= 0) {
      const [one] = sent.splice(index, 1);
      ctx.emit('network.server', { id: one!.id, cache });
      continue;
    }
    const id = newId();
    // Next.js times them by the epoch.
    const at = typeof metric.start === 'number' && metric.start > 1e12 ? metric.start : Date.now();
    const duration = Math.max(0, (metric.end ?? 0) - (metric.start ?? 0));
    ctx.emit('network.request', { id, initiator: 'fetch', method, url: metric.url, headers: {}, during }, at);
    ctx.emit('network.server', { id, cache }, at);
    ctx.emit('network.response', { id, status: metric.status, headers: {}, body: { kind: 'unknown', summary: 'Not recorded on a server' }, duration }, at + duration);
  }
}

const same = (a: string, b: string) => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
};
