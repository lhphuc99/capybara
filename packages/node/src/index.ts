import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { basename, join } from 'node:path';
import { consolePlugin, createClient, getActiveClient, type CapybaraClient, type Plugin } from '@capybara-devtools/core';
import { CLIENT_PATH, DEFAULT_PORT, NODE_SDK } from '@capybara-devtools/protocol';
import { current } from './context.js';
import { errorsPlugin } from './errors.js';
import { recordIncoming, type Framework } from './incoming.js';
import { recordOutgoing } from './outgoing.js';
import type { NodeSettings } from './settings.js';

export const SDK_VERSION = '0.11.1';

export interface NodeInitOptions {
  /** Shown in the session picker. Defaults to the name in the package.json of the folder the server runs in. */
  appName?: string;
  /** The computer Capybara runs on. Defaults to this one. */
  host?: string;
  /** Port the Capybara server listens on. Defaults to `CAPYBARA_PORT`, or 7357. */
  port?: number;
  /** Pass false to skip setup. */
  enabled?: boolean;
  /** Run with `NODE_ENV=production` too. Off by default, so an `init()` left in never runs on a real server. */
  allowProduction?: boolean;
  /** Connect at once, rather than with the first request a server of this process is asked: for a script or a worker. */
  eager?: boolean;
  /** Requests whose address contains one of these strings or matches one of these patterns are not recorded. */
  ignore?: Array<string | RegExp>;
  /** Record console output and uncaught errors. Default true. */
  logs?: boolean;
  /** Record the requests the server is asked and those it makes. Default true. */
  network?: boolean | { redactHeaders?: string[] };
  /** Add an id to each answer's `Server-Timing`, by which Capybara finds what the server did for a request of the page. Default true. */
  link?: boolean;
  /** Tell where in the code each log was written. Default true. */
  callSites?: boolean;
}

/** What a framework's own entry point adds to `init`. */
export interface FrameworkSetup {
  framework?: Framework;
  /** Its dev server opens source files in the editor. */
  opensFiles?: boolean;
  /** Whether a line is the framework's own, printed through the console, and left out. */
  ownLine?: (args: unknown[]) => boolean;
}

/** Starts recording this process for Capybara. Does nothing with `NODE_ENV=production`, and the second time it is called. */
export function init(options: NodeInitOptions = {}, setup: FrameworkSetup = {}): CapybaraClient | undefined {
  if (options.enabled === false) return undefined;
  if (process.env.NODE_ENV === 'production' && !options.allowProduction) return undefined;
  const existing = getActiveClient();
  if (existing) return existing;

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? (Number(process.env.CAPYBARA_PORT) || DEFAULT_PORT);
  const network = typeof options.network === 'object' ? options.network : {};
  const redacted = new Set(network.redactHeaders?.map((name) => name.toLowerCase()));
  const settings: NodeSettings = {
    link: options.link !== false,
    capybara: { host, port },
    ignored: (url) =>
      (options.ignore ?? []).some((pattern) => {
        if (typeof pattern === 'string') return url.includes(pattern);
        pattern.lastIndex = 0;
        return pattern.test(url);
      }),
    redact: (headers) => (redacted.size === 0 ? headers : Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, redacted.has(name.toLowerCase()) ? '[redacted]' : value]))),
  };

  const open = new Set<Server>();
  const asked = (server: Server, origin: string) => {
    const serves = (client.session.serves ??= []);
    if (!serves.includes(origin) && serves.length < 20) {
      serves.push(origin);
      client.announce();
    }
    if (!open.has(server)) {
      open.add(server);
      // A socket keeps the process running: once nothing is served any more, a test or a script can end.
      server.once('close', () => {
        open.delete(server);
        if (open.size === 0 && !options.eager) client.disconnect();
      });
    }
    client.connect();
  };

  const plugins: Plugin[] = [];
  if (options.logs !== false) plugins.push(consolePlugin({ ignore: setup.ownLine && [setup.ownLine], callSites: options.callSites !== false }), errorsPlugin());
  if (options.network !== false) {
    plugins.push({
      name: 'network',
      setup(ctx) {
        const stops = [recordIncoming(ctx, settings, { asked }, setup.framework), recordOutgoing(ctx, settings, setup.framework)];
        return () => {
          for (const stop of stops) stop();
        };
      },
    });
  }
  const client: CapybaraClient = createClient({
    url: `ws://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}${CLIENT_PATH}`,
    session: {
      appName: options.appName ?? packageName(process.cwd()) ?? basename(process.cwd()),
      platform: 'node',
      sdk: { name: NODE_SDK, version: SDK_VERSION },
      runtime: `Node ${process.versions.node}`,
      root: process.cwd(),
      pid: process.pid,
      ...(setup.opensFiles && { opensFiles: true }),
    },
    plugins,
    callSites: options.callSites !== false,
    lazy: !options.eager,
    context: () => {
      const handling = current();
      return handling && { during: handling.id };
    },
  });
  return client;
}

function packageName(folder: string): string | undefined {
  try {
    const { name } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name?: unknown };
    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}

export { getActiveClient } from '@capybara-devtools/core';
export { reportError } from './errors.js';
export type { CapybaraClient } from '@capybara-devtools/core';
