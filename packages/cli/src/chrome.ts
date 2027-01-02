import { CLIENT_PATH, type ChromeAction, type ChromeBrowserStatus, type ChromeTab, type MockBook } from '@capybara-devtools/protocol';
import type { RemoteObject } from './cdp.js';
import { forwardSocket, hasAdb, listAndroidTargets } from './chrome-android.js';
import { collectorSource } from './chrome-collector.js';
import { findBrowsers, launchBrowser, reuseBrowser, type Browser } from './chrome-launch.js';
import { PageWatcher, type PageHost } from './chrome-page.js';
import { capybaraDataDir, chromeProfileDir } from './data-dir.js';
import type { RecordingHost } from './chrome-record.js';
import { debug } from './debug.js';
import { CdpClient, openCdpSocket, type CallOptions, type CdpEvent } from './metro-debugger.js';
import type { ChromeControl, JoinOptions, PerfControl, SessionSink } from './server.js';

export interface ChromeBridgeOptions {
  /** Port of the Capybara server the pages' sessions are opened on. */
  port: number;
  /** Reported as the SDK version of the sessions. */
  version: string;
  /** The sessions of pages that run the SDK, to add to. */
  join(sessionId: string, options?: JoinOptions): SessionSink | undefined;
  /** Where Chrome's profile goes; `capybaraDataDir()` when left out. */
  dataDir?: string;
  /** A page to open as the bridge starts (`--chrome <url>`). */
  open?: string;
  /** A browser started by hand with a DevTools port (`--chrome-endpoint`): its http or ws address on this computer. */
  endpoint?: string;
  /** This computer's addresses on the network: pages served from them are read without being asked, as from localhost. */
  addresses?: () => string[];
  onHint?: (message: string) => void;
  /** Lines for the terminal only. */
  onLog?: (line: string) => void;
  /** What slows a session's page down and watches it, for viewers to reach through the server (`t: 'perf'`). */
  setPerfControl(sessionId: string, control: PerfControl | undefined): void;
  setMockControl(sessionId: string, apply: ((book: MockBook) => void) | undefined): void;
  /** Where recordings of pages go (`CapybaraServer.recordings`). */
  recordings?: RecordingHost;
  /** web-vitals' IIFE build, for an app that bundles Capybara without its node_modules; the one installed with it by default. */
  webVitals?: string;
  /** adb, for Android devices; looked up on the PATH when left out. Nothing runs it until asked. */
  adb?: string;
  /** Read the browsers of these Android devices as the bridge starts (`--chrome-android`); every device for `[]`. */
  android?: string[];
  headless?: boolean;
  /** For tests: the browsers to choose from. */
  browsers?: () => Browser[];
}

export interface ChromeBridge extends ChromeControl {
  /** `closeBrowser`: also close Capybara's own Chrome, as when Capybara quits. It stays when Capybara only moves to the background. */
  stop(options?: { closeBrowser?: boolean }): Promise<void>;
}

/** Hosts of the dev servers on this computer as a page sees them; an Android emulator reaches this computer at 10.0.2.2. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '10.0.2.2']);

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

/** One browser's DevTools socket and the tabs read through it. */
class BrowserConnection {
  readonly pages = new Map<string, PageWatcher>();
  readonly targets = new Map<string, TargetInfo>();
  /** Each page's session, and the sessions of the frames and workers under it, to the page's watcher. */
  private readonly sessions = new Map<string, PageWatcher>();
  private readonly waiting = new Map<string, Array<(page: PageWatcher) => void>>();
  name = 'Chrome';
  private ended = false;

  constructor(
    readonly id: string,
    readonly kind: ChromeBrowserStatus['kind'],
    private readonly client: CdpClient,
    private readonly host: Omit<PageHost, 'call' | 'release' | 'browserName'>,
    /** How it is called, from what it says it is. */
    private readonly naming: (product: string | undefined) => string = browserName,
    readonly device?: string,
    private readonly onEnd?: () => void,
  ) {}

