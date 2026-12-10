import { randomUUID } from 'node:crypto';
import { BRIDGE_GLOBAL, CLIENT_GLOBAL, NETWORK_GLOBAL, type BridgeNetworkInfo } from '@capybara-devtools/core';
import { CHROME_SDK, MAX_BODY_SIZE, type SessionInfo } from '@capybara-devtools/protocol';
import type { RemoteObject } from './cdp.js';
import { parsePerfReport, PERF_BINDING } from './chrome-collector.js';
import { ChromeConsole } from './chrome-console.js';
import { ChromeNetwork } from './chrome-network.js';
import { ChromeStorage } from './chrome-storage.js';
import { debug } from './debug.js';
import type { CdpCall, CdpEvent, EvaluateResult } from './metro-debugger.js';
import { relayEvent, releaseEvent, siteOf, type Request, type SiteTable } from './metro-events.js';
import { MAX_HELD_EVENTS, openSession, type Session } from './metro-relay.js';
import type { JoinOptions, SessionSink } from './server.js';

/** What a tab's watcher needs from the bridge. */
export interface PageHost {
  /** Capybara's `/client` address, where the pages' sessions are opened. */
  capybaraUrl: string;
  version: string;
  /** E.g. `Chrome 158`. */
  browserName(): string;
  /** Calls on the browser's socket; `sessionId` picks the target. */
  call: CdpCall;
  release(sessionId: string, objects: RemoteObject[]): void;
  /** The session of a page that runs the SDK, to add to it. */
  join(sessionId: string, options?: JoinOptions): SessionSink | undefined;
  /** Pages read without being asked: the dev servers of this computer and its network. */
  isLocal(url: string): boolean;
  /** The host names `isLocal` takes, for code that runs in the page. */
  localHosts(): string[];
  /** Requests left out, e.g. those to Capybara itself. */
  ignore(url: string): boolean;
  /** A tab started or stopped being read. */
  changed(): void;
  /** The script that measures a page, run before the page's own. */
  collector(): string;
}

/** Requests are Chrome's own relay's; the Metro one only reads logs here. */
const NO_REQUESTS = new Map<string, Request>();

/** A page load is decided once its DOM is in: an SDK starts before that, in the page's first scripts. */
const DECIDE_AFTER_MS = 5_000;

/**
 * How long the SDK of a page leaves its fetch and XHR requests to the bridge without hearing from it again, and how
 * often the bridge renews that. Set in the page's own clock: the SDK reads it there.
 */
const LEASE_MS = 15_000;
const RENEW_MS = 10_000;
const LEASE = `(function () {
  var flag = globalThis.${BRIDGE_GLOBAL};
  if (!flag || typeof flag !== 'object') { flag = {}; globalThis.${BRIDGE_GLOBAL} = flag; }
  flag.network = true;
  flag.until = Date.now() + ${LEASE_MS};
  return true;
})()`;
const RELEASE = `(function () {
  var flag = globalThis.${BRIDGE_GLOBAL};
  if (flag && typeof flag === 'object') flag.until = 0;
  return true;
})()`;

/** Runs before a page's own scripts: the SDK of a page the bridge reads leaves fetch and XHR to it from the first request. */
function flagScript(hosts: string[], anyHost: boolean): string {
  return `(function () {
  if (globalThis.top !== globalThis || !/^https?:$/.test(location.protocol)) return;
  var host = location.hostname;
  if (!${anyHost} && ${JSON.stringify(hosts)}.indexOf(host) < 0 && !/\\.localhost$/.test(host)) return;
  globalThis.${BRIDGE_GLOBAL} = { network: true, until: Date.now() + ${LEASE_MS} };
})();`;
}

/** How long a page's SDK may take to open its session, while the bridge holds the page's events. */
const JOIN_TRIES = 30;
const JOIN_EVERY_MS = 100;

/** Ids of the call sites the bridge defines in a session of the SDK, far above the SDK's own. */
const JOINED_SITES = 1_000_000;
/** What the SDK records itself on a page whose fetch and XHR the bridge records. */
const SDK_RECORDS = new Set(['EventSource', 'WebSocket', 'Ping']);

const OLD_SDK_NOTE =
  "The page's fetch and XHR requests come from its SDK, without what the browser itself saw of them (the headers that went over the wire, cookies, redirects). A newer @capybara-devtools/web leaves them to Capybara's Chrome, which shows all of that.";

