import { hermesKeyer, initClient, type CapybaraClient, type CommonInitOptions, type Plugin, type StorageAdapter } from '@capybara-devtools/core';
import type { DeviceInfo, Platform as CapybaraPlatform } from '@capybara-devtools/protocol';
import { DevSettings, NativeModules, Platform } from 'react-native';
import { errorUtilsPlugin } from './errors.js';
import { imagesPlugin } from './images.js';
import { mockAnswers } from './mock-xhr.js';
import { reactNativePerformance } from './performance.js';
import { devToolSockets, hostFromUrl, portFromUrl } from './host.js';

export const SDK_VERSION = '0.11.1';

/** Requests React Native sends to Metro on its own (LogBox symbolication, "open in editor"). */
const DEV_SERVER_NOISE = [/\/symbolicate(\?|$)/, /\/open-stack-frame(\?|$)/];

export interface InitOptions extends CommonInitOptions {
  /** Machine running `capybara`. Defaults to the host serving the JS bundle (Metro). */
  host?: string;
  /** Pass false to skip setup, e.g. `enabled: __DEV__`. */
  enabled?: boolean;
  /**
   * Run in a release build too (`__DEV__` false), e.g. an internal test build. Off by default, so an `init()`
   * left without a `__DEV__` check never runs for the app's users.
   */
  allowProduction?: boolean;
  /** e.g. `[asyncStorage(AsyncStorage), mmkvStorage(storage)]` */
  storage?: StorageAdapter[];
}

export function init(options: InitOptions = {}): CapybaraClient | undefined {
  const answers = mockAnswers();
  const measures = () => (options.performance === false ? undefined : reactNativePerformance(!__DEV__));
  // Release builds set __DEV__ to false.
  return initClient(options, !__DEV__, () => ({
    host: defaultHost(),
    session: {
      appName: options.appName ?? `React Native (${Platform.OS})`,
      platform: platformName(),
      sdk: { name: '@capybara-devtools/react-native', version: SDK_VERSION },
      device: deviceInfo(),
      runtime: runtimeName(),
    },
    errors: errorUtilsPlugin(),
    networkNoise: [...DEV_SERVER_NOISE, ...devToolSockets(portFromUrl(bundleUrl() ?? ''))],
    // Registered even when empty so the UI can explain how to add adapters.
    storage: options.storage ?? [],
    reload: reloader(),
    ...(answers && { mocks: { answers: () => answers } }),
    images: images(),
    performance: measures(),
    // Only Hermes needs it: JavaScriptCore, which older apps run, formats stacks cheaply enough.
    ...(isHermes() && { stackKeyer: hermesKeyer }),
  }));
}

/**
 * Watches <Image> through react-native's exports object itself, not a copy: an app's `import { Image } from
 * 'react-native'` reads Image from it at each render, so a component put there is the one the app renders.
 */
function images(): ((isIgnored: (url: string) => boolean, loads: boolean) => Plugin) | undefined {
  let exports: Record<string, unknown> | undefined;
  try {
    exports = typeof require === 'function' ? (require('react-native') as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
  return exports && ((isIgnored, loads) => imagesPlugin(() => exports, isIgnored, loads));
}

/** What the dev menu's Reload does; missing where the app's React Native has no DevSettings, as in a release build. */
function reloader(): (() => void) | undefined {
  try {
    const settings = DevSettings as { reload?: (reason?: string) => void } | undefined;
    return typeof settings?.reload === 'function' ? () => settings.reload!('Capybara') : undefined;
  } catch {
    return undefined;
  }
}

function bundleUrl(): string | undefined {
  try {
    const sourceCode = NativeModules.SourceCode as
      | { scriptURL?: string; getConstants?: () => { scriptURL?: string } }
      | undefined;
    const scriptURL = sourceCode?.getConstants?.().scriptURL ?? sourceCode?.scriptURL;
    return typeof scriptURL === 'string' ? scriptURL : undefined;
  } catch {
    return undefined;
  }
}

function defaultHost(): string {
  const url = bundleUrl();
  const host = url ? hostFromUrl(url) : undefined;
  if (host) return host;
  // Bundles loaded from disk have no host; these addresses reach the dev machine from simulators and emulators.
  return Platform.OS === 'android' ? '10.0.2.2' : 'localhost';
}

function platformName(): CapybaraPlatform {
  const os: string = Platform.OS;
  return os === 'ios' || os === 'android' || os === 'windows' || os === 'macos' || os === 'web' ? os : 'unknown';
}

function platformConstants(): Record<string, unknown> {
  return ((Platform as unknown as { constants?: Record<string, unknown> }).constants ?? {}) as Record<string, unknown>;
}

function deviceInfo(): DeviceInfo {
  const c = platformConstants();
  if (Platform.OS === 'android') {
    const model = [c.Manufacturer, c.Model].filter(Boolean).join(' ');
    return {
      model: model || undefined,
      osVersion: `Android ${String(c.Release ?? Platform.Version)}`,
      isEmulator: /generic|emulator|sdk_gphone/i.test(String(c.Fingerprint ?? '')),
    };
  }
  if (Platform.OS === 'ios') {
    return {
      model: c.interfaceIdiom === 'pad' ? 'iPad' : 'iPhone',
      osVersion: `${String(c.systemName ?? 'iOS')} ${String(c.osVersion ?? Platform.Version)}`,
    };
  }
  return { osVersion: `${Platform.OS} ${String(Platform.Version)}` };
}

function isHermes(): boolean {
  return Boolean((globalThis as { HermesInternal?: unknown }).HermesInternal);
}

function runtimeName(): string {
  const engine = isHermes() ? 'Hermes' : 'JSC';
  const version = platformConstants().reactNativeVersion as { major: number; minor: number; patch: number } | undefined;
  return version ? `${engine} · RN ${version.major}.${version.minor}.${version.patch}` : engine;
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
export { asyncStorage, mmkvStorage } from './storage.js';
export type { AdapterOptions, AsyncStorageLike, MMKVLike } from './storage.js';
