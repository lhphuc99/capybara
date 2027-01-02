import {
  COMMAND_TIMEOUT_MS,
  mergeAdapters,
  VIEWER_PATH,
  perfAppKey,
  type AppCommands,
  type NetworkCommands,
  type CapybaraEvent,
  type ClearScope,
  type CommandResult,
  type MockBook,
  type MockOp,
  type MockRule,
  type NetworkDiagnosis,
  RECORDINGS_PATH,
  type HeapAnswer,
  type PerfAction,
  type PerfRecordingPayload,
  type RecordingView,
  type PerfBaseline,
  type ScriptPosition,
  type ServerInfo,
  type SourcePosition,
  type ServerToViewer,
  type SendRequest,
  type SendResult,
  type SessionInfo,
  type SessionMeta,
  type StateCommands,
  type StorageAdapterInfo,
  type StorageCommands,
  type ViewerToServer,
} from '@capybara-devtools/protocol';
import { WebSocket } from 'ws';
import { fetchView } from './recording-view.js';

const TIMEOUT_MS = 10_000;
/** Longer than the server waits for the app, so its "The app did not answer" comes first, as in the UI. */
const COMMAND_WAIT_MS = COMMAND_TIMEOUT_MS + 5_000;
/** The server may wait 8 s for each request a diagnosis sends again. */
const DIAGNOSE_TIMEOUT_MS = 60_000;
/** A snapshot is read for as long as its size takes. */
const HEAP_TIMEOUT_MS = 120_000;

/**
 * Reads a running Capybara server the way its UI does, through the viewer socket. It connects on
 * first use and again after the server restarts, so the MCP server can start before Capybara does.
 */
export class ViewerConnection {
  private socket: WebSocket | null = null;
  private opening: Promise<void> | null = null;
  private server: ServerInfo | undefined;
  private readonly sessions = new Map<string, SessionMeta>();
  /** The performance baseline of each app that has one, by `perfAppKey`. */
  private readonly baselines = new Map<string, PerfBaseline>();
  /** The mock rules of each app that has some, by `perfAppKey`. */
  private mocks: Record<string, MockBook> = {};
  private readonly results = new Map<string, (result: CommandResult) => void>();
  private readonly histories = new Map<string, Array<{ resolve: (events: CapybaraEvent[]) => void; reject: (error: Error) => void }>>();
  /** Parts of histories that have more to come. */
  private readonly parts = new Map<string, CapybaraEvent[]>();
  /** Told when the server reports a session cleared or removed, keyed by the message and session. */
  private readonly done = new Map<string, Array<{ resolve: () => void; reject: (error: Error) => void }>>();
  /** Told of every session the server reports, new or changed. */
  private readonly sessionWatchers = new Set<(session: SessionMeta) => void>();
  private readonly recordingWatchers = new Set<(recording: PerfRecordingPayload, sessionId: string) => void>();
  private counter = 0;

  constructor(
    readonly port: number,
    readonly host = '127.0.0.1',
  ) {}

  async listSessions(): Promise<{ server: ServerInfo; sessions: SessionMeta[] }> {
    await this.open();
    return { server: this.server!, sessions: [...this.sessions.values()] };
  }