const PROBE = `JSON.stringify({
  sdk: (function () {
    var client = globalThis.${CLIENT_GLOBAL};
    return client && typeof client === 'object' && client.session && typeof client.session.id === 'string' ? client.session.id : null;
  })(),
  title: document.title,
  userAgent: navigator.userAgent,
  timeOrigin: typeof performance.timeOrigin === 'number' ? performance.timeOrigin : null,
  entryTypes: typeof PerformanceObserver === 'function' && PerformanceObserver.supportedEntryTypes ? PerformanceObserver.supportedEntryTypes.slice() : [],
  hidden: document.visibilityState === 'hidden' && !document.prerendering,
  network: (function () {
    var info = globalThis.${NETWORK_GLOBAL};
    return info && typeof info === 'object' ? info : null;
  })(),
  flagged: (function () {
    var flag = globalThis.${BRIDGE_GLOBAL};
    return !!(flag && flag.network === true && typeof flag.until === 'number' && flag.until > Date.now());
  })()
})`;

interface Probe {
  sdk: string | null;
  title: string;
  userAgent: string;
  timeOrigin: number | null;
  entryTypes: string[];
  hidden: boolean;
  /** What the SDK's network plugin told the bridge; missing from SDKs that record fetch and XHR whatever happens. */
  network?: BridgeNetworkInfo | null;
  /** The bridge's flag was on in the page from its start, so the SDK recorded none of its fetch and XHR requests. */
  flagged?: boolean;
}

/** One document of the tab's main frame: a page load. */
interface Doc {
  url: string;
  loaderId?: string;
  startedAt: number;
  /** Capybara started reading after the page had loaded, so what it did before is missing. */
  late: boolean;
  state: 'deciding' | 'skipped' | 'reading' | 'sdk';
  held: CdpEvent[];
  timer?: ReturnType<typeof setTimeout>;
  session?: Session;
  sink?: SessionSink;
  network?: ChromeNetwork;
  console?: ChromeConsole;
  storage?: ChromeStorage;
  groups: { depth: number };
  sites: SiteTable;
  /** A page of the SDK's: fetch and XHR requests numbered from here on are the bridge's to record. */
  bridgedFrom?: number;
  renew?: ReturnType<typeof setInterval>;
  /**
   * When the page's SDK left its requests to the bridge (epoch ms), as the bridge set and renewed the lease: a request
   * that started while none held, as when this process was held up, the SDK recorded itself.
   */
  leases?: Array<{ from: number; until: number }>;
}

interface Child {
  type: string;
  sessionId: string;
}

/**
 * A tab of a browser Capybara reads: each page load becomes a session of its own, as the SDK's does, unless the
 * page runs the SDK, whose session is then joined instead. Events of the frames and workers Chrome attaches under it
 * belong to its page load too.
 */
export class PageWatcher {
  /** Asked to read this tab whatever its pages' hosts. */
  explicit = false;
  /** The flag script of this tab, and whether it sets the flag for any host. */
  private flagId: string | undefined;
  private flagAnyHost = false;
  /** Requests and sockets in the order they came, so a page of the SDK can tell its requests from the bridge's. */
  private counter = 0;
  private readonly order = new WeakMap<CdpEvent, number>();
  /** Its domains are on: what it loads from now is seen. */
  readonly ready: Promise<void>;
  private doc: Doc | undefined;
  /** A navigation of the main frame under way: its document request comes before it commits. */
  private pending: { loaderId: string; events: CdpEvent[] } | undefined;
  private readonly children = new Map<string, Child>();
  /** The main frame's default context, where values are read when an event names none. */
  private contextId = 0;
  // In order, so events reach the UI as the page produced them.
  private queue: Promise<void> = Promise.resolve();
  private ended = false;

  constructor(
    readonly targetId: string,
    readonly sessionId: string,
    private readonly host: PageHost,
    url: string,
    waiting: boolean,
  ) {
    this.ready = this.setUp(url, waiting);
  }

  /** Read by this tab: its current page load has a session, its own or the SDK's. */
  get reading(): boolean {
    return this.doc?.state === 'reading' || this.doc?.state === 'sdk';
  }

  get url(): string | undefined {
    return this.doc?.url;
  }

  owns(sessionId: string): boolean {
    return sessionId === this.sessionId || this.children.has(sessionId);
  }

