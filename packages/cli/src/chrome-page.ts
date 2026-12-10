import { randomUUID } from 'node:crypto';
import { CLIENT_GLOBAL } from '@capybara-devtools/core';
import { CHROME_SDK, MAX_BODY_SIZE, type SessionInfo } from '@capybara-devtools/protocol';
import type { RemoteObject } from './cdp.js';
import { parsePerfReport, PERF_BINDING } from './chrome-collector.js';
import { ChromeConsole } from './chrome-console.js';
import { ChromeNetwork } from './chrome-network.js';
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

const PROBE = `JSON.stringify({
  sdk: (function () {
    var client = globalThis.${CLIENT_GLOBAL};
    return client && typeof client === 'object' && client.session && typeof client.session.id === 'string' ? client.session.id : null;
  })(),
  title: document.title,
  userAgent: navigator.userAgent,
  timeOrigin: typeof performance.timeOrigin === 'number' ? performance.timeOrigin : null,
  entryTypes: typeof PerformanceObserver === 'function' && PerformanceObserver.supportedEntryTypes ? PerformanceObserver.supportedEntryTypes.slice() : [],
  hidden: document.visibilityState === 'hidden' && !document.prerendering
})`;

interface Probe {
  sdk: string | null;
  title: string;
  userAgent: string;
  timeOrigin: number | null;
  entryTypes: string[];
  hidden: boolean;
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
  groups: { depth: number };
  sites: SiteTable;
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
    ].map((reply) => reply.catch((error: unknown) => debug(`Setting up a tab of ${this.host.browserName()} failed`, error)));
    await Promise.all(replies);
    if (waiting) await call('Runtime.runIfWaitingForDebugger', {}, on).catch(() => {});
    if (this.ended) return;
    // A tab that was already showing a page: what it did before is missing, but it is read from here on.
    if (!waiting && url && url !== 'about:blank') {
      const loaderId = await call<{ frameTree: { frame: { loaderId?: string } } }>('Page.getFrameTree', {}, on)
        .then((tree) => tree.frameTree.frame.loaderId)
        .catch(() => undefined);
      if (!this.doc && !this.ended) this.begin(url, loaderId, true);
    }
  }

  /** An event of this tab's session or of a frame or worker under it. */
  onEvent(event: CdpEvent): void {
    if (this.ended) return;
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
      event.method.startsWith('Network.');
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
    if (!doc || doc.state === 'skipped' || doc.state === 'sdk') {
      release();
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
      doc.state = 'sdk';
      // The SDK records the page itself; what Chrome adds to its session comes through the sink.
      doc.sink = this.host.join(probe.sdk);
      for (const event of doc.held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
      doc.held = [];
      debug(`${doc.url} runs the SDK, so Chrome adds to its session`);
      this.host.changed();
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
      plugins: ['console', 'errors', 'network', 'performance', 'app'],
      ...(doc.late && { attachedLate: true }),
    };
    doc.state = 'reading';
    doc.session = openSession(
      this.host.capybaraUrl,
      info,
      () => {
        if (this.doc === doc) this.finish();
      },
      (command) => this.command(doc, command.plugin, command.method, command.params),
    );
    const session = doc.session;
    const site = (frames: Parameters<typeof siteOf>[0]) => siteOf(frames, { sites: doc.sites, session });
    doc.network = new ChromeNetwork({
      emit: (kind, payload, ts) => session.emit(kind, payload, ts),
      call: (method, params, sessionId) => this.host.call(method, params, { sessionId }),
      ignore: (url) => this.host.ignore(url),
      site,
      label: () => doc.url,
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

  private command(doc: Doc, plugin: string, method: string, params: unknown): Promise<unknown> {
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

  /** Ends the current page load's session. */
  private finish(): void {
    const doc = this.doc;
    if (!doc) return;
    clearTimeout(doc.timer);
    for (const event of doc.held) releaseEvent(event, (objects) => this.host.release(event.sessionId ?? this.sessionId, objects));
    doc.held = [];
    doc.network?.dispose();
    const wasRead = doc.state === 'reading' || doc.state === 'sdk';
    doc.session?.close();
    doc.sink?.close();
    doc.state = 'skipped';
    this.doc = undefined;
    if (wasRead) this.host.changed();
  }

  /** Reads the page this tab shows now, whatever its host, from here on. */
  watch(): void {
    this.explicit = true;
    const doc = this.doc;
    if (doc?.state === 'skipped' && doc.url && doc.url !== 'about:blank') this.begin(doc.url, doc.loaderId, true);
  }

  end(): void {
    if (this.ended) return;
    this.finish();
    this.ended = true;
  }
}

interface AttachedToTarget {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string };
  waitingForDebugger: boolean;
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