  async history(sessionId: string): Promise<CapybaraEvent[]> {
    await this.open();
    return new Promise((resolve, reject) => {
      const waiting = this.histories.get(sessionId) ?? [];
      const timer = setTimeout(() => reject(new Error('Capybara did not send the session history in time')), TIMEOUT_MS);
      waiting.push({
        resolve: (events) => {
          clearTimeout(timer);
          resolve(events);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.histories.set(sessionId, waiting);
      // In one message, a busy session's history can pass the 100 MiB a ws client takes.
      if (waiting.length === 1) this.send({ t: 'history', sessionId, parts: true });
    });
  }

  storage<M extends keyof StorageCommands>(sessionId: string, method: M, params: StorageCommands[M]['params']): Promise<StorageCommands[M]['result']> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: 'storage', method, params }), COMMAND_WAIT_MS);
  }

  /** The stores of a session: its app's, and those Capybara's Chrome reads beside its SDK, as cookies HttpOnly ones included. */
  async stores(meta: SessionMeta): Promise<StorageAdapterInfo[]> {
    const app = await this.storage(meta.info.id, 'list', undefined);
    if (!meta.info.plugins?.includes('browser')) return app;
    const chrome = await this.store(meta.info.id, { plugin: 'browser' }, 'list', undefined).catch(() => []);
    return mergeAdapters(app, chrome);
  }

  /** A command for one store, to the plugin that answers it (`StorageAdapterInfo.plugin`). */
  store<M extends keyof StorageCommands>(
    sessionId: string,
    store: Pick<StorageAdapterInfo, 'plugin'> | undefined,
    method: M,
    params: StorageCommands[M]['params'],
  ): Promise<StorageCommands[M]['result']> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: store?.plugin ?? 'storage', method, params }), COMMAND_WAIT_MS);
  }

  state<M extends keyof StateCommands>(sessionId: string, method: M, params: StateCommands[M]['params']): Promise<StateCommands[M]['result']> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: 'state', method, params }), COMMAND_WAIT_MS);
  }

  app<M extends keyof AppCommands>(sessionId: string, method: M, params: AppCommands[M]['params']): Promise<AppCommands[M]['result']> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: 'app', method, params }), COMMAND_WAIT_MS);
  }

  network<M extends keyof NetworkCommands>(sessionId: string, method: M, params: NetworkCommands[M]['params']): Promise<NetworkCommands[M]['result']> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: 'network', method, params }), COMMAND_WAIT_MS);
  }

  /** Has the app send a request. */
  resend(sessionId: string, params: SendRequest): Promise<SendResult> {
    return this.request((id) => ({ t: 'command', id, sessionId, plugin: 'resend', method: 'send', params }), COMMAND_WAIT_MS);
  }

  /**
   * The first session the server reports from now on that `match` takes, or undefined after `timeout` ms. Waiting
   * starts at once, so a session that connects while the caller does something else is not missed.
   */
  async nextSession(match: (session: SessionMeta) => boolean, timeout: number, signal?: AbortSignal): Promise<SessionMeta | undefined> {
    await this.open();
    return new Promise((resolve) => {
      const done = (session?: SessionMeta) => {
        clearTimeout(timer);
        this.sessionWatchers.delete(watcher);
        signal?.removeEventListener('abort', stop);
        resolve(session);
      };
      const watcher = (session: SessionMeta) => {
        if (match(session)) done(session);
      };
      const stop = () => done();
      const timer = setTimeout(stop, timeout);
      this.sessionWatchers.add(watcher);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  diagnose(sessionId: string, requestId: string): Promise<NetworkDiagnosis> {
    return this.request((id) => ({ t: 'diagnose', id, sessionId, requestId }), DIAGNOSE_TIMEOUT_MS);
  }

  /** A URL asked for from the server's computer, without anything of the app's. */
  checkUrl(sessionId: string, url: string, method: 'GET' | 'HEAD' = 'GET'): Promise<NetworkDiagnosis> {
    return this.request((id) => ({ t: 'diagnose', id, sessionId, url, method }), DIAGNOSE_TIMEOUT_MS);
  }

  /** Script positions of a web page mapped to its source files by the server, null where nothing maps. */
  locate(sessionId: string, positions: ScriptPosition[]): Promise<Array<SourcePosition | null>> {
    return this.request((id) => ({ t: 'locate', id, sessionId, positions }), TIMEOUT_MS);
  }

  /** Slows a page read through Chrome down, or lets it run at full speed, as the UI's controls do. */
  perf<T>(sessionId: string, action: PerfAction): Promise<T> {
    return this.request((id) => ({ t: 'perf', id, sessionId, action }), TIMEOUT_MS);
  }

  /** Records a page, and resolves once that is over; or to the size of a heap too large to be written unasked. */
  /** `Asks` is what it is answered with in place of a recording, when something has to be agreed to first. */
  async record<Asks extends object = { heap: number }>(sessionId: string, action: Extract<PerfAction, { kind: 'record' | 'lighthouse' }>, timeout: number): Promise<{ recording: PerfRecordingPayload; sessionId: string } | Asks> {
    // A reload moves it to another session, so what is told of it is heard whoever it is of.
    const answer = await this.perf<{ id: string } | Asks>(sessionId, action);
    if (!('id' in answer)) return answer;
    const { id } = answer as { id: string };
    return new Promise((resolve, reject) => {
      const done = (settle: () => void) => {
        clearTimeout(timer);
        this.recordingWatchers.delete(watcher);
        settle();
      };
      const watcher = (recording: PerfRecordingPayload, of: string) => {
        if (recording.id !== id) return;
        if (recording.state === 'done') done(() => resolve({ recording, sessionId: of }));
        else if (recording.state === 'failed') done(() => reject(new Error(`The recording failed: ${recording.error ?? 'no reason given'}`)));
      };
      const timer = setTimeout(() => done(() => reject(new Error('The recording did not end in time. get_performance with section recordings says what became of it.'))), timeout);
      this.recordingWatchers.add(watcher);
    });
  }

  readHeap(sessionId: string, action: Omit<Extract<PerfAction, { kind: 'heap' }>, 'kind'>): Promise<HeapAnswer> {
    return this.request((id) => ({ t: 'perf', id, sessionId, action: { kind: 'heap', ...action } }), HEAP_TIMEOUT_MS);
  }

  /** Where a recording's file is, for whoever is on Capybara's computer. */
  recordingUrl(id: string): string {
    return `http://${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}${RECORDINGS_PATH}${id}`;
  }

  recordingView(id: string): Promise<RecordingView> {
    return fetchView(`${this.recordingUrl(id)}/view`);
  }

  /** What the app measured when its baseline was taken, if one was. */
  async baselineOf(info: SessionInfo): Promise<PerfBaseline | undefined> {
    await this.open();
    return this.baselines.get(perfAppKey(info));
  }

  async mocksOf(info: SessionInfo): Promise<MockBook> {
    await this.open();
    return this.mocks[perfAppKey(info)] ?? { rules: [] };
  }

  /** Changes the mock rules of the session's app, and returns the rule `set` kept. */
  mock(sessionId: string, op: MockOp): Promise<MockRule | undefined> {
    return this.request((id) => ({ t: 'mock', id, sessionId, ...op }), TIMEOUT_MS);
  }

  /** Keeps what the session measures now as its app's baseline and returns it, or forgets the one kept. */
  takeBaseline(sessionId: string, clear = false): Promise<PerfBaseline | undefined> {
    return this.request((id) => ({ t: 'baseline', id, sessionId, ...(clear && { clear: true as const }) }), TIMEOUT_MS);
  }

  /** Clears what the server recorded of the session, or one tab's part of it, as the UI's Clear buttons do. */
  clear(sessionId: string, scope?: ClearScope): Promise<void> {
    return this.confirmed(`cleared ${sessionId}`, scope ? { t: 'clear', sessionId, scope } : { t: 'clear', sessionId });
  }

  /** The server removes only disconnected sessions and says nothing otherwise, so this then times out. */
  remove(sessionId: string): Promise<void> {
    return this.confirmed(`session.removed ${sessionId}`, { t: 'remove', sessionId });
  }

  /** Sends a message the server answers by broadcasting what changed, and waits for that broadcast. */
  private async confirmed(key: string, message: ViewerToServer): Promise<void> {
    await this.open();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const left = (this.done.get(key) ?? []).filter((other) => other !== waiter);
        if (left.length > 0) this.done.set(key, left);
        else this.done.delete(key);
        reject(new Error('Capybara did not answer in time'));
      }, TIMEOUT_MS);
      this.done.set(key, [...(this.done.get(key) ?? []), waiter]);
      this.send(message);
    });
  }

  close(): void {
    this.socket?.close();
  }

  private async request<T>(message: (id: string) => ViewerToServer, timeout: number): Promise<T> {
    await this.open();
    const id = `mcp${++this.counter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.results.delete(id);
        reject(new Error('Capybara did not answer in time'));
      }, timeout);
      this.results.set(id, (result) => {
        clearTimeout(timer);
        if (result.ok) resolve(result.result as T);
        else reject(new Error(result.error));
      });
      this.send(message(id));
    });
  }

  private open(): Promise<void> {
    if (this.opening) return this.opening;
    const address = `${this.host}:${this.port}`;
    // The server only lets its own origin read data, the way a browser tab on it would.
    const socket = new WebSocket(`ws://${address}${VIEWER_PATH}`, { origin: `http://${address}` });
    this.socket = socket;
    const opening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(notRunning(address));
      }, TIMEOUT_MS);
      socket.on('message', (data) => {
        let message: ServerToViewer;
        try {
          message = JSON.parse(String(data)) as ServerToViewer;
        } catch {
          return;
        }
        if (message.t === 'init') {
          clearTimeout(timer);
          this.server = message.server;
          this.sessions.clear();
          for (const session of message.sessions) this.sessions.set(session.info.id, session);
          this.baselines.clear();
          for (const [app, baseline] of Object.entries(message.baselines ?? {})) this.baselines.set(app, baseline);
          this.mocks = { ...message.mocks };
          resolve();
        } else {
          this.receive(message);
        }
      });
      socket.on('unexpected-response', (request, response) => {
        clearTimeout(timer);
        request.destroy();
        reject(response.statusCode === 403 ? refused(address) : notRunning(address));
      });
      socket.on('error', () => {
        clearTimeout(timer);
        reject(notRunning(address));
      });
      socket.on('close', () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.opening = null;
        const error = 'The connection to Capybara closed';
        for (const [id, settle] of this.results) settle({ t: 'result', id, ok: false, error });
        this.results.clear();
        for (const waiting of [...this.histories.values(), ...this.done.values()]) for (const { reject } of waiting) reject(new Error(error));
        this.histories.clear();
        this.done.clear();
        this.parts.clear();
      });
    });
    this.opening = opening;
    opening.catch(() => {
      if (this.socket === socket) {
        this.socket = null;
        this.opening = null;
      }
    });
    return opening;
  }

  private receive(message: ServerToViewer): void {
    switch (message.t) {
      case 'server':
        this.server = message.server;
        break;
      case 'baseline':
        if (message.baseline) this.baselines.set(message.app, message.baseline);
        else this.baselines.delete(message.app);
        break;
      case 'mocks': {
        const { t: _, app, ...book } = message;
        this.mocks[app] = book;
        break;
      }
      case 'session':
        this.sessions.set(message.session.info.id, message.session);
        for (const watcher of [...this.sessionWatchers]) watcher(message.session);
        break;
      case 'session.removed':
        this.sessions.delete(message.sessionId);
        this.notify(`session.removed ${message.sessionId}`);
        break;
      case 'cleared':
        this.notify(`cleared ${message.sessionId}`);
        break;
      case 'events':
        for (const event of message.events) {
          if (event.kind === 'perf.recording') for (const watcher of [...this.recordingWatchers]) watcher(event.payload, message.sessionId);
        }
        break;
      case 'history': {
        const events = this.parts.get(message.sessionId) ?? [];
        for (const event of message.events) events.push(event);
        if (message.more) {
          this.parts.set(message.sessionId, events);
          break;
        }
        this.parts.delete(message.sessionId);
        const waiting = this.histories.get(message.sessionId) ?? [];
        this.histories.delete(message.sessionId);
        for (const { resolve } of waiting) resolve(events);
        break;
      }
      case 'result': {
        const settle = this.results.get(message.id);
        this.results.delete(message.id);
        settle?.(message);
        break;
      }
    }
  }

  private notify(key: string): void {
    const waiting = this.done.get(key);
    this.done.delete(key);
    for (const { resolve } of waiting ?? []) resolve();
  }

  private send(message: ViewerToServer): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

function refused(address: string): Error {
  return new Error(
    `Capybara on ${address} refused the connection: only the computer it runs on can read it. ` +
      'On that computer, start it with --remote-ui (in the desktop app, turn on Settings › Let Other Devices Open the UI), and pass its IP address as --host.',
  );
}

function notRunning(address: string): Error {
  return new Error(
    `Capybara is not running on ${address}. Open the Capybara app or run \`npx capybara-devtools --background\`, then try again. ` +
      'If it uses another port, start the MCP server with --port.',
  );
}
