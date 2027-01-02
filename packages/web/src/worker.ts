import { consolePlugin, createClient, getActiveClient, networkPlugin, timeTasks, type CapybaraClient, type NetworkPluginOptions, type Plugin } from '@capybara-devtools/core';
import { CLIENT_PATH, DEFAULT_PORT } from '@capybara-devtools/protocol';
import { windowErrorsPlugin } from './errors.js';
import { SDK_VERSION } from './version.js';
import { WORKER_KEY, workersPlugin, type WorkerPage } from './workers.js';

export interface WorkerInitOptions {
  /** What its entries are tagged with: by default what `new Worker(url, { name })` says, else its file's name. */
  name?: string;
  /** Shown when the page that made the worker does not run the SDK: the worker is then an app of its own. */
  appName?: string;
  /** Machine and port Capybara runs on, for such a worker; one of a page with the SDK connects where the page does. */
  host?: string;
  port?: number;
  /** Pass false to skip setup. */
  enabled?: boolean;
  /** Run in a production build too. Off by default. */
  allowProduction?: boolean;
  /** Capture console output and uncaught errors. Default true. */
  logs?: boolean;
  network?: boolean | NetworkPluginOptions;
  /** Tell where in the code each log and request was made. Default true. */
  callSites?: boolean;
  /** Time message handlers and timers that run for 50 ms or more. Default true. */
  tasks?: boolean;
}

declare const process: { env: { NODE_ENV?: string } };
declare const DedicatedWorkerGlobalScope: (new () => object) | undefined;

/** `search` of `/assets/search.worker-DBPFWhkQ.js`, without what bundlers add. Turbopack's files name no source. */
export function workerName(path: string): string {
  const file = decodeURIComponent(path.split('/').pop() ?? '');
  if (/^turbopack-worker-/.test(file)) return 'worker';
  const name = file
    .replace(/\.[cm]?[jt]sx?$/, '')
    .replace(/[-.](?=[\w-]*[A-Z\d])[\w-]{8}$/, '')
    .replace(/^_app-pages-browser_|_[cm]?[jt]sx?$/g, '');
  return name.replace(/[._-]worker$/, '') || 'worker';
}

/** How long a worker waits to hear from its page before it connects on its own. */
const PAGE_MS = 2_000;

/**
 * Records a dedicated worker, as the first thing it imports and calls: its logs, errors, requests and what runs for
 * long, in the session of the page that made it. Does nothing elsewhere, or in a production build.
 */
export function initWorker(options: WorkerInitOptions = {}): CapybaraClient | undefined {
  if (options.enabled === false || typeof DedicatedWorkerGlobalScope === 'undefined' || !(globalThis instanceof DedicatedWorkerGlobalScope)) return undefined;
  try {
    if (process.env.NODE_ENV === 'production' && !options.allowProduction) return undefined;
  } catch {
    // unbundled: there is no process
  }
  const existing = getActiveClient();
  if (existing) return existing;

  const scope = globalThis as unknown as { name?: string; postMessage(message: unknown): void; location: { href: string } };
  // Of a blob's, what made it.
  const at = new URL(scope.location.href.replace(/^blob:/, ''));
  const name = options.name || scope.name || (scope.location.href.startsWith('blob:') ? 'worker' : workerName(at.pathname));

  let known: (page: WorkerPage | undefined) => void;
  const page = new Promise<WorkerPage | undefined>((resolve) => (known = resolve));
  const plugins: Plugin[] = [workersPlugin(() => page)];
  if (options.logs !== false) plugins.push(consolePlugin({ callSites: options.callSites !== false }), windowErrorsPlugin());
  // Mock rules are the page's: what a worker asks goes out.
  if (options.network !== false) plugins.push(networkPlugin(typeof options.network === 'object' ? options.network : {}));
  if (options.tasks !== false) plugins.push({ name: 'tasks', setup: (ctx) => timeTasks(globalThis, (task) => ctx.emit('perf.task', task)) });

  const host = options.host ?? (at.hostname || 'localhost');
  // Before the plugins patch what it uses, and before the app listens.
  const native = { postMessage: scope.postMessage.bind(scope) };
  const onPage = (event: MessageEvent) => {
    if (event.data?.[WORKER_KEY] !== 'page') return;
    event.stopImmediatePropagation();
    globalThis.removeEventListener('message', onPage as EventListener);
    clearTimeout(alone);
    const { sessionId, url, timeOrigin } = event.data as WorkerPage;
    known({ sessionId, url, timeOrigin });
    client.connect({ sessionId, thread: { id: client.session.id, name, url: scope.location.href }, shift: performance.timeOrigin - timeOrigin }, url);
  };
  globalThis.addEventListener('message', onPage as EventListener);
  const alone = setTimeout(() => {
    globalThis.removeEventListener('message', onPage as EventListener);
    known(undefined);
    client.connect();
  }, PAGE_MS);
  const client = createClient({
    url: `ws://${host}:${options.port ?? DEFAULT_PORT}${CLIENT_PATH}`,
    session: {
      appName: options.appName ?? `${name} (worker)`,
      platform: 'web',
      sdk: { name: '@capybara-devtools/web', version: SDK_VERSION },
      url: at.href,
      userAgent: navigator.userAgent,
    },
    plugins,
    callSites: options.callSites !== false,
    lazy: true,
  });
  native.postMessage({ [WORKER_KEY]: 'hello' });
  return client;
}
