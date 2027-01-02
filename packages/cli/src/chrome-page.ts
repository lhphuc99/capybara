import { randomUUID } from 'node:crypto';
import { BRIDGE_GLOBAL, CLIENT_GLOBAL, NETWORK_GLOBAL, type BridgeNetworkInfo } from '@capybara-devtools/core';
import {
  CHROME_SDK,
  compareVersions,
  conditionsLabel,
  isPerfNetworkPreset,
  MAX_BODY_SIZE,
  PERF_MAX_CPU_RATE,
  type MockBook,
  type PerfAction,
  type PerfConditions,
  type PerfControlName,
  type PerfEnvPayload,
  type PerfOverlay,
  type RecordingKind,
  type SessionInfo,
} from '@capybara-devtools/protocol';
import type { RemoteObject } from './cdp.js';
import { parsePerfReport, PERF_BINDING } from './chrome-collector.js';
import { conditionCalls, CONTROL_PROBES, FULL_SPEED, sameConditions, type ConditionCall, type Conditions } from './chrome-conditions.js';
import { ChromeConsole } from './chrome-console.js';
import { ChromeMock, originOf, type PausedRequest } from './chrome-mock.js';
import { ChromeMonitor } from './chrome-monitor.js';
import { ChromeNetwork } from './chrome-network.js';
import { PageRecorder } from './chrome-record.js';
import type { RecordingHost } from './recorder.js';
import { ChromeStorage } from './chrome-storage.js';
import { debug } from './debug.js';
import type { PageSeed } from './lighthouse.js';
import { CdpError, METHOD_NOT_FOUND, type CdpCall, type CdpEvent, type EvaluateResult } from './metro-debugger.js';
import { relayEvent, releaseEvent, siteOf, type Request, type SiteTable } from './metro-events.js';
import { MAX_HELD_EVENTS, openSession, type Session } from './metro-relay.js';
import { resendIn } from './resend.js';
import type { JoinOptions, PerfControl, SessionSink } from './server.js';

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
  /** What slows a session's page down and watches it, for viewers to reach; undefined once the page load ended. */
  setPerfControl(sessionId: string, control: PerfControl | undefined): void;
  /** Gives `apply` the mock rules of the session's app, now and as they change, until it is undefined. */
  setMockControl(sessionId: string, apply: ((book: MockBook) => void) | undefined): void;
  /** Where recordings go; the page cannot be recorded without it. */
  recordings?: RecordingHost;
  /** Shown in the UI and the terminal. */
  hint(message: string): void;
  /** Printed in the terminal only. */
  log(line: string): void;
}

/** Not Chrome's: what a mock rule did to a request, which waits its turn among the browser's own events of it. */
const MOCK_EVENT = 'Capybara.mock';

/** Requests are Chrome's own relay's; the Metro one only reads logs here. */
const NO_REQUESTS = new Map<string, Request>();

/**
 * When a page load is decided: as its DOM is in if its SDK has started by then, as one in module scripts has; else
 * once it has loaded, as an SDK in async scripts, the way Next.js loads it, starts after the DOM. Meanwhile the page is
 * looked at again this often, and decided anyway after `DECIDE_MAX_MS`.
 */
