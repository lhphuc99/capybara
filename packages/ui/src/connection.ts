import {
  COMMAND_TIMEOUT_MS,
  DEFAULT_PORT,
  RECORDINGS_PATH,
  VIEWER_PATH,
  type AppCommands,
  type NetworkCommands,
  type StorageAdapterInfo,
  type ChromeAction,
  type CommandResult,
  type MockOp,
  type MockRule,
  type NetworkDiagnosis,
  type PerfAction,
  type PerformanceCommands,
  type ScriptPosition,
  type ServerToViewer,
  type SourcePosition,
  type StateCommands,
  type StorageCommands,
  type ViewerToServer,
} from '@capybara-devtools/protocol';

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

interface Handlers {
  onMessage(message: Exclude<ServerToViewer, CommandResult>): void;
  onStatus(status: ConnectionStatus): void;
}

interface PendingCommand {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: number;
}

let socket: WebSocket | null = null;
let commandCounter = 0;
const pending = new Map<string, PendingCommand>();

function viewerUrl(): string {
  const configured = import.meta.env.VITE_CAPYBARA_SERVER;
  if (configured) return `${configured}${VIEWER_PATH}`;
  // Under `vite dev` the page comes from Vite, not from the Capybara server.
  if (import.meta.env.DEV) return `ws://${location.hostname}:${DEFAULT_PORT}${VIEWER_PATH}`;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${VIEWER_PATH}`;
}

export function connect(handlers: Handlers): void {
  let attempts = 0;
  const open = () => {
    handlers.onStatus('connecting');
    const ws = new WebSocket(viewerUrl());
    socket = ws;
    ws.onopen = () => {
      attempts = 0;
      handlers.onStatus('open');
    };
    ws.onmessage = (event) => {
      let message: ServerToViewer;
      try {
        message = JSON.parse(String(event.data)) as ServerToViewer;
      } catch {
        return;
      }
      if (message.t === 'result') settle(message);
      else handlers.onMessage(message);
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      for (const [id, command] of pending) {
        clearTimeout(command.timer);
        command.reject(new Error('Lost the connection to the Capybara server'));
        pending.delete(id);
      }
      handlers.onStatus('closed');
      setTimeout(open, Math.min(5_000, 500 * 2 ** attempts++));
    };
  };
  open();
}

/** False when the server is unreachable, and the message was dropped. */
export function send(message: ViewerToServer): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

// Longer than the server waits for the app, so its "The app did not answer" comes first.
function request<T>(message: (id: string) => ViewerToServer, timeout = COMMAND_TIMEOUT_MS + 5_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (socket?.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to the Capybara server'));
      return;
    }
    const id = `v${++commandCounter}`;
    const timer = window.setTimeout(() => {
      pending.delete(id);
      reject(new Error('The server did not answer in time'));
    }, timeout);
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    send(message(id));
  });
}

export function command<T>(sessionId: string, plugin: string, method: string, params?: unknown): Promise<T> {
  return request((id) => ({ t: 'command', id, sessionId, plugin, method, params }));
}

/** The server may wait 8 s for each request it repeats, and follows redirects. */
export function diagnose(sessionId: string, requestId: string): Promise<NetworkDiagnosis> {
  return request((id) => ({ t: 'diagnose', id, sessionId, requestId }), 60_000);
}

/** Asks the server for a URL from its computer, with nothing of the app's: for what no inspector records. */
export function checkUrl(sessionId: string, url: string): Promise<NetworkDiagnosis> {
  return request((id) => ({ t: 'diagnose', id, sessionId, url, method: 'GET' }), 60_000);
}

/** What to do with the Chrome the server reads pages through; only viewers on its computer may. */
export function chromeAction<T = unknown>(action: ChromeAction): Promise<T> {
  // Opening a page starts Chrome first, which takes a few seconds the first time.
  return request((id) => ({ t: 'chrome', id, action }), 30_000);
}

/** Asks the server to read the Flutter app at this Dart VM service address; resolves to the app's name. */
export function attachFlutter(uri: string): Promise<{ appName: string }> {
  return request((id) => ({ t: 'attach', id, uri }), 20_000);
}

export function storageCommand<M extends keyof StorageCommands>(
  sessionId: string,
  method: M,
  params: StorageCommands[M]['params'],
): Promise<StorageCommands[M]['result']> {
  return command(sessionId, 'storage', method, params);
}

/** A command for one store, to the plugin that answers it: `storage`, or `browser` for what Capybara's Chrome reads beside the SDK. */
export function adapterCommand<M extends keyof StorageCommands>(
  sessionId: string,
  adapter: Pick<StorageAdapterInfo, 'plugin'> | undefined,
  method: M,
  params: StorageCommands[M]['params'],
): Promise<StorageCommands[M]['result']> {
  return command(sessionId, adapter?.plugin ?? 'storage', method, params);
}

export function stateCommand<M extends keyof StateCommands>(
  sessionId: string,
  method: M,
  params: StateCommands[M]['params'],
): Promise<StateCommands[M]['result']> {
  return command(sessionId, 'state', method, params);
}

export function perfCommand<M extends keyof PerformanceCommands>(
  sessionId: string,
  method: M,
  params: PerformanceCommands[M]['params'],
): Promise<PerformanceCommands[M]['result']> {
  return command(sessionId, 'performance', method, params);
}

export function appCommand<M extends keyof AppCommands>(
  sessionId: string,
  method: M,
  params: AppCommands[M]['params'],
): Promise<AppCommands[M]['result']> {
  return command(sessionId, 'app', method, params);
}

export function networkCommand<M extends keyof NetworkCommands>(
  sessionId: string,
  method: M,
  params: NetworkCommands[M]['params'],
): Promise<NetworkCommands[M]['result']> {
  return command(sessionId, 'network', method, params);
}

/** Maps places in scripts the page loaded to source files, through the dev server's source maps; null where it can't. */
export function locate(sessionId: string, positions: ScriptPosition[]): Promise<Array<SourcePosition | null>> {
  return request((id) => ({ t: 'locate', id, sessionId, positions }), 10_000);
}

/** Has the page's dev server open a source file in the editor; rejects with why it could not. */
export function editSource(sessionId: string, position: SourcePosition): Promise<void> {
  return request((id) => ({ t: 'edit', id, sessionId, file: position.file, line: position.line, column: position.column }), 8_000);
}

/** Slows the session's page down, or watches it, through Capybara's DevTools connection to it; rejects with why it could not. */
export function perfAction<T = unknown>(sessionId: string, action: PerfAction): Promise<T> {
  return request((id) => ({ t: 'perf', id, sessionId, action }), 10_000);
}

/** Where the server gives a recording: its file, or a part of it, as `/view`. */
export function recordingUrl(id: string, part = ''): string {
  return `${viewerUrl().replace(/^ws/, 'http').slice(0, -VIEWER_PATH.length)}${RECORDINGS_PATH}${id}${part}`;
}

/** A heap snapshot is read for as long as its size takes. */
export function readHeap<T>(sessionId: string, action: Omit<Extract<PerfAction, { kind: 'heap' }>, 'kind'>): Promise<T> {
  return request((id) => ({ t: 'perf', id, sessionId, action: { kind: 'heap', ...action } }), 120_000);
}

/** Changes the mock rules of the session's app; rejects with why it could not. `set` answers with the rule as it was kept. */
export function mockCommand(sessionId: string, op: MockOp): Promise<MockRule | undefined> {
  return request((id) => ({ t: 'mock', id, sessionId, ...op }), 5_000);
}

/** Keeps what the session measures now as its app's baseline, or forgets the one kept; rejects with why it could not. */
export function takeBaseline(sessionId: string, clear = false): Promise<void> {
  return request((id) => ({ t: 'baseline', id, sessionId, ...(clear && { clear: true as const }) }), 5_000);
}

function settle(result: CommandResult): void {
  const entry = pending.get(result.id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(result.id);
  if (result.ok) entry.resolve(result.result);
  else entry.reject(new Error(result.error));
}
