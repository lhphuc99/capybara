import { WebSocket, type RawData } from 'ws';
import type { RemoteObject } from './cdp.js';

export interface CallOptions {
  /** Milliseconds; `CALL_TIMEOUT_MS` when left out. */
  timeout?: number;
  /** A target's session on a browser socket (`Target.attachToTarget` with `flatten`). */
  sessionId?: string;
  /** Runs as a successful answer comes, before any event that came after it on the socket is passed on. */
  onReply?(result: unknown): void;
}

export type CdpCall = <T>(method: string, params?: object, options?: CallOptions) => Promise<T>;

export interface CdpEvent {
  method: string;
  params: unknown;
  /** The target's session it came from, on a browser socket. */
  sessionId?: string;
}

interface CdpReply {
  result?: unknown;
  error?: { message: string; code?: number };
}

export interface EvaluateResult {
  result?: { value?: unknown };
}

export class CdpError extends Error {
  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }
}

export const CALL_TIMEOUT_MS = 3_000;
/** JSON-RPC "method not found". */
export const METHOD_NOT_FOUND = -32601;
/** Expo's dev server accepts a debugger socket and drops it right away when the Origin isn't its own address. */
const ORIGIN_CHECK_MS = 300;
/** A browser socket that answers no ping within this long is taken for gone. */
const PING_MS = 15_000;

/** Calls methods over a debugger socket and passes its events on; calls fail until a socket is attached. */
export class CdpClient {
  private socket: WebSocket | undefined;
  private nextId = 0;
  private readonly calls = new Map<number, (reply: CdpReply) => void>();

  constructor(private readonly onEvent: (event: CdpEvent) => void) {}

  /** `keepAlive` pings the socket, as a browser's can stay open after the browser is gone, e.g. a phone unplugged. */
  attach(socket: WebSocket, { keepAlive = false }: { keepAlive?: boolean } = {}): void {
    this.socket = socket;
    socket.on('message', (data) => this.receive(data));
    // Calls in flight have no answer coming.
    socket.on('close', () => this.failAll('The connection closed'));
    if (!keepAlive) return;
    let answered = true;
    socket.on('pong', () => (answered = true));
    const timer = setInterval(() => {
      if (!answered) {
        socket.terminate();
        return;
      }
      answered = false;
      socket.ping();
    }, PING_MS);
    timer.unref();
    socket.on('close', () => clearInterval(timer));
  }

  readonly call: CdpCall = <T>(method: string, params: object = {}, options: CallOptions = {}): Promise<T> =>
    new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected'));
        return;
      }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`${method} timed out`));
      }, options.timeout ?? CALL_TIMEOUT_MS);
      this.calls.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error) {
          reject(new CdpError(reply.error.message, reply.error.code));
          return;
        }
        options.onReply?.(reply.result);
        resolve(reply.result as T);
      });
      // Browsers refuse any key but these four, without saying which call it was.
      socket.send(JSON.stringify(options.sessionId ? { id, method, sessionId: options.sessionId, params } : { id, method, params }));
    });

  /** Object handles stay alive in the app until released. */
  readonly release = (objects: RemoteObject[]): void => {
    for (const object of objects) {
      if (object.objectId) this.call('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
    }
  };

  close(): void {
    this.socket?.close();
    this.failAll('Closed');
  }

  private failAll(message: string): void {
    for (const reply of this.calls.values()) reply({ error: { message } });
    this.calls.clear();
  }

  private receive(data: RawData): void {
    let message: CdpReply & { id?: number; method?: string; params?: unknown; sessionId?: string };
    try {
      message = JSON.parse(data.toString()) as typeof message;
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (typeof message.id === 'number') {
      this.calls.get(message.id)?.(message);
      this.calls.delete(message.id);
    } else if (typeof message.method === 'string') {
      this.onEvent({
        method: message.method,
        params: message.params ?? {},
        ...(typeof message.sessionId === 'string' && { sessionId: message.sessionId }),
      });
    }
  }
}

/**
 * A browser's DevTools socket. Chrome refuses any socket that sends an Origin, unless started with
 * `--remote-allow-origins`, so none is sent.
 */
export function openCdpSocket(url: string, timeout = CALL_TIMEOUT_MS): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: timeout });
    const fail = (error: Error) => {
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.terminate();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('unexpected-response', (_request, response) => fail(new Error(`The browser refused the connection (HTTP ${response.statusCode})`)));
    socket.once('open', () => {
      socket.off('error', fail);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

/** Expo checks the Origin against its own address (127.0.0.1); plain Metro accepts any localhost origin. */
export async function connect(url: string, metroPort: number, signal: AbortSignal): Promise<WebSocket | undefined> {
  for (const host of ['127.0.0.1', 'localhost']) {
    if (signal.aborted) return undefined;
    const socket = await openSocket(url, `http://${host}:${metroPort}`, signal);
    if (socket) return socket;
  }
  return undefined;
}

function openSocket(url: string, origin: string, signal: AbortSignal): Promise<WebSocket | undefined> {
  return new Promise((resolve) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { origin, perMessageDeflate: false, handshakeTimeout: CALL_TIMEOUT_MS });
    } catch {
      resolve(undefined);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = () => {
      signal.removeEventListener('abort', fail);
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.terminate();
      resolve(undefined);
    };
    signal.addEventListener('abort', fail, { once: true });
    socket.once('error', fail);
    socket.once('close', fail);
    socket.once('open', () => {
      timer = setTimeout(() => {
        socket.off('error', fail);
        socket.off('close', fail);
        signal.removeEventListener('abort', fail);
        // Keep an error listener while the awaiting caller takes ownership.
        socket.on('error', () => {});
        resolve(socket);
      }, ORIGIN_CHECK_MS);
    });
  });
}