  readonly call = <T>(method: string, params: object = {}, options?: CallOptions): Promise<T> => this.client.call<T>(method, params, options);

  readonly release = (sessionId: string, objects: RemoteObject[]): void => {
    for (const object of objects) {
      if (object.objectId) this.client.call('Runtime.releaseObject', { objectId: object.objectId }, { sessionId }).catch(() => {});
    }
  };

  get reading(): number {
    return [...this.pages.values()].filter((page) => page.reading).length;
  }

  async start(): Promise<void> {
    const version = await this.call<{ product?: string }>('Browser.getVersion').catch(() => undefined);
    this.name = this.naming(version?.product);
    await this.call('Target.setDiscoverTargets', { discover: true });
    await this.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  }

  /** The watcher of a tab, once its domains are on. */
  page(targetId: string, timeout = 10_000): Promise<PageWatcher> {
    const found = this.pages.get(targetId);
    if (found) return found.ready.then(() => found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} did not open the tab`)), timeout);
      const list = this.waiting.get(targetId) ?? [];
      list.push((page) => {
        clearTimeout(timer);
        void page.ready.then(() => resolve(page));
      });
      this.waiting.set(targetId, list);
    });
  }

  onEvent(event: CdpEvent): void {
    if (this.ended) return;
    if (event.sessionId) {
      const page = this.sessions.get(event.sessionId);
      if (!page) return;
      if (event.method === 'Target.attachedToTarget') this.sessions.set((event.params as { sessionId: string }).sessionId, page);
      if (event.method === 'Target.detachedFromTarget') this.sessions.delete((event.params as { sessionId: string }).sessionId);
      page.onEvent(event);
      return;
    }
    switch (event.method) {
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged': {
        const info = (event.params as { targetInfo: TargetInfo }).targetInfo;
        if (info.type === 'page') this.targets.set(info.targetId, info);
        return;
      }
      case 'Target.targetDestroyed':
        this.targets.delete((event.params as { targetId: string }).targetId);
        return;
      case 'Target.attachedToTarget':
        this.attached(event.params as AttachedToTarget);
        return;
      case 'Target.detachedFromTarget': {
        const { sessionId } = event.params as { sessionId: string };
        const page = this.sessions.get(sessionId);
        if (page?.sessionId !== sessionId) return;
        for (const [id, owner] of this.sessions) if (owner === page) this.sessions.delete(id);
        this.pages.delete(page.targetId);
        page.end();
        this.host.changed();
        return;
      }
    }
  }

  private attached({ sessionId, targetInfo, waitingForDebugger }: AttachedToTarget): void {
    if (targetInfo.type !== 'page') {
      // Extensions' service workers, the browser's own UI, and each service worker a second time: the page has it.
      if (waitingForDebugger) this.call('Runtime.runIfWaitingForDebugger', {}, { sessionId }).catch(() => {});
      this.call('Target.detachFromTarget', { sessionId }).catch(() => {});
      return;
    }
    this.targets.set(targetInfo.targetId, { targetId: targetInfo.targetId, type: 'page', url: targetInfo.url, title: targetInfo.title ?? '' });
    const page = new PageWatcher(targetInfo.targetId, sessionId, { ...this.host, call: this.call, release: this.release, browserName: () => this.name }, targetInfo.url, waitingForDebugger);
    this.pages.set(targetInfo.targetId, page);
    this.sessions.set(sessionId, page);
    for (const resolve of this.waiting.get(targetInfo.targetId) ?? []) resolve(page);
    this.waiting.delete(targetInfo.targetId);
  }

  tabs(): ChromeTab[] {
    return [...this.targets.values()]
      .filter((target) => /^https?:/i.test(target.url))
      .map((target) => ({ browser: this.id, targetId: target.targetId, url: target.url, title: target.title, watched: this.pages.get(target.targetId)?.reading === true }));
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const page of this.pages.values()) page.end();
    this.pages.clear();
    this.sessions.clear();
    this.client.close();
    this.onEnd?.();
  }
}

interface AttachedToTarget {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string; title?: string };
  waitingForDebugger: boolean;
}

/** `Chrome 158`, from `Browser.getVersion`; Edge reports itself as `Edg`. */
export function browserName(product: string | undefined): string {
  const match = /^(HeadlessChrome|Chrome|Chromium|Edg|Brave)\/(\d+)/.exec(product ?? '');
  if (!match) return 'Chrome';
  const name = match[1] === 'Edg' ? 'Edge' : match[1] === 'HeadlessChrome' ? 'Chrome' : match[1]!;
  return `${name} ${match[2]}`;
}

/**
 * Reads pages through a Chromium browser's DevTools socket, without the SDK: a Chrome Capybara opens with a profile
 * of its own, or one started by hand with a DevTools port. Each page load of a tab on this computer's dev servers
 * becomes a session; a page that runs the SDK keeps its own. Nothing of the browser's socket leaves this process.
 */
export function startChromeBridge(options: ChromeBridgeOptions): ChromeBridge {
  const dataDir = options.dataDir ?? capybaraDataDir();
  const listeners = new Set<() => void>();
  const connections = new Map<string, BrowserConnection>();
  let own: BrowserConnection | undefined;
  let starting: Promise<BrowserConnection> | undefined;
  let stopped = false;
  /** Capybara's own Chrome is to close as the bridge stops. */
  let closeOnStop = false;
  let next = 0;

  const changed = () => {
    for (const listener of listeners) listener();
  };

  const isLocal = (url: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (!/^https?:$/.test(parsed.protocol)) return false;
    const host = parsed.hostname;
    return LOCAL_HOSTS.has(host) || host.endsWith('.localhost') || (options.addresses?.() ?? []).includes(host);
  };

  const ignore = (url: string): boolean => {
    try {
      const parsed = new URL(url);
      return parsed.port === String(options.port) && (parsed.pathname === CLIENT_PATH || isLocal(url.replace(/^ws/, 'http')));
    } catch {
      return false;
    }
  };

  const host = {
    capybaraUrl: `ws://127.0.0.1:${options.port}${CLIENT_PATH}`,
    version: options.version,
    join: options.join,
    localHosts: () => [...LOCAL_HOSTS, ...(options.addresses?.() ?? [])],
    isLocal,
    ignore,
    changed,
    collector: () => collectorSource(options.webVitals),
    setPerfControl: (sessionId: string, control: PerfControl | undefined) => options.setPerfControl(sessionId, control),
    setMockControl: (sessionId: string, apply: ((book: MockBook) => void) | undefined) => options.setMockControl(sessionId, apply),
    recordings: options.recordings,
    hint: (message: string) => options.onHint?.(message),
    log: (line: string) => options.onLog?.(line),
  };

