import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

/** A command the fake browser received, as sent. */
export interface ReceivedCall {
  id: number;
  method: string;
  params: Record<string, any>;
  sessionId?: string;
  keys: string[];
}

type Handler = (params: Record<string, any>, sessionId: string | undefined) => unknown;

/** What the page of a tab answers to Capybara's check for the SDK. */
export interface PageProbe {
  sdk?: string | null;
  title?: string;
  userAgent?: string;
  /** Its scripts are still coming. */
  loading?: boolean;
  /** What the SDK's network plugin tells the bridge, and whether the bridge's flag was on from the page's start. */
  network?: Record<string, unknown> | null;
  flagged?: boolean;
  /** The SDK's version; a page with the SDK gets this branch's by default. */
  version?: string;
}

/**
 * A Chromium browser's DevTools port, as spike 07 and 15 saw it: `/json/version`, one browser socket with flattened
 * target sessions, attached tabs that wait for the debugger. Tests drive the events; calls get default answers.
 */
export class FakeChrome {
  readonly calls: ReceivedCall[] = [];
  /** The Origin header of each socket that connected, `undefined` for none. */
  readonly origins: Array<string | undefined> = [];
  /** Every path asked for over HTTP. */
  readonly paths: string[] = [];
  readonly handlers: Record<string, Handler> = {};
  /** By target id. */
  readonly probes = new Map<string, PageProbe>();
  product = 'Chrome/158.0.8127.108';
  port = 0;
  readonly path = '/devtools/browser/fake-browser';
  private socket: WebSocket | undefined;
  private readonly server: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true });
  private nextTarget = 0;
  /** Page sessions by target id. */
  readonly sessionOf = new Map<string, string>();
  readonly targetOf = new Map<string, string>();

  constructor() {
    this.server = http.createServer((req, res) => {
      this.paths.push(req.url ?? '');
      if (req.url === '/json/version') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ Browser: this.product, 'Protocol-Version': '1.3', webSocketDebuggerUrl: this.browserUrl }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    this.server.on('upgrade', (req, socket, head) => {
      if (req.url !== this.path) {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.origins.push(req.headers.origin);
        this.socket = ws;
        ws.on('message', (data) => void this.receive(ws, String(data)));
      });
    });
  }

  get browserUrl(): string {
    return `ws://127.0.0.1:${this.port}${this.path}`;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Drops the socket, as a browser that quit. */
  disconnect(): void {
    this.socket?.terminate();
  }

  emit(method: string, params: object, sessionId?: string): void {
    this.socket?.send(JSON.stringify(sessionId ? { method, params, sessionId } : { method, params }));
  }

  callsOf(method: string, sessionId?: string): ReceivedCall[] {
    return this.calls.filter((call) => call.method === method && (sessionId === undefined || call.sessionId === sessionId));
  }

  /** A tab attached at the browser's level, as auto-attach reports one. */
  attachPage(url = 'about:blank', { waiting = true, title = '' }: { waiting?: boolean; title?: string } = {}): { targetId: string; sessionId: string } {
    const n = ++this.nextTarget;
    const targetId = `T${n}`;
    const sessionId = `S${n}`;
    this.sessionOf.set(targetId, sessionId);
    this.targetOf.set(sessionId, targetId);
    this.emit('Target.targetCreated', { targetInfo: { targetId, type: 'page', url, title, attached: true } });
    this.emit('Target.attachedToTarget', { sessionId, targetInfo: { targetId, type: 'page', url, title }, waitingForDebugger: waiting });
    return { targetId, sessionId };
  }

  /** Any other target at the browser's level, e.g. an extension's service worker. */
  attachOther(type: string, url: string): string {
    const n = ++this.nextTarget;
    const sessionId = `S${n}`;
    this.emit('Target.attachedToTarget', { sessionId, targetInfo: { targetId: `T${n}`, type, url }, waitingForDebugger: true });
    return sessionId;
  }

  /** A frame or worker under a tab, as the tab's own auto-attach reports it. */
  attachChild(parentSession: string, type: string, url: string): string {
    const n = ++this.nextTarget;
    const sessionId = `C${n}`;
    this.emit('Target.attachedToTarget', { sessionId, targetInfo: { targetId: `T${n}`, type, url }, waitingForDebugger: true }, parentSession);
    return sessionId;
  }

  /** The tab's main frame starts loading `url` and commits it, with its document request. */
  navigate(sessionId: string, url: string, loaderId: string, { request = true }: { request?: boolean } = {}): void {
    const frameId = this.targetOf.get(sessionId)!;
    if (request) {
      this.emit(
        'Network.requestWillBeSent',
        { requestId: loaderId, loaderId, frameId, type: 'Document', timestamp: 1, wallTime: Date.now() / 1000, request: { url, method: 'GET', headers: {} }, initiator: { type: 'other' } },
        sessionId,
      );
      this.emit('Network.responseReceived', { requestId: loaderId, loaderId, frameId, type: 'Document', timestamp: 1.01, response: { url, status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, mimeType: 'text/html' } }, sessionId);
    }
    this.emit('Page.frameNavigated', { frame: { id: frameId, loaderId, url } }, sessionId);
    this.emit('Runtime.executionContextCreated', { context: { id: Number(loaderId.replace(/\D/g, '')) || 1, auxData: { isDefault: true, frameId } } }, sessionId);
    if (request) this.emit('Network.loadingFinished', { requestId: loaderId, timestamp: 1.02, encodedDataLength: 100 }, sessionId);
  }

  /** The document's DOM is in and it has loaded, when Capybara decides whether the page runs the SDK. */
  domContent(sessionId: string): void {
    this.domOnly(sessionId);
    this.emit('Page.loadEventFired', { timestamp: 2.5 }, sessionId);
  }

  /** The document's DOM is in, while its async scripts and images still load. */
  domOnly(sessionId: string): void {
    this.emit('Page.domContentEventFired', { timestamp: 2 }, sessionId);
  }

  private async receive(ws: WebSocket, data: string): Promise<void> {
    const message = JSON.parse(data) as { id: number; method: string; params?: Record<string, any>; sessionId?: string };
    const call: ReceivedCall = { id: message.id, method: message.method, params: message.params ?? {}, sessionId: message.sessionId, keys: Object.keys(message) };
    this.calls.push(call);
    const handler = this.handlers[message.method] ?? this.defaults[message.method];
    let reply: object;
    try {
      const result = handler ? await handler(call.params, call.sessionId) : {};
      reply = { id: message.id, result: result ?? {} };
    } catch (error) {
      reply = { id: message.id, error: { code: (error as { code?: number }).code ?? -32000, message: (error as Error).message } };
    }
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message.sessionId ? { ...reply, sessionId: message.sessionId } : reply));
  }

  private readonly defaults: Record<string, Handler> = {
    'Browser.getVersion': () => ({ product: this.product, protocolVersion: '1.3' }),
    'Target.createTarget': (params) => {
      const created = { targetId: '' };
      // The tab attaches after the answer, as Chrome's does.
      setTimeout(() => {
        const { targetId } = this.attachPage(params.url);
        created.targetId = targetId;
      }, 0);
      return { targetId: `T${this.nextTarget + 1}` };
    },
    'Target.attachToTarget': (params) => {
      const n = ++this.nextTarget;
      const sessionId = `S${n}`;
      this.sessionOf.set(params.targetId, sessionId);
      this.targetOf.set(sessionId, params.targetId);
      setTimeout(() => this.emit('Target.attachedToTarget', { sessionId, targetInfo: { targetId: params.targetId, type: 'page', url: 'https://example.com/', title: 'Example' }, waitingForDebugger: false }), 0);
      return { sessionId };
    },
    'Page.getFrameTree': (_params, sessionId) => ({ frameTree: { frame: { id: this.targetOf.get(sessionId ?? ''), loaderId: 'L-before' } } }),
    'Runtime.evaluate': (params, sessionId) => {
      if (typeof params.expression === 'string' && params.expression.includes('entryTypes')) {
        const probe = this.probes.get(this.targetOf.get(sessionId ?? '') ?? '') ?? {};
        return {
          result: {
            value: JSON.stringify({
              sdk: probe.sdk ?? null,
              loading: probe.loading ?? false,
              title: probe.title ?? 'A page',
              userAgent: probe.userAgent ?? 'Mozilla/5.0 Chrome/158.0.0.0',
              timeOrigin: 1_000,
              entryTypes: ['navigation'],
              hidden: false,
              network: probe.network ?? null,
              flagged: probe.flagged ?? false,
              version: probe.sdk ? (probe.version ?? '0.11.0') : null,
            }),
          },
        };
      }
      return { result: { type: 'undefined' } };
    },
  };
}
