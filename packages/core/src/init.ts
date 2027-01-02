import { CLIENT_PATH, DEFAULT_PORT } from '@capybara-devtools/protocol';
import type { StackKeyer } from './call-sites.js';
import { createClient, getActiveClient, isTurnedOff, type CapybaraClient, type ClientOptions, type Plugin } from './client.js';
import { appPlugin } from './plugins/app.js';
import { consolePlugin } from './plugins/console.js';
import { networkPlugin, type NetworkPluginOptions } from './plugins/network.js';
import { createMocks, type MockOptions } from './plugins/network/mock.js';
import { createResend } from './plugins/network/resend.js';
import { performancePlugin, type PerformancePlatform, type PerformancePluginOptions } from './plugins/performance/index.js';
import { statePlugin, type StatePluginOptions } from './plugins/state/index.js';
import { storagePlugin, type StorageAdapter, type StorageProvider } from './plugins/storage.js';

/** The options of `init()` on every platform; each SDK adds its own, and documents the defaults it picks. */
export interface CommonInitOptions {
  /** Shown in the session picker. */
  appName?: string;
  /** Machine running `capybara`. */
  host?: string;
  /** Port the Capybara server listens on, as set by `capybara --port` or `CAPYBARA_PORT`. Default 7357. */
  port?: number;
  /** Pass false to skip setup. */
  enabled?: boolean;
  /** Run in a release build too. Off by default, so an `init()` left without a dev check never runs for the app's users. */
  allowProduction?: boolean;
  /** Capture console output and uncaught errors. Default true. `callSites: false` leaves out where each line was logged. */
  logs?: boolean | { callSites?: boolean };
  network?: boolean | NetworkPluginOptions;
  /**
   * Where in the app's code logs and requests come from. `ignore` lists files whose frames are skipped, as an app's
   * own log wrapper, so the line that called the wrapper is shown: text matched anywhere in the file's path, or a
   * regular expression. `false` turns call sites off for logs and requests. Default on.
   */
  callSites?: false | { ignore?: Array<string | RegExp> };
  /** Show the app's Redux, Zustand, TanStack Query and SWR stores, and its React Context values. Default true. */
  state?: boolean | StatePluginOptions;
  /** Measure Web Vitals, slow interactions, long frames, resources and React render times. Default true where the platform can. */
  performance?: boolean | PerformancePluginOptions;
  plugins?: Plugin[];
}

/** What one platform adds to `init()`, read only once it goes ahead. */
export interface PlatformSetup {
  /** Where Capybara runs when `host` is not given. */
  host: string;
  session: ClientOptions['session'];
  /** Records uncaught errors the platform's way. */
  errors: Plugin;
  /** Console messages a framework prints on every start, left out. */
  consoleNoise?: RegExp[];
  /** Traffic of the platform's own dev tools, left out of the Network tab. */
  networkNoise: RegExp[];
  /** Without adapters or providers, the Storage tab is off. */
  storage?: StorageAdapter[];
  /** Stores found while the app runs, as the page's databases and caches. */
  storageProviders?: StorageProvider[];
  /** What the platform measures performance with; without it there is no performance plugin. */
  performance?: PerformancePlatform;
  /** Reloads the page or the app's JavaScript; without it the app cannot be reloaded from Capybara. */
  reload?: () => void;
  /**
   * Records images loaded where fetch and XHR do not see them, as React Native's <Image>: the failed ones, and with
   * `loads` those that loaded too. Part of the network plugin's options.
   */
  images?: (isIgnored: (url: string) => boolean, loads: boolean) => Plugin;
  /** How requests are answered as mock rules say, and where the rules are kept for the next load; without it nothing is mocked. */
  mocks?: MockOptions;
  /** Keys a log's stack cheaply on an engine where formatting stacks is dear, as Hermes. */
  stackKeyer?: StackKeyer;
}

/** The part of `init()` the SDKs share: whether to run, the plugins to turn on, and the connection. */
export function initClient(options: CommonInitOptions, production: boolean, platform: () => PlatformSetup): CapybaraClient | undefined {
  if (options.enabled === false) return undefined;
  if (production && !options.allowProduction) return undefined;
  if (isTurnedOff()) return undefined;
  // Hot reload re-runs the entry file; patching again would record everything twice.
  const existing = getActiveClient();
  if (existing) return existing;

  const setup = platform();
  const plugins: Plugin[] = [];
  if (options.logs !== false) {
    const logSites = typeof options.logs === 'object' ? options.logs.callSites !== false : true;
    plugins.push(consolePlugin({ ignore: setup.consoleNoise, callSites: logSites }), setup.errors);
  }
  if (options.network !== false) {
    const network = typeof options.network === 'object' ? options.network : {};
    const ignoreUrls = [...setup.networkNoise, ...(network.ignoreUrls ?? [])];
    // In a production build, an app mocked by mistake is somebody's app.
    const mock = setup.mocks && (network.mock ?? !production) ? createMocks(setup.mocks) : undefined;
    const resend = (network.resend ?? !production) ? createResend(network.redactHeaders) : undefined;
    plugins.push(networkPlugin({ ...network, ignoreUrls }, mock?.mocks, resend?.resend));
    if (mock) plugins.push(mock.plugin);
    if (resend) plugins.push(resend.plugin);
    if (setup.images && network.images !== false) {
      const isIgnored = (url: string) =>
        ignoreUrls.some((pattern) => {
          if (typeof pattern === 'string') return url.includes(pattern);
          pattern.lastIndex = 0;
          return pattern.test(url);
        });
      plugins.push(setup.images(isIgnored, network.images === 'all'));
    }
  }
  if (setup.storage || setup.storageProviders) plugins.push(storagePlugin(setup.storage ?? [], setup.storageProviders ?? []));
  if (options.state !== false) plugins.push(statePlugin(typeof options.state === 'object' ? options.state : {}));
  if (options.performance !== false && setup.performance) {
    plugins.push(performancePlugin(typeof options.performance === 'object' ? options.performance : {}, setup.performance));
  }
  if (setup.reload) plugins.push(appPlugin(setup.reload));
  plugins.push(...(options.plugins ?? []));

  const host = options.host ?? setup.host;
  // An IPv6 address needs its brackets in a URL.
  const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const siteIgnore = (options.callSites ? (options.callSites.ignore ?? []) : []).map((pattern) =>
    pattern instanceof RegExp ? `/${pattern.source}/${pattern.flags}` : String(pattern),
  );
  return createClient({
    url: `ws://${address}:${options.port ?? DEFAULT_PORT}${CLIENT_PATH}`,
    session: siteIgnore.length > 0 ? { ...setup.session, siteIgnore } : setup.session,
    plugins,
    callSites: options.callSites !== false,
    ...(setup.stackKeyer && { stackKeyer: setup.stackKeyer }),
  });
}