  private async setUp(url: string, waiting: boolean): Promise<void> {
    const { call } = this.host;
    const on = { sessionId: this.sessionId };
    // Sent at once and answered before the page runs on, so nothing it loads first is missed. Navigating before
    // the answers came lost a new window's first requests in Chrome 158 (spike 15).
    const replies = [
      call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, on),
      call('Network.enable', { maxPostDataSize: MAX_BODY_SIZE }, on),
      call('Page.enable', {}, on),
      call('Runtime.enable', {}, on),
      call('Log.enable', {}, on),
      call('Audits.enable', {}, on),
      call('Runtime.addBinding', { name: PERF_BINDING }, on),
      call('Page.addScriptToEvaluateOnNewDocument', { source: this.host.collector() }, on),
      this.setFlag(),
    ].map((reply) => reply.catch((error: unknown) => debug(`Setting up a tab of ${this.host.browserName()} failed`, error)));
    await Promise.all(replies);
    if (waiting) await call('Runtime.runIfWaitingForDebugger', {}, on).catch(() => {});
    if (this.ended || this.doc) return;
    // A tab that was already showing a page, or whose page committed before its domains were on, as one another
    // client opened at an address: what it did before is missing, but it is read from here on.
    const frame = await call<{ frameTree: { frame: { url: string; urlFragment?: string; loaderId?: string } } }>('Page.getFrameTree', {}, on)
      .then((tree) => tree.frameTree.frame)
      .catch(() => undefined);
    const shown = frame?.url ?? url;
    if (!this.doc && !this.ended && /^https?:/i.test(shown)) this.begin(shown + (frame?.urlFragment ?? ''), frame?.loaderId, true);
  }

  /** The flag script for the hosts this tab reads now, in place of the one before. */
  private async setFlag(): Promise<void> {
    const on = { sessionId: this.sessionId };
    const before = this.flagId;
    const added = await this.host.call<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', { source: flagScript(this.host.localHosts(), this.flagAnyHost) }, on);
    this.flagId = added.identifier;
    if (before) await this.host.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: before }, on).catch(() => {});
  }

  /** Reads the pages of any host in this tab from now on, whose SDK then leaves its requests to the bridge from the start. */
  async readAnyHost(): Promise<void> {
    this.explicit = true;
    if (this.flagAnyHost) return;
    this.flagAnyHost = true;
    await this.setFlag().catch((error: unknown) => debug('Could not set the flag of a tab', error));
  }

  /** An event of this tab's session or of a frame or worker under it. */
  onEvent(event: CdpEvent): void {
    if (this.ended) return;
    if (event.method === 'Network.requestWillBeSent' || event.method === 'Network.webSocketCreated') this.order.set(event, ++this.counter);
    const fromPage = event.sessionId === this.sessionId;
    switch (event.method) {
      case 'Target.attachedToTarget':
        this.attachChild(event.params as AttachedToTarget);
        return;
      case 'Target.detachedFromTarget': {
        const { sessionId } = event.params as { sessionId: string };
        if (!this.children.delete(sessionId)) return;
        // After the events it sent before it went.
        const network = this.doc?.network;
        if (network) this.queue = this.queue.then(() => network.sessionClosed(sessionId));
        return;
      }
      case 'Runtime.executionContextCreated': {
        const context = (event.params as { context: { id: number; auxData?: { isDefault?: boolean; frameId?: string } } }).context;
        if (fromPage && context.auxData?.isDefault && context.auxData.frameId === this.targetId) this.contextId = context.id;
        return;
      }
      case 'Page.frameNavigated': {
        const frame = (event.params as { frame: { id: string; parentId?: string; url: string; urlFragment?: string; loaderId?: string } }).frame;
        if (!fromPage || frame.parentId) return;
        if (frame.loaderId && frame.loaderId === this.doc?.loaderId) return;
        const pending = this.pending;
        const held = pending && pending.loaderId === frame.loaderId ? pending.events : [];
        this.pending = undefined;
        this.begin(frame.url + (frame.urlFragment ?? ''), frame.loaderId, false, held);
        return;
      }
      case 'Page.domContentEventFired':
      case 'Page.loadEventFired':
        if (fromPage && this.doc?.state === 'deciding') void this.decide(this.doc);
        return;
    }
    // A service worker serves every tab of its site: its requests are not this page's.
    if (this.children.get(event.sessionId ?? '')?.type === 'service_worker') return;
    const relevant =
      event.method === 'Runtime.consoleAPICalled' ||
      event.method === 'Runtime.exceptionThrown' ||
      event.method === 'Runtime.bindingCalled' ||
      event.method === 'Log.entryAdded' ||
      event.method === 'Audits.issueAdded' ||
      event.method.startsWith('Network.') ||
      event.method.startsWith('DOMStorage.') ||
      event.method.startsWith('Storage.');
    if (!relevant) return;
    if (event.method === 'Network.requestWillBeSent') {
      const params = event.params as { requestId: string; loaderId?: string; type?: string; frameId?: string };
      // The main frame's next document: requests of the page still shown go on until it commits.
      if (params.type === 'Document' && params.frameId === this.targetId && params.requestId === params.loaderId) {
        this.pending = { loaderId: params.loaderId, events: [] };
      }
    }
    const requestId = (event.params as { requestId?: string }).requestId;
    if (this.pending && requestId === this.pending.loaderId) {
      if (this.pending.events.length < MAX_HELD_EVENTS) this.pending.events.push(event);
      return;
    }
    this.route(event);
  }

  private attachChild(params: AttachedToTarget): void {
    const { sessionId, targetInfo, waitingForDebugger } = params;
    const { call } = this.host;
    const on = { sessionId };
    this.children.set(sessionId, { type: targetInfo.type, sessionId });
    const steps: Array<Promise<unknown>> = [];
    // A frame's logs and requests are its page's; its own Web Vitals are not, so it gets no collector.
    if (targetInfo.type === 'iframe') {
      steps.push(
        call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, on),
        call('Network.enable', { maxPostDataSize: MAX_BODY_SIZE }, on),
        call('Page.enable', {}, on),
        call('Runtime.enable', {}, on),
        call('Log.enable', {}, on),
        call('Audits.enable', {}, on),
      );
    } else if (targetInfo.type === 'worker' || targetInfo.type === 'shared_worker') {
      steps.push(call('Network.enable', { maxPostDataSize: MAX_BODY_SIZE }, on), call('Runtime.enable', {}, on), call('Log.enable', {}, on));
    }
    // Last in the batch and not awaited: a stopped service worker answers nothing until it runs on (spike 07).
    if (waitingForDebugger) steps.push(call('Runtime.runIfWaitingForDebugger', {}, on));
    for (const step of steps) step.catch((error: unknown) => debug(`Setting up a ${targetInfo.type} of a tab failed`, error));
  }

  private begin(url: string, loaderId: string | undefined, late: boolean, held: CdpEvent[] = []): void {
    this.finish();
    const doc: Doc = {
      url,
      loaderId,
      startedAt: Date.now(),
      late,
      state: 'deciding',
      held: [],
      groups: { depth: 0 },
      sites: { ids: new Map(), next: 0 },
    };
    this.doc = doc;
    if (!this.explicit && !this.host.isLocal(url)) {
      doc.state = 'skipped';
      for (const event of held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
      return;
    }
    doc.held = held;
    if (late) {
      void this.decide(doc);
      return;
    }
    doc.timer = setTimeout(() => void this.decide(doc), DECIDE_AFTER_MS);
    doc.timer.unref?.();
  }

  private route(event: CdpEvent): void {
    const doc = this.doc;
    const release = () => releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
    if (!doc || doc.state === 'skipped') {
      release();
      return;
    }
    if (doc.state === 'sdk') {
      // The SDK records the page's logs and errors; the browser's own view of it is the bridge's.
      if (doc.network && !event.method.startsWith('Runtime.')) this.enqueue(doc, event);
      else release();
      return;
    }
    if (doc.state === 'deciding') {
      if (doc.held.length >= MAX_HELD_EVENTS) {
        const dropped = doc.held.shift()!;
        releaseEvent(dropped, (objects) => this.host.release(dropped.sessionId ?? this.sessionId, objects));
      }
      doc.held.push(event);
      return;
    }
    this.enqueue(doc, event);
  }

  private async decide(doc: Doc): Promise<void> {
    if (doc.state !== 'deciding' || doc !== this.doc) return;
    clearTimeout(doc.timer);
    const probe = await this.host
      .call<EvaluateResult>('Runtime.evaluate', { expression: PROBE, returnByValue: true, ...(this.contextId && { contextId: this.contextId }) }, { sessionId: this.sessionId })
      .then((reply) => parseProbe(reply.result?.value))
      .catch((error: unknown) => {
        debug(`Could not check ${doc.url} for the SDK`, error);
        return undefined;
      });
    if (doc.state !== 'deciding' || doc !== this.doc || this.ended) return;
    if (probe?.sdk) {
      await this.joinSdk(doc, probe, probe.sdk);
      return;
    }
    const info: SessionInfo = {
      id: randomUUID(),
      appName: probe?.title?.trim() || hostOf(doc.url),
      platform: 'web',
      sdk: { name: CHROME_SDK, version: this.host.version },
      startedAt: doc.startedAt,
      url: doc.url,
      ...(probe?.userAgent && { userAgent: probe.userAgent }),
      runtime: `${this.host.browserName()} · no SDK`,
      plugins: ['console', 'errors', 'network', 'performance', 'storage', 'app'],
      ...(doc.late && { attachedLate: true }),
    };
    doc.state = 'reading';
    doc.session = openSession(
      this.host.capybaraUrl,
      info,
      () => {
        if (this.doc === doc) this.finish();
      },
      (command) => this.command(doc, command.plugin, command.method, command.params, command.local === true),
    );
    const session = doc.session;
    doc.storage = this.storage(doc, false, (kind, payload) => session.emit(kind, payload));
    const site = (frames: Parameters<typeof siteOf>[0]) => siteOf(frames, { sites: doc.sites, session });
    doc.network = new ChromeNetwork({
      emit: (kind, payload, ts) => session.emit(kind, payload, ts),
      call: (method, params, sessionId) => this.host.call(method, params, { sessionId }),
      ignore: (url) => this.host.ignore(url),
      site,
      label: () => doc.url,
      onCookies: () => doc.storage?.changed('cookies'),
    });
    const network = doc.network;
    doc.console = new ChromeConsole({
      emit: (kind, payload, ts) => session.emit(kind, payload, ts),
      site,
      requestFor: (url) => network.requestFor(url),
    });
    if (probe) {
      doc.session.emit('perf.env', {
        source: 'chrome',
        ...(probe.timeOrigin !== null && { timeOrigin: probe.timeOrigin }),
        entryTypes: probe.entryTypes,
        ...(probe.hidden && { background: true as const }),
      });
    }
    // Loaded before Capybara came: the collector the page did not get at its start measures what is still buffered.
    if (doc.late) {
      void this.host
        .call('Runtime.evaluate', { expression: this.host.collector(), ...(this.contextId && { contextId: this.contextId }) }, { sessionId: this.sessionId })
        .catch((error: unknown) => debug(`Could not start measuring ${doc.url}`, error));
    }
    for (const event of doc.held) this.enqueue(doc, event);
    doc.held = [];
    this.host.changed();
  }

  /**
   * A page that runs the SDK keeps its session; the bridge adds what only the browser knows. A recent SDK leaves its
   * fetch and XHR requests to the bridge, which records them with their wire headers and cookies; an older one records
   * them itself, and the bridge only the rest the page loads.
   */
  private async joinSdk(doc: Doc, probe: Probe, sdk: string): Promise<void> {
    const yields = probe.network?.version === 1;
    // The SDK reads the page's stores but its HttpOnly cookies: those are the bridge's to answer for.
    const join = () =>
      this.host.join(sdk, {
        plugins: ['browser'],
        onCommand: (plugin, method, params, from) =>
          plugin === 'browser' && doc.storage ? doc.storage.command(method, params, from) : Promise.reject(new Error(`Unknown command ${plugin}.${method}`)),
        ...(!yields && { note: OLD_SDK_NOTE }),
      });
    let sink = join();
    // Its SDK may still be connecting when the page's DOM is in: its events wait meanwhile.
    for (let tries = 0; !sink && tries < JOIN_TRIES; tries++) {
      await new Promise((resolve) => setTimeout(resolve, JOIN_EVERY_MS));
      if (doc !== this.doc || doc.state !== 'deciding' || this.ended) return;
      sink = join();
    }
    if (!sink) {
      // Its SDK reports to another Capybara: the page gets its requests back from it at once.
      if (probe.flagged) void this.evaluate(RELEASE);
      doc.state = 'sdk';
      for (const event of doc.held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
      doc.held = [];
      debug(`${doc.url} runs the SDK of another Capybara`);
      return;
    }
    if (yields && !probe.flagged) {
      // Loaded before the flag: what the SDK started until the page got it is the SDK's.
      let mark: number | undefined;
      await this.evaluate(LEASE, () => {
        mark = this.counter + 1;
        doc.leases = [{ from: Date.now(), until: Date.now() + LEASE_MS }];
      });
      if (doc !== this.doc || doc.state !== 'deciding') {
        sink.close();
        return;
      }
      doc.bridgedFrom = mark;
    } else if (yields) {
      // The flag the page got at its start.
      doc.bridgedFrom = 0;
      doc.leases = [{ from: 0, until: doc.startedAt + LEASE_MS }];
    }
    doc.state = 'sdk';
    doc.sink = sink;
    doc.storage = this.storage(doc, true, (kind, payload) => sink.emit(kind, payload));
    if (yields) {
      doc.renew = setInterval(() => {
        void this.evaluate(LEASE, () => {
          const now = Date.now();
          doc.leases = [...(doc.leases ?? []).filter((lease) => lease.until > now - 60_000), { from: now, until: now + LEASE_MS }];
        });
      }, RENEW_MS);
      doc.renew.unref?.();
    }
    const settings = yields ? probe.network! : undefined;
    const ignored = settings ? patterns(settings.ignoreUrls) : () => false;
    const redacted = new Set(settings?.redactHeaders.map((name) => name.toLowerCase()) ?? []);
    doc.sites.next = JOINED_SITES;
    const site = (frames: Parameters<typeof siteOf>[0]) =>
      siteOf(frames?.filter((frame) => !frame.url?.includes('@capybara-devtools')), { sites: doc.sites, session: sink });
    doc.network = new ChromeNetwork({
      emit: (kind, payload, ts) => sink.emit(kind, payload, ts),
      call: (method, params, sessionId) => this.host.call(method, params, { sessionId }),
      ignore: (url) => this.host.ignore(url) || ignored(url),
      skip: (type, bridged) => (type === 'Fetch' || type === 'XHR' ? !(yields && bridged) : SDK_RECORDS.has(type ?? '')),
      ...(redacted.size > 0 && { redacted }),
      ...(settings && { maxBody: settings.maxBodySize }),
      site,
      label: () => doc.url,
      onCookies: () => doc.storage?.changed('cookies'),
    });
    const network = doc.network;
    doc.console = new ChromeConsole({
      emit: (kind, payload, ts) => sink.emit(kind, payload, ts),
      site,
      requestFor: (url) => network.requestFor(url),
    });
    const held = doc.held;
    doc.held = [];
    for (const event of held) this.route(event);
    debug(`${doc.url} runs the SDK, so Chrome adds to its session${yields ? ', and records its fetch and XHR' : ''}`);
    this.host.changed();
  }

  /** What answers for the page's stores, and tells of their changes from now on. */
  private storage(doc: Doc, cookiesOnly: boolean, emit: ConstructorParameters<typeof ChromeStorage>[0]['emit']): ChromeStorage {
    const storage = new ChromeStorage({
      call: (method, params) => this.host.call(method, params, { sessionId: this.sessionId }),
      frameId: this.targetId,
      pageUrl: () => doc.url,
      cookiesOnly,
      emit,
    });
    void storage.watch();
    return storage;
  }

  /** Runs in the page's main world; `onReply` as the answer comes, before any later event. */
  private evaluate(expression: string, onReply?: () => void): Promise<unknown> {
    return this.host
      .call('Runtime.evaluate', { expression, returnByValue: true, ...(this.contextId && { contextId: this.contextId }) }, { sessionId: this.sessionId, ...(onReply && { onReply }) })
      .catch((error: unknown) => debug(`Could not run code in ${this.doc?.url ?? 'a tab'}`, error));
  }

  private command(doc: Doc, plugin: string, method: string, params: unknown, local: boolean): Promise<unknown> {
    if (plugin === 'storage' && doc.storage) return doc.storage.command(method, params, { local });
    if (plugin === 'network' && method === 'body') {
      const id = (params as { id?: unknown } | undefined)?.id;
      if (typeof id !== 'string' || !doc.network) return Promise.reject(new Error('No such request'));
      return doc.network.body(id).then((body) => body ?? Promise.reject(new Error('The browser no longer has this body')));
    }
    if (plugin === 'app' && method === 'reload') {
      // Answered first: the reload ends this session.
      setTimeout(() => void this.host.call('Page.reload', {}, { sessionId: this.sessionId }).catch(() => {}), 50);
      return Promise.resolve({ reloading: true });
    }
    return Promise.reject(new Error('Not available for a page read through Chrome'));
  }

  private enqueue(doc: Doc, event: CdpEvent): void {
    this.queue = this.queue
      .then(() => this.handle(doc, event))
      .catch((error: unknown) => debug(`Could not read ${event.method} of ${doc.url}`, error));
  }

  private async handle(doc: Doc, event: CdpEvent): Promise<void> {
    const sessionId = event.sessionId ?? this.sessionId;
    const release = (objects: RemoteObject[]) => this.host.release(sessionId, objects);
    if (event.method.startsWith('DOMStorage.') || event.method.startsWith('Storage.')) {
      doc.storage?.onEvent(event.method, event.params);
      return;
    }
    if (doc.state === 'sdk' && doc.network) {
      if (event.method.startsWith('Network.')) await doc.network.onEvent(event.method, event.params, sessionId, this.bridged(doc, event));
      else if (event.method === 'Log.entryAdded' || event.method === 'Audits.issueAdded') doc.console?.onEvent(event.method, event.params);
      else releaseEvent(event, release);
      return;
    }
    const session = doc.session;
    if (!session || doc.state !== 'reading') {
      releaseEvent(event, release);
      return;
    }
    if (event.method === 'Runtime.bindingCalled') {
      const { name, payload } = event.params as { name?: string; payload?: unknown };
      if (name !== PERF_BINDING) return;
      const report = parsePerfReport(payload);
      if (report) session.emit(report.kind, report.payload as never);
      return;
    }
    if (event.method.startsWith('Network.')) {
      await doc.network?.onEvent(event.method, event.params, sessionId);
      return;
    }
    if (event.method === 'Log.entryAdded' || event.method === 'Audits.issueAdded') {
      doc.console?.onEvent(event.method, event.params);
      return;
    }
    await relayEvent(event, {
      session,
      call: (method, params, options) => this.host.call(method, params, { ...options, sessionId }),
      release,
      contextId: sessionId === this.sessionId ? this.contextId : 0,
      requests: NO_REQUESTS,
      groups: doc.groups,
      sites: doc.sites,
      ignore: (url) => this.host.ignore(url),
      label: () => doc.url,
    });
  }

  /** A request of a page of the SDK the SDK left to the bridge: it started once the page had the flag, while a lease held. */
  private bridged(doc: Doc, event: CdpEvent): boolean {
    const order = this.order.get(event);
    if (order === undefined || doc.bridgedFrom === undefined || order < doc.bridgedFrom) return false;
    const wall = (event.params as { wallTime?: number }).wallTime;
    if (typeof wall !== 'number') return true;
    const at = wall * 1000;
    return (doc.leases ?? []).some((lease) => lease.from <= at && at < lease.until);
  }

  /** Ends the current page load's session. */
  private finish(): void {
    const doc = this.doc;
    if (!doc) return;
    clearTimeout(doc.timer);
    for (const event of doc.held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
    doc.held = [];
    clearInterval(doc.renew);
    doc.network?.dispose();
    doc.storage?.dispose();
    const wasRead = doc.state === 'reading' || doc.state === 'sdk';
    doc.session?.close();
    doc.sink?.close();
    doc.state = 'skipped';
    this.doc = undefined;
    if (wasRead) this.host.changed();
  }

  /** Reads the page this tab shows now, whatever its host, from here on. */
  watch(): void {
    void this.readAnyHost();
    const doc = this.doc;
    if (doc?.state === 'skipped' && doc.url && doc.url !== 'about:blank') this.begin(doc.url, doc.loaderId, true);
  }

  end(): void {
    if (this.ended) return;
    // The SDK records the page's requests again at once, not only once the lease runs out.
    if (this.doc?.renew) void this.evaluate(RELEASE);
    this.finish();
    this.ended = true;
  }
}

interface AttachedToTarget {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string };
  waitingForDebugger: boolean;
}

/** The app's `ignoreUrls`, as the SDK reads them. */
function patterns(list: BridgeNetworkInfo['ignoreUrls']): (url: string) => boolean {
  const tests = list.flatMap((pattern): Array<(url: string) => boolean> => {
    if (typeof pattern === 'string') return [(url) => url.includes(pattern)];
    try {
      const regex = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
      return [(url) => regex.test(url)];
    } catch {
      return [];
    }
  });
  return (url) => tests.some((test) => test(url));
}

function parseProbe(value: unknown): Probe | undefined {
  try {
    return typeof value === 'string' ? (JSON.parse(value) as Probe) : undefined;
  } catch {
    return undefined;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