const DECIDE_AFTER_MS = 5_000;
const DECIDE_MAX_MS = 60_000;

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
  return flag.until;
})()`;
/**
 * The lease a page just set itself, in the page's own clock, which also dates its requests. Counted from when the
 * answer is heard here, a request made in between would be left by both the SDK and the bridge.
 */
function leaseOf(until: unknown): { from: number; until: number } {
  const end = typeof until === 'number' ? until : Date.now() + LEASE_MS;
  return { from: end - LEASE_MS, until: end };
}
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
/**
 * What the web SDK records itself besides fetch and XHR, from which version on: WebSockets from the first, EventSources
 * and beacons since 0.10. Its network plugin does all three, so its plugin names do not tell.
 */
const SDK_RECORDS_SINCE: Record<string, string> = { WebSocket: '0.1.0', EventSource: '0.10.0', Ping: '0.10.0' };

const OLD_SDK_NOTE =
  "The page's fetch and XHR requests come from its SDK, without what the browser itself saw of them (the headers that went over the wire, cookies, redirects). A newer @capybara-devtools/web leaves them to Capybara's Chrome, which shows all of that.";

/** Conditions kept in a page load's `perf.env`, the latest last. */
const MAX_PERIODS = 20;
/** Network rules Capybara set in a tab, remembered to tell its slowed requests by. */
const MAX_RULES = 1_000;

const CONTROL_NAMES: Record<PerfControlName, string> = {
  cpu: 'slow its CPU down',
  network: 'slow its network down',
  cache: 'disable its cache',
  overlays: 'draw overlays',
  monitor: 'read its Performance monitor',
  trace: 'record a trace of it',
  profile: 'profile its JavaScript',
  heap: 'take a snapshot of its heap',
  coverage: 'tell which of its code runs',
};

/** Controls that write a file, which takes a place to keep it. */
const RECORDED = new Set<PerfControlName>(['trace', 'profile', 'heap', 'coverage']);
const RECORDED_BY: Record<Exclude<RecordingKind, 'lighthouse'>, PerfControlName> = { trace: 'trace', cpu: 'profile', heap: 'heap', coverage: 'coverage' };

const OVERLAY_NAMES = new Set<PerfOverlay>(['paint', 'layout-shifts', 'fps']);

const PROBE = `JSON.stringify({
  sdk: (function () {
    var client = globalThis.${CLIENT_GLOBAL};
    return client && typeof client === 'object' && client.session && typeof client.session.id === 'string' ? client.session.id : null;
  })(),
  loading: document.readyState !== 'complete',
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
  })(),
  version: (function () {
    var client = globalThis.${CLIENT_GLOBAL};
    var sdk = client && client.session && client.session.sdk;
    return sdk && typeof sdk.version === 'string' ? sdk.version : null;
  })()
})`;

interface Probe {
  sdk: string | null;
  /** Its scripts may still be to come, and the SDK with them. */
  loading?: boolean;
  title: string;
  userAgent: string;
  timeOrigin: number | null;
  entryTypes: string[];
  hidden: boolean;
  /** What the SDK's network plugin told the bridge; missing from SDKs that record fetch and XHR whatever happens. */
  network?: BridgeNetworkInfo | null;
  /** The bridge's flag was on in the page from its start, so the SDK recorded none of its fetch and XHR requests. */
  flagged?: boolean;
  /** The SDK's version, which tells what else it records. */
  version?: string | null;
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
  /** What the page load's session is told of what Capybara can measure, without the conditions. */
  env?: PerfEnvPayload;
  /** Sends to the page load's session: its own, or the SDK's. */
  emit?: SessionSink['emit'];
  /** The conditions of this page load, the latest last; none while it ran at full speed from its start. */
  periods: PerfConditions[];
  /** The session viewers reach its perf control by. */
  controlFor?: string;
  /** Another DevTools client set the tab's network rule first, and viewers were told. */
  foreignRule?: boolean;
  /** Its load event came: the scripts of its HTML have run, async ones too. */
  loaded?: boolean;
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
  /**
   * What Capybara slows the tab down with, and since when (epoch ms). Chrome keeps it through reloads and navigations,
   * and lets go of it as Capybara's socket closes.
   */
  private conditions: Conditions = FULL_SPEED;
  private conditionsSince = 0;
  /** Network rules Capybara set in the tab: a request that names one was slowed down by Capybara. */
  private readonly rules = new Set<string>();
  /** Capybara's rules that leave its own address at full speed. */
  private readonly exemptRules = new Set<string>();
  /** What the browser has of the controls, found once: one it lacks is left out, with why. */
  private controls: Promise<{ controls: PerfControlName[]; notes: string[] }> | undefined;
  private readonly monitor: ChromeMonitor;
  private readonly recorder: PageRecorder | undefined;
  /** The rules of the page's app stay through its reloads, whose first requests go out before it has a session again. */
  private readonly mock: ChromeMock;
  private mockOrigin: string | undefined;

  constructor(
    readonly targetId: string,
    readonly sessionId: string,
    private readonly host: PageHost,
    url: string,
    waiting: boolean,
  ) {
    this.monitor = new ChromeMonitor({
      call: (method, params) => this.host.call(method, params ?? {}, { sessionId: this.sessionId }),
      emit: (payload) => this.doc?.emit?.('perf.samples', payload),
    });
    const { recordings } = host;
    this.recorder =
      recordings &&
      new PageRecorder({
        ...recordings,
        frame: targetId,
        call: (method, params, timeout) => this.host.call(method, params ?? {}, { sessionId: this.sessionId, ...(timeout !== undefined && { timeout }) }),
        browserName: () => this.host.browserName(),
        conditions: () => conditionsLabel(publicConditions(this.conditions, 0)),
        monitoring: () => this.monitor.watching,
        origin: () => (this.doc && this.host.isLocal(this.doc.url) ? originOf(this.doc.url) : undefined),
        keepsDom: () => this.conditions.overlays.length > 0,
      });
    this.mock = new ChromeMock({
      call: (method, params, session) => this.host.call(method, params, { sessionId: session }),
      leave: (paused) => this.host.ignore(paused.request.url) || (paused.resourceType === 'Document' && paused.frameId === this.targetId && originOf(paused.request.url) !== this.mockOrigin),
      mark: (networkId, mock) => {
        if (networkId) this.onRequest({ method: MOCK_EVENT, params: { requestId: networkId, mock }, sessionId: this.sessionId });
      },
    });
    this.mock.attach(sessionId, 'page');
    this.ready = this.setUp(url, waiting);
  }

  /** Requests to Capybara itself, as the SDK's socket, which its network conditions leave alone. */
  private get exempt(): string {
    return `*://*:${new URL(this.host.capybaraUrl).port}/*`;
  }

  /** Capybara slows the tab down now. */
  get slowed(): boolean {
    return !sameConditions(this.conditions, FULL_SPEED);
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
    if (fromPage && this.recorder?.onEvent(event.method, event.params)) return;
    switch (event.method) {
      case 'Fetch.requestPaused':
        void this.mock.onPaused(event.params as PausedRequest, event.sessionId ?? this.sessionId);
        return;
      case 'Target.attachedToTarget':
        this.attachChild(event.params as AttachedToTarget);
        return;
      case 'Target.detachedFromTarget': {
        const { sessionId } = event.params as { sessionId: string };
        if (!this.children.delete(sessionId)) return;
        this.mock.detach(sessionId);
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
        if (!fromPage || !this.doc) return;
        if (event.method === 'Page.loadEventFired') this.doc.loaded = true;
        if (this.doc.state === 'deciding') void this.decide(this.doc);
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
    this.onRequest(event);
  }

  /** In line: with a page load still waiting for its commit, or for its session, when that is whose request it is. */
  private onRequest(event: CdpEvent): void {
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
    // Before it runs, so its first requests are slowed down as the page's are.
    steps.push(...this.sendConditions(sessionId, conditionCalls(targetInfo.type, this.conditions, FULL_SPEED, { exempt: this.exempt })));
    steps.push(...this.mock.attach(sessionId, targetInfo.type));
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
      periods: this.slowed ? [publicConditions(this.conditions, this.conditionsSince)] : [],
    };
    this.doc = doc;
    // Another site's page: the rules were not for it.
    if (originOf(url) !== this.mockOrigin) void this.mock.set({ rules: [] });
    if (!this.explicit && !this.host.isLocal(url)) {
      doc.state = 'skipped';
      for (const event of held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
      // Nothing shows the slowdown of a page Capybara does not read, so it does not stay.
      if (this.slowed) {
        void this.setConditions(FULL_SPEED).then(
          () => this.host.hint(`Capybara stopped slowing down a tab of ${this.host.browserName()}: it went to ${hostOf(url)}, which Capybara does not read.`),
          (error: unknown) => debug('Could not stop slowing a tab down', error),
        );
      }
      return;
    }
    doc.held = held;
    if (late) {
      void this.decide(doc);
      return;
    }
    // The lease the flag script gave the page's SDK, if it has one, is kept up while the page is decided, which a
    // slow page takes longer than: its requests stay the bridge's from the first.
    doc.leases = [{ from: 0, until: doc.startedAt + LEASE_MS }];
    doc.renew = setInterval(() => this.renewLease(doc), RENEW_MS);
    doc.renew.unref?.();
    this.decideLater(doc);
  }

  private renewLease(doc: Doc): void {
    void this.evaluate(LEASE, (until) => {
      const lease = leaseOf(until);
      doc.leases = [...(doc.leases ?? []).filter((one) => one.until > lease.from - 60_000), lease];
    });
  }

  private stopRenewing(doc: Doc): void {
    clearInterval(doc.renew);
    doc.renew = undefined;
  }

  private decideLater(doc: Doc): void {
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
    const [probe, found] = await Promise.all([
      this.host
        .call<EvaluateResult>('Runtime.evaluate', { expression: PROBE, returnByValue: true, ...(this.contextId && { contextId: this.contextId }) }, { sessionId: this.sessionId })
        .then((reply) => parseProbe(reply.result?.value))
        .catch((error: unknown) => {
          debug(`Could not check ${doc.url} for the SDK`, error);
          return undefined;
        }),
      this.probeControls(),
    ]);
    if (doc.state !== 'deciding' || doc !== this.doc || this.ended) return;
    // It loaded while the answer was on its way, and its SDK may have started since.
    if (!probe?.sdk && probe?.loading && doc.loaded) return this.decide(doc);
    // No SDK yet: one in async scripts would only start before the load event. A page that had loaded before Capybara
    // came is decided at once; one Capybara came to while it loaded is not.
    const loading = doc.late ? probe?.loading === true && !doc.loaded : !doc.loaded;
    if (!probe?.sdk && loading && Date.now() - doc.startedAt < DECIDE_MAX_MS) {
      this.decideLater(doc);
      return;
    }
    if (probe?.sdk) {
      await this.joinSdk(doc, probe, probe.sdk);
      return;
    }
    // No SDK: nothing reads the flag.
    this.stopRenewing(doc);
    const info: SessionInfo = {
      id: randomUUID(),
      appName: probe?.title?.trim() || hostOf(doc.url),
      platform: 'web',
      sdk: { name: CHROME_SDK, version: this.host.version },
      startedAt: doc.startedAt,
      url: doc.url,
      ...(probe?.userAgent && { userAgent: probe.userAgent }),
      runtime: `${this.host.browserName()} · no SDK`,
      plugins: ['console', 'errors', 'network', 'mock', 'resend', 'performance', 'storage', 'app'],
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
    doc.emit = (kind, payload, ts) => session.emit(kind, payload, ts);
    doc.storage = this.storage(doc, false, (kind, payload) => session.emit(kind, payload));
    const site = (frames: Parameters<typeof siteOf>[0]) => siteOf(frames, { sites: doc.sites, session });
    doc.network = new ChromeNetwork({
      emit: (kind, payload, ts) => session.emit(kind, payload, ts),
      call: (method, params, sessionId) => this.host.call(method, params, { sessionId }),
      ignore: (url) => this.host.ignore(url),
      site,
      label: () => doc.url,
      onCookies: () => doc.storage?.changed('cookies'),
      throttles: (rule) => this.throttles(doc, rule),
    });
    const network = doc.network;
    doc.console = new ChromeConsole({
      emit: (kind, payload, ts) => session.emit(kind, payload, ts),
      site,
      requestFor: (url) => network.requestFor(url),
    });
    doc.env = {
      source: 'chrome',
      ...(probe?.timeOrigin != null && { timeOrigin: probe.timeOrigin }),
      ...(probe && { entryTypes: probe.entryTypes }),
      ...(probe?.hidden && { background: true as const }),
    };
    this.control(doc, info.id, true);
    this.emitEnv(doc, found);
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
        // An SDK that leaves its requests to the bridge leaves their mocking to it too.
        plugins: yields ? ['browser', 'mock', 'resend'] : ['browser'],
        onCommand: (plugin, method, params, from) =>
          plugin === 'resend' ? this.resend(doc, method, params) : plugin === 'mock' && method === 'status' ? Promise.resolve(this.mock.book()) : plugin === 'browser' && doc.storage ? doc.storage.command(method, params, from) : Promise.reject(new Error(`Unknown command ${plugin}.${method}`)),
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
      this.stopRenewing(doc);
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
      await this.evaluate(LEASE, (until) => {
        mark = this.counter + 1;
        doc.leases = [leaseOf(until)];
      });
      if (doc !== this.doc || doc.state !== 'deciding') {
        sink.close();
        return;
      }
      doc.bridgedFrom = mark;
    } else if (yields) {
      // The flag the page got at its start, kept up since.
      doc.bridgedFrom = 0;
      doc.leases ??= [{ from: 0, until: doc.startedAt + LEASE_MS }];
    }
    doc.state = 'sdk';
    doc.sink = sink;
    doc.emit = (kind, payload, ts) => sink.emit(kind, payload, ts);
    doc.storage = this.storage(doc, true, (kind, payload) => sink.emit(kind, payload));
    if (yields) {
      doc.renew ??= setInterval(() => this.renewLease(doc), RENEW_MS);
      doc.renew.unref?.();
    } else {
      // An older SDK reads no flag.
      this.stopRenewing(doc);
    }
    // An older SDK records less: what it leaves out, as SDK 0.9's EventSources and beacons, the bridge records. One
    // that does not say its version is taken for a recent one, which records them all.
    const sdkRecords = (type: string | undefined) => {
      const since = SDK_RECORDS_SINCE[type ?? ''];
      return since !== undefined && (yields || !probe.version || (compareVersions(probe.version, since) ?? 0) >= 0);
    };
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
      skip: (type, bridged) => (type === 'Fetch' || type === 'XHR' ? !(yields && bridged) : sdkRecords(type)),
      ...(redacted.size > 0 && { redacted }),
      ...(settings && { maxBody: settings.maxBodySize }),
      site,
      label: () => doc.url,
      onCookies: () => doc.storage?.changed('cookies'),
      throttles: (rule) => this.throttles(doc, rule),
    });
    const network = doc.network;
    doc.console = new ChromeConsole({
      emit: (kind, payload, ts) => sink.emit(kind, payload, ts),
      site,
      requestFor: (url) => network.requestFor(url),
    });
    this.control(doc, sdk, yields);
    void this.announce(doc);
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
  private evaluate(expression: string, onReply?: (value: unknown) => void): Promise<unknown> {
    return this.host
      .call<EvaluateResult>('Runtime.evaluate', { expression, returnByValue: true, ...(this.contextId && { contextId: this.contextId }) }, { sessionId: this.sessionId, ...(onReply && { onReply: (answer: unknown) => onReply((answer as EvaluateResult | undefined)?.result?.value) }) })
      .then((answer) => answer?.result?.value)
      .catch((error: unknown) => debug(`Could not run code in ${this.doc?.url ?? 'a tab'}`, error));
  }

  /** Has the page send a request: its own `fetch` does, with the page's cookies, origin and policies. */
  private resend(doc: Doc, method: string, params: unknown): Promise<unknown> {
    const { network } = doc;
    if (method !== 'send' || !network) return Promise.reject(new Error('The page is not ready to send requests'));
    return resendIn(network.expected, params, {
      evaluate: (expression) => this.evaluate(expression),
      pageUrl: doc.url,
      browser: true,
      hidden: (id, name) => network.hidden(id, name),
    });
  }

  private command(doc: Doc, plugin: string, method: string, params: unknown, local: boolean): Promise<unknown> {
    if (plugin === 'storage' && doc.storage) return doc.storage.command(method, params, { local });
    if (plugin === 'mock' && method === 'status') return Promise.resolve(this.mock.book());
    if (plugin === 'resend') return this.resend(doc, method, params);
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
    if (event.method === MOCK_EVENT) {
      const { requestId, mock } = event.params as { requestId: string; mock: Parameters<ChromeNetwork['mark']>[1] };
      doc.network?.mark(requestId, mock);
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
      if (report) session.emit(report.kind, report.payload as never, report.ts, report.mono);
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
    if (doc.controlFor) {
      this.host.setPerfControl(doc.controlFor, undefined);
      this.host.setMockControl(doc.controlFor, undefined);
    }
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
    this.monitor.stop();
    this.recorder?.end();
    void this.mock.stop();
    this.finish();
    this.ended = true;
  }

  // ---------------------------------------------------------------------------
  // Conditions and the Performance monitor
  // ---------------------------------------------------------------------------

  /** Viewers reach this page load's controls through its session; `mocks` when its requests are the bridge's to answer. */
  private control(doc: Doc, sessionId: string, mocks: boolean): void {
    doc.controlFor = sessionId;
    this.mockOrigin = originOf(doc.url);
    if (mocks) {
      this.host.setMockControl(sessionId, (book) => {
        if (doc === this.doc && !this.ended) void this.mock.set(book);
      });
    }
    this.host.setPerfControl(sessionId, {
      act: (action) => (doc === this.doc && !this.ended ? this.act(action, sessionId) : Promise.reject(new Error('The page has gone'))),
      seed: () => this.seed(doc),
    });
    this.recorder?.adopt(sessionId);
  }

  /** What signs its user in: the cookies of the page and of what it asked, and its own storage. */
  private async seed(doc: Doc): Promise<PageSeed> {
    const urls = [...new Set([doc.url, ...(doc.network?.addresses() ?? [])])];
    const [{ cookies }, stores] = await Promise.all([
      this.host.call<{ cookies: Array<Record<string, unknown>> }>('Network.getCookies', { urls }, { sessionId: this.sessionId }),
      this.evaluate(`JSON.stringify({ origin: location.origin, localStorage: Object.entries(localStorage), sessionStorage: Object.entries(sessionStorage) })`),
    ]);
    const own = JSON.parse(String(stores ?? 'null')) as Omit<PageSeed, 'cookies'> | null;
    if (!own) throw new Error('The page did not say what it has stored');
    return { ...own, cookies: cookies.map(cookieParam) };
  }

  private async act(action: PerfAction, session: string): Promise<unknown> {
    const { controls } = await this.probeControls();
    const lacking = (control: PerfControlName) => {
      if (!controls.includes(control)) throw new Error(`${this.host.browserName()} cannot ${CONTROL_NAMES[control]}`);
    };
    switch (action?.kind) {
      case 'monitor':
        lacking('monitor');
        return { until: this.monitor.lease(action.ttl) };
      case 'record': {
        if (!this.recorder || action.what === 'lighthouse' || !Object.hasOwn(RECORDED_BY, action.what)) throw new Error('Unknown recording');
        lacking(RECORDED_BY[action.what]);
        return this.recorder.record(session, action);
      }
      case 'stop':
        return this.recorder?.stop(action.id);
      case 'reset':
        return this.setConditions(FULL_SPEED);
      case 'conditions': {
        const next = { ...this.conditions, overlays: [...this.conditions.overlays] };
        if (action.cpu !== undefined) {
          if (typeof action.cpu !== 'number' || !(action.cpu >= 1 && action.cpu <= PERF_MAX_CPU_RATE)) throw new Error(`CPU slowdown goes from 1 to ${PERF_MAX_CPU_RATE}`);
          if (action.cpu !== 1) lacking('cpu');
          next.cpu = action.cpu;
        }
        if (action.network !== undefined) {
          if (action.network !== 'off' && !isPerfNetworkPreset(action.network)) throw new Error(`No network preset ${String(action.network)}`);
          if (action.network !== 'off') lacking('network');
          next.network = action.network;
        }
        if (action.cacheDisabled !== undefined) {
          if (action.cacheDisabled) lacking('cache');
          next.cacheDisabled = action.cacheDisabled === true;
        }
        if (action.overlays !== undefined) {
          if (!Array.isArray(action.overlays) || action.overlays.some((overlay: PerfOverlay) => !OVERLAY_NAMES.has(overlay))) throw new Error('Overlays are paint, layout-shifts and fps');
          if (action.overlays.length > 0) lacking('overlays');
          next.overlays = [...new Set(action.overlays)];
        }
        return this.setConditions(next);
      }
      default:
        throw new Error('Unknown action');
    }
  }

  /** Puts the tab and every frame and worker under it at `next`, and tells the page load's session. */
  private async setConditions(next: Conditions): Promise<PerfConditions> {
    const before = this.conditions;
    const doc = this.doc;
    if (sameConditions(before, next)) return publicConditions(next, this.conditionsSince);
    // Set first: a frame or worker attaching meanwhile gets these in its own batch.
    this.conditions = next;
    this.conditionsSince = Date.now();
    const since = this.conditionsSince;
    const targets = [{ sessionId: this.sessionId, type: 'page' }, ...this.children.values()];
    const replies = targets.map(({ sessionId, type }) => Promise.all(this.sendConditions(sessionId, conditionCalls(type, next, before, { exempt: this.exempt }))));
    const failed = (await Promise.all(replies)).flat().filter((reply): reply is Error => reply instanceof Error);
    if (doc && doc === this.doc) {
      doc.periods = [...doc.periods, publicConditions(next, since)].slice(-MAX_PERIODS);
      await this.announce(doc);
    }
    const label = conditionsLabel(publicConditions(next, since));
    const was = conditionsLabel(publicConditions(before, 0));
    // Overlays change no label: the terminal has said it already.
    if (label && label !== was) this.host.log(`Capybara slows ${doc ? hostOf(doc.url) : 'a tab'} down in ${this.host.browserName()}: ${label}, until it is turned off.`);
    else if (!label && was) this.host.log(`${doc ? hostOf(doc.url) : 'A tab'} runs at full speed again in ${this.host.browserName()}.`);
    if (failed.length > 0) throw new Error(`${this.host.browserName()} did not take it all: ${failed[0]!.message}`);
    return publicConditions(next, since);
  }

  /**
   * Sends the calls to one target in a row, without waiting between them; each answer is an error or not. The page's
   * own failures count, those of a frame or worker gone meanwhile do not.
   */
  private sendConditions(sessionId: string, calls: ConditionCall[]): Array<Promise<Error | undefined>> {
    return calls.map(({ method, params }) =>
      this.host.call<{ ruleIds?: string[] }>(method, params, { sessionId }).then(
        (reply) => {
          // The rule for every URL slows requests down; the one for Capybara's own address leaves them alone.
          const entries = (params as { matchedNetworkConditions?: Array<{ urlPattern: string }> }).matchedNetworkConditions ?? [];
          (reply?.ruleIds ?? []).forEach((rule, index) => {
            const known = entries[index]?.urlPattern === '' ? this.rules : this.exemptRules;
            known.add(rule);
            if (known.size > MAX_RULES) known.delete(known.values().next().value!);
          });
          return undefined;
        },
        (error: unknown) => {
          debug(`${method} failed in a target of a tab`, error);
          return sessionId === this.sessionId ? (error instanceof Error ? error : new Error(String(error))) : undefined;
        },
      ),
    );
  }

  /** Whether Capybara's rule slowed a request; another client's, set first, keeps Capybara's from applying (spike 07). */
  private throttles(doc: Doc, rule: string): boolean {
    if (this.rules.has(rule)) return true;
    if (this.exemptRules.has(rule)) return false;
    if (this.conditions.network !== 'off' && !doc.foreignRule) {
      doc.foreignRule = true;
      this.host.hint(
        `Another DevTools client slows the network of ${hostOf(doc.url)} in ${this.host.browserName()}, as DevTools does when its throttling is on: Chrome keeps the first rule set, so Capybara's ${conditionsLabel({ network: this.conditions.network, since: 0 })} does not apply. Turn it off there.`,
      );
    }
    return false;
  }

  /** Tells the page load's session what Capybara can do in the page and under which conditions it runs. */
  private async announce(doc: Doc): Promise<void> {
    this.emitEnv(doc, await this.probeControls());
  }

  private emitEnv(doc: Doc, { controls, notes }: { controls: PerfControlName[]; notes: string[] }): void {
    if (doc !== this.doc || !doc.emit) return;
    const base: PerfEnvPayload = doc.env ?? { source: 'chrome' };
    const current = doc.periods.at(-1);
    doc.emit('perf.env', {
      ...base,
      controls,
      ...(notes.length > 0 && { notes: [...(base.notes ?? []), ...notes] }),
      ...(current && { conditions: current }),
      ...(doc.periods.length > 1 && { earlier: doc.periods.slice(0, -1) }),
    });
  }

  /** Which controls the browser has: each command asked without its parameters refuses them if it is there (spike 19). */
  private probeControls(): Promise<{ controls: PerfControlName[]; notes: string[] }> {
    this.controls ??= (async () => {
      const on = { sessionId: this.sessionId };
      const there = (method: string, params: object = {}) =>
        this.host.call(method, params, on).then(
          () => true,
          (error: unknown) => !(error instanceof CdpError && error.code === METHOD_NOT_FOUND),
        );
      const found = await Promise.all([
        ...CONTROL_PROBES.filter(({ control }) => this.recorder || !RECORDED.has(control)).map(async ({ control, method }) => ({ control, there: await there(method) })),
        there('Performance.getMetrics').then((answer) => ({ control: 'monitor' as const, there: answer })),
      ]);
      const missing = found.filter((one) => !one.there).map((one) => one.control);
      return {
        controls: found.filter((one) => one.there).map((one) => one.control),
        notes: missing.map((control) => `${this.host.browserName()} cannot ${CONTROL_NAMES[control]} through the DevTools protocol, so Capybara cannot either.`),
      };
    })();
    return this.controls;
  }
}

/** The conditions as viewers are told of them: only what is on. */
function publicConditions(conditions: Conditions, since: number): PerfConditions {
  return {
    ...(conditions.cpu !== 1 && { cpu: conditions.cpu }),
    ...(conditions.network !== 'off' && { network: conditions.network }),
    ...(conditions.cacheDisabled && { cacheDisabled: true }),
    ...(conditions.overlays.length > 0 && { overlays: [...conditions.overlays] }),
    since,
  };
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

/** A cookie as the browser told of it, as it takes one: without a domain when it is of that host alone. */
function cookieParam({ name, value, domain, path, secure, httpOnly, sameSite, expires, priority, partitionKey }: Record<string, any>): object {
  return {
    name,
    value,
    path,
    secure,
    httpOnly,
    ...(String(domain).startsWith('.') ? { domain } : { url: `${secure ? 'https' : 'http'}://${domain}${path}` }),
    ...(sameSite && { sameSite }),
    ...(expires > 0 && { expires }),
    ...(priority && { priority }),
    ...(partitionKey && { partitionKey }),
  };
}
