import { getActiveClient, initClient, serialize, type CapybaraClient, type CommonInitOptions, type StorageAdapter, type StorageProvider } from '@capybara-devtools/core';
import { MAX_BODY_SIZE, STORAGE_PREVIEW_LENGTH, STORAGE_VALUE_LENGTH } from '@capybara-devtools/protocol';
import type { ReaderTools } from './storage-providers.js';
import { windowErrorsPlugin } from './errors.js';
import { webPerformance } from './performance.js';
import { cookieStorage, mockStore, webStorage } from './storage.js';
import { SDK_VERSION } from './version.js';
import { isWorkerError, workersPlugin } from './workers.js';

export { SDK_VERSION };

/** Traffic of a dev server's own tooling: Next.js error overlay requests and its HMR socket. */
const DEV_SERVER_NOISE = [/\/__nextjs_[\w-]+(\?|$)/, /\/_next\/(?:webpack-)?hmr(\?|$)/];
/** React's development build prints this on every page when the React DevTools extension is missing. */
const CONSOLE_NOISE = [/Download the React DevTools for a better development experience/];

export interface InitOptions extends CommonInitOptions {
  /** Shown in the session picker. Defaults to the page title. */
  appName?: string;
  /** Machine running `capybara`. Defaults to the hostname the page was loaded from. */
  host?: string;
  /** Pass false to skip setup, e.g. `enabled: import.meta.env.DEV`. */
  enabled?: boolean;
  /**
   * Run in a production build too, e.g. a staging build for testers. Off by default, so an `init()` left without
   * a dev check never runs for the app's users.
   */
  allowProduction?: boolean;
  /**
   * `false` turns storage off. An array adds adapters next to localStorage, sessionStorage, cookies, IndexedDB, Cache
   * Storage and service workers; an object can also leave those last three out.
   */
  storage?: boolean | StorageAdapter[] | StorageOptions;
}

export interface StorageOptions {
  /** Stores of the app's own, next to the page's. */
  adapters?: StorageAdapter[];
  /** `false` leaves IndexedDB out; `names` reads these databases where the browser cannot list them. */
  indexedDB?: boolean | { names: string[] };
  /** `false` leaves Cache Storage out. */
  cacheStorage?: boolean;
  /** `false` leaves the list of service workers out. */
  serviceWorkers?: boolean;
}

// Only typed here: the SDK has no Node types, and bundlers replace the expression before it runs.
declare const process: { env: { NODE_ENV?: string } };

/** Bundlers write the build mode into `process.env.NODE_ENV`; unbundled, there is no `process` and reading it throws. */
function isProductionBuild(): boolean {
  try {
    return process.env.NODE_ENV === 'production';
  } catch {
    return false;
  }
}

export function init(options: InitOptions = {}): CapybaraClient | undefined {
  // The window check makes this a no-op during server rendering, so the same entry works in Next.js.
  if (typeof window === 'undefined') return undefined;
  const production = isProductionBuild();
  const workers = workersPlugin(() => {
    const client = getActiveClient();
    return client && { sessionId: client.session.id, url: client.url, timeOrigin: performance.timeOrigin };
  });
  return initClient({ ...options, plugins: [workers, ...(options.plugins ?? [])] }, production, () => ({
    host: window.location.hostname || 'localhost',
    session: {
      appName: options.appName ?? (document.title || window.location.host || 'Web app'),
      platform: 'web',
      sdk: { name: '@capybara-devtools/web', version: SDK_VERSION },
      url: window.location.href,
      userAgent: navigator.userAgent,
    },
    errors: windowErrorsPlugin(isWorkerError),
    consoleNoise: CONSOLE_NOISE,
    networkNoise: [...DEV_SERVER_NOISE, ...metroSockets()],
    storage: options.storage === false ? undefined : [...defaultStorages(), ...(Array.isArray(options.storage) ? options.storage : (storageOptions(options).adapters ?? []))],
    storageProviders: options.storage === false ? undefined : defaultProviders(storageOptions(options)),
    performance: webPerformance(production, [...DEV_SERVER_NOISE, ...metroSockets()]),
    reload: () => window.location.reload(),
    // A chunk of its own, loaded once there is a rule: most pages never have one.
    mocks: { answers: () => import('./mock-answers.js'), store: sessionMocks() },
  }));
}