  const connect = async (
    url: string,
    kind: ChromeBrowserStatus['kind'],
    { naming, device, onEnd }: { naming?: (product: string | undefined) => string; device?: string; onEnd?: () => void } = {},
  ): Promise<BrowserConnection> => {
    const socket = await openCdpSocket(url).catch((error: unknown) => {
      onEnd?.();
      throw error;
    });
    let connection: BrowserConnection | undefined;
    const client = new CdpClient((event) => connection?.onEvent(event));
    client.attach(socket, { keepAlive: true });
    connection = new BrowserConnection(`b${++next}`, kind, client, host, naming, device, onEnd);
    const current = connection;
    socket.on('close', () => {
      if (connections.get(current.id) !== current) return;
      connections.delete(current.id);
      if (own === current) own = undefined;
      current.end();
      changed();
    });
    await current.start();
    if (stopped) {
      // One of Capybara's own that started as Capybara quit would be left open.
      if (kind === 'own' && closeOnStop) await current.call('Browser.close', {}, { timeout: 2_000 }).catch(() => {});
      current.end();
      throw new Error('Capybara is stopping');
    }
    connections.set(current.id, current);
    changed();
    return current;
  };

  /** Capybara's own Chrome: the one it opened before, if it still runs, or a new one. */
  const ensureOwn = (): Promise<BrowserConnection> => {
    if (own) return Promise.resolve(own);
    if (starting) return starting;
    const attempt = (async () => {
      const profile = chromeProfileDir(dataDir);
      let endpoint = await reuseBrowser(profile);
      if (!endpoint) {
        const browser = (options.browsers ?? (() => findBrowsers()))()[0];
        if (!browser) throw new Error('No Chrome, Edge, Brave or Chromium is installed here. Install Chrome, or name another with CAPYBARA_CHROME.');
        endpoint = await launchBrowser(browser, profile, { headless: options.headless });
      }
      const connection = await connect(endpoint.browserUrl, 'own');
      own = connection;
      return connection;
    })();
    starting = attempt;
    changed();
    void attempt.then(
      () => {
        starting = undefined;
        changed();
      },
      () => {
        starting = undefined;
        changed();
      },
    );
    return attempt;
  };

  const open = async (url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('Give an http or https address');
    const browser = await ensureOwn();
    // The tab a new window starts with, when nothing was opened in it yet; one just given a page is not blank any more.
    const blank = [...browser.pages.values()].find((page) => !page.explicit && !page.url && browser.targets.get(page.targetId)?.url === 'about:blank');
    // Taken at once: another page asked for meanwhile, as by a second `capybara --chrome`, gets a tab of its own.
    if (blank) blank.explicit = true;
    const targetId = blank?.targetId ?? (await browser.call<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
    const page = await browser.page(targetId);
    // Before the page loads: its SDK then leaves its requests to the bridge from the first.
    await page.readAnyHost();
    await browser.call('Page.navigate', { url }, { sessionId: page.sessionId });
    await browser.call('Target.activateTarget', { targetId }).catch(() => {});
    return { targetId };
  };

  const connectEndpoint = async (address: string) => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw new Error(`Not an address: ${address}`);
    }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Only a browser on this computer can be read: give its address on 127.0.0.1');
    let socketUrl = address;
    if (/^https?:$/.test(url.protocol)) {
      const version = (await fetch(new URL('/json/version', url), { signal: AbortSignal.timeout(2_000) }).then((response) => response.json())) as { webSocketDebuggerUrl?: string };
      if (typeof version.webSocketDebuggerUrl !== 'string') throw new Error(`No browser answers at ${address}`);
      socketUrl = version.webSocketDebuggerUrl;
    }
    return connect(socketUrl, 'endpoint');
  };

  const adb = options.adb ?? 'adb';
  let android = false;
  /** Android browsers read, by device and socket, so one is not read twice. */
  const androidConnections = new Map<string, BrowserConnection>();
  /** adb rules being removed, so stopping waits for them: the rules would otherwise outlive Capybara. */
  const removals = new Set<Promise<void>>();

  /** A browser or an app's WebView on an Android device, through a port adb forwards to it. */
  const connectAndroid = async (serial: string, socket: string, name: string, device: string) => {
    const key = `${serial} ${socket}`;
    const existing = androidConnections.get(key);
    if (existing && connections.get(existing.id) === existing) return existing;
    const forward = await forwardSocket(adb, serial, socket);
    // Only /json/version: asking a WebView for /json/protocol takes its app down (spike 15).
    const version = (await fetch(`http://127.0.0.1:${forward.port}/json/version`, { signal: AbortSignal.timeout(5_000) })
      .then((response) => response.json())
      .catch(() => ({}))) as { webSocketDebuggerUrl?: unknown };
    if (typeof version.webSocketDebuggerUrl !== 'string') {
      await forward.remove();
      throw new Error(`${name} on ${device} did not answer`);
    }
    const webView = name.startsWith('WebView');
    const connection = await connect(version.webSocketDebuggerUrl, 'android', {
      device,
      naming: (product) => (webView ? `${browserName(product).replace(/^Chrome/, 'WebView')}${name.slice('WebView'.length)}` : browserName(product)),
      onEnd: () => {
        androidConnections.delete(key);
        const removal = forward.remove();
        removals.add(removal);
        void removal.finally(() => removals.delete(removal));
      },
    });
    androidConnections.set(key, connection);
    return connection;
  };

  const act = async (action: ChromeAction): Promise<unknown> => {
    switch (action?.kind) {
      case 'devices':
        if (!(await hasAdb(adb))) throw new Error("adb was not found: install Android's platform tools, or set ANDROID_HOME");
        return listAndroidTargets(adb);
      case 'android': {
        const target = (await listAndroidTargets(adb, [action.serial])).find((one) => one.socket === action.socket);
        if (!target) throw new Error('That browser is not on the device any more');
        const connection = await connectAndroid(target.serial, target.socket, target.name, target.device);
        return { browser: connection.id };
      }
      case 'open':
        return open(String(action.url));
      case 'tabs':
        return [...connections.values()].flatMap((connection) => connection.tabs());
      case 'watch': {
        const connection = connections.get(action.browser);
        if (!connection) throw new Error('That browser is not read any more');
        let page = connection.pages.get(action.targetId);
        if (!page) {
          await connection.call('Target.attachToTarget', { targetId: action.targetId, flatten: true });
          page = await connection.page(action.targetId);
        }
        await page.ready;
        page.watch();
        return { watching: true };
      }
      case 'close': {
        if (!own) return { closed: false };
        await own.call('Browser.close').catch(() => {});
        return { closed: true };
      }
      default:
        throw new Error('Unknown action');
    }
  };

  void hasAdb(adb).then((found) => {
    android = found;
    if (found) changed();
  });

  void (async () => {
    try {
      if (options.android) {
        const targets = await listAndroidTargets(adb, options.android.length > 0 ? options.android : undefined);
        if (targets.length === 0) options.onHint?.('No Android device with Chrome or a debuggable WebView was found');
        for (const target of targets) await connectAndroid(target.serial, target.socket, target.name, target.device).catch((error: unknown) => options.onHint?.(error instanceof Error ? error.message : String(error)));
      }
      if (options.endpoint) await connectEndpoint(options.endpoint);
      if (options.open) await open(options.open);
      // Capybara's Chrome from before, e.g. one that stayed open when Capybara moved to the background.
      else if (await reuseBrowser(chromeProfileDir(dataDir))) await ensureOwn();
    } catch (error) {
      options.onHint?.(error instanceof Error ? error.message : String(error));
    }
  })();

  return {
    status: () => ({
      state: own ? 'open' : starting ? 'starting' : 'idle',
      browsers: [...connections.values()].map((connection) => ({
        id: connection.id,
        kind: connection.kind,
        name: connection.name,
        ...(connection.device && { device: connection.device }),
        tabs: connection.reading,
      })),
      ...(android && { android: true }),
    }),
    act,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async stop({ closeBrowser = false } = {}) {
      stopped = true;
      closeOnStop = closeBrowser;
      const slowed = [...connections.values()].flatMap((connection) => [...connection.pages.values()]).filter((page) => page.slowed).length;
      // Chrome lets go of what a client set as its socket closes (spike 07): a Capybara that takes over sets nothing again.
      if (slowed > 0 && !closeBrowser) {
        options.onHint?.(`Capybara no longer slows down ${slowed === 1 ? 'a tab' : `${slowed} tabs`} of Chrome: Chrome let go of it as Capybara disconnected.`);
      }
      const closing =
        own && closeBrowser
          ? own.call('Browser.close', {}, { timeout: 2_000 }).then(
              () => debug('Closed Capybara’s Chrome'),
              (error: unknown) => debug('Could not close Capybara’s Chrome', error),
            )
          : undefined;
      await closing;
      // One still starting closes as it answers; the process may end right after this returns.
      if (closeBrowser && starting) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([starting.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, 5_000)))]);
        clearTimeout(timer);
      }
      for (const connection of connections.values()) connection.end();
      connections.clear();
      own = undefined;
      await Promise.all(removals);
      listeners.clear();
      debug('Stopped reading pages through Chrome');
    },
  };
}