/** Reading `sessionStorage` throws in a sandboxed iframe and where site data is blocked. */
function sessionMocks() {
  try {
    return mockStore(window.sessionStorage);
  } catch {
    return undefined;
  }
}

function storageOptions(options: InitOptions): StorageOptions {
  return typeof options.storage === 'object' && !Array.isArray(options.storage) ? options.storage : {};
}

const readerTools: ReaderTools = {
  limits: { preview: STORAGE_PREVIEW_LENGTH, value: STORAGE_VALUE_LENGTH, body: MAX_BODY_SIZE },
  // A listing shows enough of a record to tell it; one read on its own shows all of it, as a logged value does.
  serialize: (value, size) => serialize(value, size === 'preview' ? { maxDepth: 3, maxKeys: 20, maxItems: 20, maxString: 200, maxNodes: 60 } : undefined),
};

function defaultProviders(options: StorageOptions): StorageProvider[] {
  const providers: StorageProvider[] = [];
  if (options.indexedDB !== false) {
    const names = typeof options.indexedDB === 'object' ? options.indexedDB : {};
    providers.push(lazyProvider('IndexedDB', (module) => module.indexedDbProvider(names, readerTools)));
  }
  if (options.cacheStorage !== false) providers.push(lazyProvider('Cache Storage', (module) => module.cacheStorageProvider(readerTools)));
  if (options.serviceWorkers !== false) providers.push(lazyProvider('Service workers', (module) => module.serviceWorkerProvider(readerTools)));
  return providers;
}

/**
 * Loads the readers when the Storage tab first lists the stores: a bundler puts them in a chunk of their own, so the
 * app's pages do not download them for every visit.
 */
function lazyProvider(name: string, make: (module: typeof import('./storage-providers.js')) => StorageProvider): StorageProvider {
  let provider: Promise<StorageProvider> | undefined;
  return {
    name,
    adapters: async () => {
      provider ??= import('./storage-providers.js').then(make);
      return (await provider).adapters();
    },
  };
}

function defaultStorages(): StorageAdapter[] {
  const adapters: StorageAdapter[] = [];
  // Reading these throws in sandboxed iframes and when site data is blocked.
  try {
    adapters.push(webStorage(window.localStorage, 'localStorage', 'Local Storage'));
  } catch {
    // unavailable
  }
  try {
    adapters.push(webStorage(window.sessionStorage, 'sessionStorage', 'Session Storage'));
  } catch {
    // unavailable
  }
  adapters.push(cookieStorage());
  return adapters;
}

/** With Expo web, Metro serves the page and also opens /hot and /message sockets on the same origin. */
function metroSockets(): RegExp[] {
  const host = window.location.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return host ? [new RegExp(`^wss?://${host}/(?:hot|message)(?:[/?]|$)`)] : [];
}

export {
  capybaraReduxEnhancer,
  connectReduxStore,
  getActiveClient,
  swrMiddleware,
  swrProvider,
  watchQueryClient,
  watchSWR,
  watchMobX,
  watchXState,
  watchZustand,
} from '@capybara-devtools/core';
export type {
  CapybaraClient,
  NetworkPluginOptions,
  PerformancePluginOptions,
  Plugin,
  QueryClientLike,
  ReduxStoreEnhancer,
  ReduxStoreLike,
  ReduxStoreOptions,
  StatePluginOptions,
  StorageAdapter,
  SWRCacheLike,
  SWRHandle,
  WatchQueryClientOptions,
  WatchSWROptions,
  MobxLike,
  WatchMobXOptions,
  WatchXStateOptions,
  WatchZustandOptions,
  XStateActorLike,
  ZustandStoreLike,
} from '@capybara-devtools/core';
export { cookieStorage, webStorage } from './storage.js';
