import http from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_PATH,
  COMMAND_TIMEOUT_MS,
  MAX_CALL_SITES,
  PERF_MAX_LOCATE,
  PERF_MAX_PROFILE_BYTES,
  PROTOCOL_VERSION,
  RECORDINGS_PATH,
  VIEWER_PATH,
  applySessionEvents,
  baselineOf,
  emptySessionModel,
  perfAppKey,
  isFlutterSession,
  nativeApp,
  perfEnv,
  perfInsights,
  wholePage,
  type ChromeAction,
  type ChromeStatus,
  type ClientToServer,
  type ClearScope,
  type CodeSitePayload,
  type CommandResult,
  type CapybaraEvent,
  type EventKind,
  type EventOf,
  type EventPayloads,
  type LatestVersions,
  type MockBook,
  type PerfAction,
  type PerfBaseline,
  type PerfRecordingPayload,
  type ScriptPosition,
  type ServerInfo,
  type ServerToClient,
  type ServerToViewer,
  type SessionInfo,
  type SessionMeta,
  type ViewerToServer,
} from '@capybara-devtools/protocol';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { RecordingHost } from './recorder.js';
import { capybaraDataDir } from './data-dir.js';
import { createHeapAnalyzer } from './heap-analysis.js';
import { checkUrl, diagnoseRequest, urlFromHere } from './diagnose.js';
import { openInEditor } from './editor.js';
import { LighthouseRunner, type LighthouseHost, type PageSeed } from './lighthouse.js';
import { createMocks, type MockSeed } from './mocks.js';
import { createRecordingStore, type StoredRecording } from './recordings.js';
import { isAllowedHost, isAllowedViewerOrigin, isLocalConnection, isLoopbackAddress, unmapped } from './security.js';
import { refuseHost, refuseRemote, serveStatic } from './static.js';
import { createSiteMapper, dartPlace, locateInBundle, siteIgnorePatterns, type SiteContext } from './sites.js';
import { mapScriptPositions } from './source-maps.js';
import { isBundleUrl, localServer, localWebOrigin, needsSymbolication, symbolicateEvents } from './symbolicate.js';

export { reverseAndroidPorts } from './adb.js';
export { DEFAULT_METRO_PORTS, startMetroBridge, type MetroBridge, type MetroBridgeOptions } from './metro.js';
export { startFlutterBridge, type FlutterBridge, type FlutterBridgeOptions } from './flutter.js';
export { startChromeBridge, type ChromeBridge, type ChromeBridgeOptions } from './chrome.js';
export { capybaraDataDir } from './data-dir.js';
export { fetchLatestVersions } from './updates.js';

export interface ServerOptions {
  /** 0 picks a free port. */
  port: number;
  /** Address to bind. Default: all interfaces, so phones on the same network can connect. */
  host?: string;
  /** Directory with the built UI. Without one a placeholder page is served. */
  uiDir?: string;
  /** Extra origins allowed to open the viewer socket, e.g. the Vite dev server for the UI. */
  allowedOrigins?: string[];
  /**
   * Let other devices open the UI and the viewer socket (`capybara mcp --host`), which show everything
   * apps send, tokens included. Default false: only this machine; apps connect from anywhere either way.
   */
  remoteUi?: boolean;
  /** Told once per device that was refused the UI, with how to let it in, and of each `hint()`. */
  onHint?: (message: string) => void;
  /** Told when the first mock rule of an app is on and when the last is off, for the terminal: an app that is mocked can look broken. */
  onMocks?: (message: string) => void;
  /** Disconnected sessions beyond this are dropped, oldest first. Default 20. */
  maxSessions?: number;
  /** Default 5000. `state.*` events are kept apart; see `maxStateEvents`. */
  maxEventsPerSession?: number;
  /**
   * `state.change` and `state.entries` events kept per session, apart from the others so busy stores cannot
   * push logs and requests out. The latest `state.store` of each store is kept regardless. Default 2000.
   */
  maxStateEvents?: number;
  /**
   * `perf.*` events kept per session, apart from the others for the same reason as state. What each source can
   * measure, each navigation and its latest Web Vitals are kept regardless. Default 3000.
   */
  maxPerfEvents?: number;
  /** `perf.samples` kept per session, apart again: one comes each second while someone watches. Default 600. */
  maxPerfSamples?: number;
  /**
   * WebSocket messages, parts of streamed bodies and EventSource events kept per session, apart from the others so a
   * busy stream cannot push logs and requests out; by count and by their size as JSON. Default 3000 and 4 MiB.
   */
  maxMessageEvents?: number;
  maxMessageBytes?: number;
  /** `perf.profile` kept per session, by count and by their size as JSON. Default 200 and 6 MiB. */
  maxPerfProfiles?: number;
  /** Where recordings are kept while Capybara runs. Default: a folder of Capybara's data. */
  recordingsDir?: string;
  maxPerfProfileBytes?: number;
  /** Milliseconds to wait for an app to answer a command. Default 10s. */
  commandTimeout?: number;
  version?: string;
  /**
   * Looks up the newest CLI and SDK versions (e.g. `fetchLatestVersions`), so the UI can say what is
   * out of date. Called once the server is listening, then twice a day. Without it nothing is looked up.
   */
  latestVersions?: () => Promise<LatestVersions | undefined>;
  /**
   * Ends the program the server runs in when a viewer on this computer asks (`capybara stop`), once it is answered.
   * Without it such viewers are told to quit the desktop app instead.
   */
  onStop?: () => void;
  /** Where the server's output goes when it runs in the background, for viewers on this computer (`ServerInfo.log`). */
  log?: string;
  /**
   * What the server this one takes over from recorded (`recorded()`), as when the CLI moves to the background. The
   * sessions start out disconnected; an app that reconnects carries on in its own, sending only what it is missing.
   */
  sessions?: RecordedSession[];
  /** What that server kept of apps (`kept()`). */
  kept?: KeptOfApps;
  /** How Lighthouse runs, for a test that must not. */
  lighthouse?: Partial<LighthouseHost>;
  /** Mock rules an app starts with when it first connects, from files. */
  mockSeeds?: readonly MockSeed[];
}

/** What a server keeps of an app through its sessions, by `perfAppKey`. */
export interface KeptOfApps {
  baselines: Record<string, PerfBaseline>;
  mocks: Record<string, MockBook>;
  /** Apps given the rules of `mockSeeds` already; missing from older servers. */
  seeded?: string[];
}

/** A session as a server recorded it, for another server to take over. */
export interface RecordedSession {
  info: SessionInfo;
  /** In seq order, state included. */
  events: CapybaraEvent[];
  lastSeq: number;
  /** The seq of the newest stored event; missing from servers that kept the app's own seq. */
  seq?: number;
  lastSeen: number;
  address?: string;
  /** The files of its recordings, which the next server then has. */
  recordings?: StoredRecording[];
  /** The page's workers, so that one that reconnects sends only what is missing. */
  threads?: Array<{ id: string; sitesFrom: number; shift: number; lastSeq: number }>;
}

/** What a source that joins a session answers itself: commands of these plugins go to it instead of the app. */
export interface JoinOptions {
  plugins?: string[];
  /** `from.local`: the viewer that asked runs on this computer. */
  onCommand?(plugin: string, method: string, params: unknown, from: { local: boolean }): Promise<unknown>;
  /** What viewers should know of what the source records, shown with the session (`SessionMeta.notes`). */
  note?: string;
}

/** What reads pages through Chrome, as the server lets viewers on this computer use it (`ServerInfo.chrome`). */
export interface ChromeControl {
  status(): ChromeStatus;
  act(action: ChromeAction): Promise<unknown>;
  /** Calls `listener` whenever `status()` changes; returns how to stop. */
  subscribe(listener: () => void): () => void;
}

/** What changes how a session's page runs, through Capybara's DevTools connection to it (`t: 'perf'`). */
export interface PerfControl {
  /** Asked by any viewer for `monitor`; by one on this computer for the rest. */
  act(action: PerfAction): Promise<unknown>;
  /** What signs the page's user in, to measure it in another browser. */
  seed?(): Promise<PageSeed>;
}

/** Adds events to a session from inside this process, e.g. what a bridge measures on a page that runs the SDK. */
export interface SessionSink {
  emit<K extends EventKind>(kind: K, payload: EventPayloads[K], ts?: number): void;
  close(): void;
}

export interface CapybaraServer {
  /** `address` is the one the server listens on, `::` or `0.0.0.0` for all interfaces. */
  start(): Promise<{ port: number; address: string }>;
  close(): Promise<void>;
  /** Shows a hint in the UI and passes it to `onHint`, e.g. one from the Metro bridge. */
  hint(message: string): void;
  /** Turns `remoteUi` on or off while running; other devices with the UI open are let go when it goes off. */
  setRemoteUi(enabled: boolean): void;
  /**
   * What reads Flutter apps through the Dart VM service, so viewers on this computer can hand it the address of
   * an app it did not find itself. Undefined when it is off.
   */
  setFlutterAttach(attach: ((uri: string) => Promise<{ appName: string }>) | undefined): void;
  /** The sessions it keeps, oldest first, for a server that takes over from it (`ServerOptions.sessions`). */
  recorded(): RecordedSession[];
  /** What it keeps of apps, for the same server (`ServerOptions.kept`). */
  kept(): KeptOfApps;
  /**
   * A second source for a session an app opened, numbered after the app's events; undefined when there is no such
   * session. Only code in this process can join: apps on the network reach `/client`, where one socket owns a session.
   * A source that answers commands names their plugins in `options`; viewers then see the session with them.
   */
  join(sessionId: string, options?: JoinOptions): SessionSink | undefined;
  /** What reads pages through Chrome, so viewers on this computer can open pages and choose tabs. Undefined when it is off. */
  setChrome(control: ChromeControl | undefined): void;
  /** Where recordings are kept, and how a session is told of its own. */
  readonly recordings: RecordingHost;
  /** Ends a run of Lighthouse, its browser with it; `close` does too. */
  endLighthouse(): Promise<void>;
  /** What slows a session's page down and watches it; undefined once it no longer can, as when the page went. */
  setPerfControl(sessionId: string, control: PerfControl | undefined): void;
  /** What applies an app's mock rules to a session from outside its page: called now and whenever they change, until it is undefined. */
  setMockControl(sessionId: string, apply: ((book: MockBook) => void) | undefined): void;
}

/** A source that joined a session, answering the commands of its plugins. */
interface Joined {
  plugins: string[];
  onCommand?(plugin: string, method: string, params: unknown, from: { local: boolean }): Promise<unknown>;
  note?: string;
}

interface Session {
  info: SessionInfo;
  events: CapybaraEvent[];
  /** Kept apart from `events`, where busy stores would push out the logs and requests `diagnose` looks up. */
  state: {
    /** `state.change` and `state.entries`. */
    events: CapybaraEvent[];
    /** The latest `state.store` of each store, by store id, oldest first. */
    stores: Map<string, EventOf<'state.store'>>;
  };
  perf: {
    /** All `perf.*` but samples, profiles and what is pinned. */
    events: CapybaraEvent[];
    samples: CapybaraEvent[];
    /** `perf.profile`, kept by their size: each is tens of KB where other events are a few hundred bytes. */
    profiles: CapybaraEvent[];
    profileBytes: number;
    /** What stays through a clear, by `pinKey`, oldest first. */
    pins: Map<string, CapybaraEvent>;
    /** The latest `perf.recording` of each recording, by its id. */
    recordings: Map<string, EventOf<'perf.recording'>>;
  };
  /** `ws.message`, `network.chunk` and `sse.events`, with their size as JSON. */
  messages: { events: CapybaraEvent[]; bytes: number };
  /** The app's own seq of the newest event it sent, so what it replays after a reconnect is recognised. */
  lastSeq: number;
  /**
   * Stored events are numbered by the server, since a bridge can add events between the app's: viewers merge and page
   * by these.
   */
  seq: number;
  socket: WebSocket | null;
  lastSeen: number;
  /** The device's address, when the app connects from another one. */
  address?: string;
  /** It connected from a web page, as the browser said. */
  page?: boolean;
  /** Set while a batch waits for Metro to map its stacks; later batches and clears wait behind it. */
  queue?: Promise<void>;
  /**
   * Call sites by id, with what the server mapped them to, the one used longest ago first. Kept apart from the
   * rings and through clears: logs and requests name them, the oldest included.
   */
  sites: Map<number, SiteEvents>;
  /** What the session's sites are mapped with, made when its first site comes. */
  siteContext?: SiteContext;
  /** Sources that joined it and answer commands themselves. */
  joined?: Joined[];
  /** The page's workers by id, oldest first, which connect on their own and add to its session. */
  threads: Map<string, Thread>;
}

/** A worker of a page. */
interface Thread {
  /** What its call sites' ids begin at here: each thread of a page counts its own from 1. */
  sitesFrom: number;
  /** Its clock began this many ms after the page's. */
  shift: number;
  lastSeq: number;
  socket: WebSocket | null;
  started: EventOf<'thread.start'>;
  ended?: EventOf<'thread.end'>;
}

/** Workers of one page read at a time, and remembered. */
const MAX_LIVE_THREADS = 16;
const MAX_THREADS = 100;
const SITES_PER_THREAD = 1_000_000;
/** A worker can be up before its page's SDK has connected. */
const JOIN_WAIT_MS = 3_000;

interface SiteEvents {
  defined?: EventOf<'code.site'>;
  mapped?: EventOf<'code.site.mapped'>;
}

interface PendingCommand {
  viewer: WebSocket;
  viewerId: string;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

/** Apps killed without a close frame (force-quit, lost Wi-Fi) are only noticed by missing pongs. */
const HEARTBEAT_MS = 15_000;
const LATEST_REFRESH_MS = 12 * 60 * 60 * 1_000;
const MAX_PINNED_STORES = 200;
/** Up to 4 sources, and 50 navigations with 5 metrics each. */
const MAX_PERF_PINS = 300;
/** A bridge's events reach viewers together, as an app's arrive in batches. */
const SINK_BATCH_MS = 20;
/** Fetching scripts and their maps from the dev server; what is not in by then stays unmapped. */
const LOCATE_TIMEOUT_MS = 5_000;
/** For the dev server to answer a request to open a file. */
const EDIT_TIMEOUT_MS = 5_000;
/** Apps whose performance baseline is kept, the oldest forgotten first. */
const MAX_BASELINES = 50;
const MAX_HINTS = 10;
/** Characters of events per part of a history sent in parts. */
const HISTORY_PART_CHARS = 4 * 1024 * 1024;
/** A call site's stack past this many characters is cut: an SDK sends a few dozen frames. */
const MAX_SITE_STACK = 64 * 1024;

export function createServer(options: ServerOptions): CapybaraServer {
  const maxSessions = options.maxSessions ?? 20;
  const maxEvents = options.maxEventsPerSession ?? 5_000;
  const maxStateEvents = options.maxStateEvents ?? 2_000;
  const maxPerfEvents = options.maxPerfEvents ?? 3_000;
  const maxPerfSamples = options.maxPerfSamples ?? 600;
  const maxMessageEvents = options.maxMessageEvents ?? 3_000;
  const maxMessageBytes = options.maxMessageBytes ?? 4 * 1024 * 1024;
  // At most 30 a minute come, so this is many minutes of them.
  const maxProfiles = options.maxPerfProfiles ?? 200;
  const maxProfileBytes = options.maxPerfProfileBytes ?? 6 * 1024 * 1024;
  const commandTimeout = options.commandTimeout ?? COMMAND_TIMEOUT_MS;
  const allowedOrigins = options.allowedOrigins ?? [];
  const sessions = new Map<string, Session>();
  const viewers = new Set<WebSocket>();
  const pending = new Map<string, PendingCommand>();
  const alive = new WeakMap<WebSocket, boolean>();
  let commandCounter = 0;
  let port = options.port;
  let bound = '';
  let latest: LatestVersions | undefined;
  let latestTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const closing = new AbortController();
  const siteMapper = createSiteMapper({ signal: closing.signal });

  const hints: string[] = [];
  const hint = (message: string) => {
    if (hints.includes(message)) return;
    options.onHint?.(message);
    hints.push(message);
    if (hints.length > MAX_HINTS) hints.shift();
    broadcastServer();
  };

  let remoteUi = options.remoteUi === true;
  let flutterAttach: ((uri: string) => Promise<{ appName: string }>) | undefined;
  let chrome: { control: ChromeControl; unsubscribe: () => void } | undefined;
  const perfControls = new Map<string, PerfControl>();
  const mayView = (req: http.IncomingMessage) => remoteUi || isLocalConnection(req.socket);
  /** Whether each viewer is on this machine, so others can be let go when remote UI is turned off. */
  const localViewers = new WeakMap<WebSocket, boolean>();
  /** What each app measured when its baseline was taken, by `perfAppKey`; kept while the server runs. */
  const baselines = new Map<string, PerfBaseline>(Object.entries(options.kept?.baselines ?? {}));
  const mockControls = new Map<string, (book: MockBook) => void>();
  /** Apps with a mock rule on. */
  const mocked = new Set(Object.entries(options.kept?.mocks ?? {}).flatMap(([app, book]) => (!book.off && book.rules.some((rule) => rule.enabled) ? [app] : [])));
  const mocks = createMocks((app, book) => {
    broadcast({ t: 'mocks', app, ...book });
    const on = !book.off && book.rules.some((rule) => rule.enabled);
    if (on !== mocked.has(app)) {
      if (on) mocked.add(app);
      else mocked.delete(app);
      options.onMocks?.(on ? `Mocks are on for ${app}: its requests may get made-up answers. The Network tab lists them.` : `Mocks are off for ${app}.`);
    }
    for (const session of sessions.values()) if (perfAppKey(session.info) === app) sendMocks(session);
  }, { initial: options.kept?.mocks, seeded: options.kept?.seeded, seeds: options.mockSeeds });
  const recordings = createRecordingStore({
    dir: options.recordingsDir ?? join(capybaraDataDir(), 'recordings'),
    kept: options.sessions?.flatMap((session) => session.recordings ?? []),
    onEvicted: ({ id, sessionId }) => {
      const known = sessions.get(sessionId)?.perf.recordings.get(id);
      if (known) tellRecording(sessionId, { ...known.payload, gone: true });
    },
  });
  const heaps = createHeapAnalyzer();
  const tellRecording = (sessionId: string, payload: PerfRecordingPayload) => {
    const session = sessions.get(sessionId);
    if (session) add(session, [{ seq: 0, ts: Date.now(), kind: 'perf.recording', payload } as CapybaraEvent]);
  };
  const lighthouse = new LighthouseRunner({ store: recordings, tell: tellRecording, ...options.lighthouse });
  const hinted = new Set<string>();
  // Whoever tried probably sits at this computer too, and may not know about --remote-ui.
  const refused = (req: http.IncomingMessage) => {
    const address = unmapped(req.socket.remoteAddress) ?? 'A device';
    if (hinted.has(address)) return;
    hinted.add(address);
    hint(
      `${address} was turned away: only this computer can open the UI or read it with capybara mcp. ` +
        'Restart with --remote-ui (in the desktop app, turn on Settings › Let Other Devices Open the UI) to let other devices in; ' +
        'they then see everything apps send, tokens included.',
    );
  };

  const httpServer = http.createServer((req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      refuseHost(res, req.socket.localPort);
      return;
    }
    if (!mayView(req)) {
      refused(req);
      refuseRemote(res);
      return;
    }
    if (req.url?.startsWith(RECORDINGS_PATH)) {
      // They hold what the page held, tokens included: with the UI open to other devices too, files stay here.
      if (isLocalConnection(req.socket)) recordings.serve(req, res);
      else res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Recordings open only on the computer Capybara runs on.');
      return;
    }
    serveStatic(req, res, options.uiDir);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === CLIENT_PATH) {
      // Apps connect from anywhere on the LAN; they can only add events, never read them.
      wss.handleUpgrade(req, socket, head, (ws) => acceptClient(ws, req));
    } else if (
      path === VIEWER_PATH &&
      mayView(req) &&
      isAllowedHost(req.headers.host) &&
      isAllowedViewerOrigin(req.headers.origin, req.headers.host, allowedOrigins)
    ) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        localViewers.set(ws, isLocalConnection(req.socket));
        acceptViewer(ws);
      });
    } else {
      if (path === VIEWER_PATH && !mayView(req)) refused(req);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const watch = (ws: WebSocket) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  };

  const send = (ws: WebSocket, message: ServerToClient | ServerToViewer) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  const broadcast = (message: ServerToViewer) => {
    if (viewers.size === 0) return;
    const data = JSON.stringify(message);
    for (const viewer of viewers) if (viewer.readyState === WebSocket.OPEN) viewer.send(data);
  };

  const serverOf = (s: Session) => localServer(s.info, s.address === undefined && s.page === false);
  /** The dev server that opens its files in the editor. */
  const editorOrigin = (s: Session) => localWebOrigin(s.info) ?? (s.info.opensFiles === true ? serverOf(s)?.origin : undefined);

  const meta = (s: Session): SessionMeta => ({
    info: withJoinedPlugins(s),
    editable: editorOrigin(s) !== undefined,
    connected: s.socket !== null,
    lastSeen: s.lastSeen,
    eventCount:
      s.events.length +
      s.messages.events.length +
      s.state.events.length +
      s.state.stores.size +
      s.perf.events.length +
      s.perf.samples.length +
      s.perf.profiles.length +
      s.perf.pins.size +
      s.perf.recordings.size +
      s.sites.size,
    ...(s.address && { address: s.address }),
    ...([...s.threads.values()].some(live) && { workers: [...s.threads.values()].filter(live).length }),
    ...(s.joined?.some((source) => source.note) && { notes: s.joined.flatMap((source) => (source.note ? [source.note] : [])) }),
  });

  // The UI skips events at or below the last seq it applied, so the lists must merge in seq order.
  const history = (s: Session): CapybaraEvent[] =>
    [
      ...s.events,
      ...s.messages.events,
      ...s.state.stores.values(),
      ...s.state.events,
      ...s.perf.pins.values(),
      ...s.perf.recordings.values(),
      ...s.perf.events,
      ...s.perf.samples,
      ...s.perf.profiles,
      ...[...s.sites.values()].flatMap((site) => [site.defined, site.mapped].filter((event) => event !== undefined)),
      ...[...s.threads.values()].flatMap((thread) => [thread.started, ...(thread.ended ? [thread.ended] : [])]),
    ].sort((a, b) => a.seq - b.seq);

  const serverInfo = (viewer?: WebSocket): ServerInfo => ({
    version: options.version ?? '0.0.0',
    port,
    addresses: reachableAddresses(bound),
    remoteUi,
    latest,
    hints: [...hints],
    // Addresses are taken only from this computer, so other devices are told they can't give one.
    ...(flutterAttach && { flutter: { attach: viewer !== undefined && localViewers.get(viewer) === true } }),
    stop: options.onStop !== undefined && viewer !== undefined && localViewers.get(viewer) === true,
    edit: viewer !== undefined && localViewers.get(viewer) === true,
    record: viewer !== undefined && localViewers.get(viewer) === true,
    ...(viewer !== undefined && localViewers.get(viewer) === true && lighthouse.available() && { lighthouse: true }),
    ...(options.log && viewer !== undefined && localViewers.get(viewer) === true && { log: options.log }),
    clear: [...CLEAR_SCOPES],
    mock: viewer !== undefined && localViewers.get(viewer) === true,
    // The browser is the person's own: other devices are not told it is there.
    ...(chrome && viewer !== undefined && localViewers.get(viewer) === true && { chrome: chrome.control.status() }),
  });

  const sendMocks = (session: Session) => {
    const book = mocks.of(perfAppKey(session.info));
    mockControls.get(session.info.id)?.(book);
    if (session.socket && session.info.plugins?.includes('mock')) send(session.socket, { t: 'mocks', ...book });
  };

  const broadcastServer = () => {
    for (const viewer of viewers) if (viewer.readyState === WebSocket.OPEN) send(viewer, { t: 'server', server: serverInfo(viewer) });
  };

  const refreshLatest = async () => {
    const found = await options.latestVersions?.().catch(() => undefined);
    if (!found || closed || JSON.stringify(found) === JSON.stringify(latest)) return;
    latest = found;
    broadcastServer();
  };

  const prune = () => {
    if (sessions.size <= maxSessions) return;
    const idle = [...sessions.values()].filter((s) => !s.socket).sort((a, b) => a.lastSeen - b.lastSeen);
    for (const s of idle) {
      if (sessions.size <= maxSessions) break;
      sessions.delete(s.info.id);
      void recordings.removeSession(s.info.id);
      broadcast({ t: 'session.removed', sessionId: s.info.id });
    }
  };

  const finish = (id: string, result: CommandResult) => {
    const command = pending.get(id);
    if (!command) return;
    clearTimeout(command.timer);
    pending.delete(id);
    send(command.viewer, { ...result, id: command.viewerId });
  };

  // ---------------------------------------------------------------------------
  // Apps
  // ---------------------------------------------------------------------------

  const attach = (info: SessionInfo, ws: WebSocket, address: string | undefined, page: boolean): Session => {
    let session = sessions.get(info.id);
    if (session) {
      if (session.socket && session.socket !== ws) session.socket.close();
      session.socket = ws;
      session.info = info;
      session.address = address;
      session.page = page;
      // A server tells of each address it is asked at as it learns of it.
      session.siteContext = undefined;
    } else {
      session = {
        info,
        events: [],
        state: { events: [], stores: new Map() },
        perf: { events: [], samples: [], profiles: [], profileBytes: 0, pins: new Map(), recordings: new Map() },
        messages: { events: [], bytes: 0 },
        lastSeq: 0,
        seq: 0,
        socket: ws,
        lastSeen: Date.now(),
        address,
        page,
        sites: new Map(),
        threads: new Map(),
      };
      sessions.set(info.id, session);
    }
    session.lastSeen = Date.now();
    broadcast({ t: 'session', session: meta(session) });
    prune();
    for (const wait of [...waitingToJoin]) if (wait.sessionId === info.id) wait.now();
    return session;
  };

  const waitingToJoin = new Set<{ sessionId: string; now(): void }>();
  /** The session a worker joins: the page's, connected from the same address, which may still be connecting itself. */
  const sessionToJoin = (sessionId: string, address: string | undefined): Promise<Session | undefined> => {
    const found = () => {
      const session = sessions.get(sessionId);
      return session?.socket && session.address === address ? session : undefined;
    };
    const now = found();
    if (now) return Promise.resolve(now);
    return new Promise((done) => {
      const wait = {
        sessionId,
        now() {
          clearTimeout(timer);
          waitingToJoin.delete(wait);
          done(found());
        },
      };
      const timer = setTimeout(wait.now, JOIN_WAIT_MS);
      timer.unref?.();
      waitingToJoin.add(wait);
    });
  };

  const live = (thread: Thread) => thread.socket !== null;
  /** Undefined when the page has too many already. */
  const attachThread = (session: Session, join: NonNullable<Extract<ClientToServer, { t: 'hello' }>['join']>, ws: WebSocket): Thread | undefined => {
    const { thread: info } = join;
    let thread = session.threads.get(info.id);
    if (thread) {
      if (thread.socket && thread.socket !== ws) thread.socket.close();
      thread.socket = ws;
      if (thread.ended) {
        thread.ended = undefined;
        add(session, [thread.started]);
        broadcast({ t: 'session', session: meta(session) });
      }
      return thread;
    }
    if ([...session.threads.values()].filter(live).length >= MAX_LIVE_THREADS) return undefined;
    const started = { seq: 0, ts: Date.now(), kind: 'thread.start', payload: { id: info.id, name: info.name.slice(0, 80), url: info.url.slice(0, 512) } } as EventOf<'thread.start'>;
    const last = Math.max(0, ...[...session.threads.values()].map((one) => one.sitesFrom));
    thread = { sitesFrom: last + SITES_PER_THREAD, shift: join.shift, lastSeq: 0, socket: ws, started };
    session.threads.set(info.id, thread);
    while (session.threads.size > MAX_THREADS) {
      const over = [...session.threads].find(([, one]) => !live(one));
      if (!over) break;
      session.threads.delete(over[0]);
    }
    add(session, [started]);
    broadcast({ t: 'session', session: meta(session) });
    return thread;
  };
  const endThread = (session: Session, thread: Thread) => {
    thread.socket = null;
    add(session, [{ seq: 0, ts: Date.now(), kind: 'thread.end', payload: { id: thread.started.payload.id } } as CapybaraEvent]);
    broadcast({ t: 'session', session: meta(session) });
  };
  /** What the server itself has to say of a session, after what is still being mapped. */
  const add = (session: Session, events: CapybaraEvent[]) => {
    const current = () => !closed && sessions.get(session.info.id) === session;
    if (session.queue) inOrder(session, () => (current() ? store(session, events) : undefined));
    else if (current()) store(session, events);
  };

  const pin = (stores: Session['state']['stores'], event: EventOf<'state.store'>) => {
    const { id } = event.payload.store;
    // Re-inserting moves the store to the end, so the map stays oldest first.
    stores.delete(id);
    stores.set(id, event);
    if (stores.size <= MAX_PINNED_STORES) return;
    const pinned = [...stores.values()];
    // Disposed stores are gone from the app, so they make way before live ones.
    const stale = pinned.find((kept) => kept.payload.store.disposed) ?? pinned[0]!;
    stores.delete(stale.payload.store.id);
  };

  const keepPerf = (session: Session, event: CapybaraEvent) => {
    if (event.kind === 'perf.recording') {
      const { recordings: known } = session.perf;
      if (event.payload.state === 'removed') known.delete(event.payload.id);
      else known.set(event.payload.id, event);
      return;
    }
    const key = pinKey(event);
    if (key) {
      const { pins } = session.perf;
      // Re-inserting moves it to the end, so the map stays oldest first.
      pins.delete(key);
      pins.set(key, event);
      if (pins.size > MAX_PERF_PINS) {
        // What each source measures is a handful of pins and explains everything else, so it stays longest.
        const oldest = [...pins.keys()].find((pinned) => !pinned.startsWith('env:')) ?? pins.keys().next().value!;
        pins.delete(oldest);
      }
    } else if (event.kind === 'perf.samples') {
      session.perf.samples.push(event);
    } else if (event.kind === 'perf.profile') {
      const size = JSON.stringify(event.payload ?? null).length;
      // The SDK keeps a profile to this size; a larger one is no SDK's.
      if (size > PERF_MAX_PROFILE_BYTES) return;
      const kept = session.perf;
      kept.profiles.push(event);
      kept.profileBytes += size;
      while (kept.profiles.length > 0 && (kept.profileBytes > maxProfileBytes || kept.profiles.length > maxProfiles)) {
        kept.profileBytes -= JSON.stringify(kept.profiles.shift()!.payload ?? null).length;
      }
    } else {
      session.perf.events.push(event);
    }
  };

  /** A site moves to the end each time it is defined or named, so the first is the one used longest ago. */
  const keepSite = (session: Session, event: EventOf<'code.site'> | EventOf<'code.site.mapped'>) => {
    const id = event.payload?.id;
    if (typeof id !== 'number') return;
    const kept = session.sites.get(id);
    if (event.kind === 'code.site.mapped') {
      // A site dropped while it was being mapped stays dropped: put back, it would push out the next oldest, whose
      // mapping would in turn push out the next. Viewers still get the event.
      if (kept) kept.mapped = event;
      return;
    }
    session.sites.delete(id);
    session.sites.set(id, { ...kept, defined: event });
    while (session.sites.size > MAX_CALL_SITES) session.sites.delete(session.sites.keys().next().value!);
  };

  const useSite = (session: Session, event: CapybaraEvent) => {
    const id = (event.payload as { site?: unknown } | undefined)?.site;
    if (typeof id !== 'number') return;
    const kept = session.sites.get(id);
    if (!kept) return;
    session.sites.delete(id);
    session.sites.set(id, kept);
  };

  const siteContextOf = (session: Session): SiteContext =>
    (session.siteContext ??= { webOrigin: localWebOrigin(session.info), server: serverOf(session), ignore: siteIgnorePatterns(session.info.siteIgnore) });

  const keep = (session: Session, event: CapybaraEvent) => {
    if (event.kind === 'thread.start' || event.kind === 'thread.end') {
      const known = session.threads.get(event.payload.id);
      if (event.kind === 'thread.end') {
        if (known) known.ended = event;
      } else if (known) known.started = event;
      else session.threads.set(event.payload.id, { sitesFrom: (session.threads.size + 1) * SITES_PER_THREAD, shift: 0, lastSeq: 0, socket: null, started: event });
      return;
    }
    if (event.kind === 'code.site' || event.kind === 'code.site.mapped') {
      keepSite(session, event);
      return;
    }
    useSite(session, event);
    if (event.kind.startsWith('perf.')) {
      keepPerf(session, event);
    } else if (MESSAGE_KINDS.has(event.kind)) {
      session.messages.events.push(event);
      session.messages.bytes += JSON.stringify(event.payload ?? null).length;
    } else if (!event.kind.startsWith('state.')) {
      session.events.push(event);
    } else if (event.kind === 'state.store' && typeof event.payload?.store?.id === 'string') {
      pin(session.state.stores, event);
    } else {
      // Also takes registrations without a store id: payloads arrive unchecked, and those cannot be pinned.
      session.state.events.push(event);
    }
  };

  for (const recorded of options.sessions ?? []) {
    const session: Session = {
      info: recorded.info,
      events: [],
      state: { events: [], stores: new Map() },
      perf: { events: [], samples: [], profiles: [], profileBytes: 0, pins: new Map(), recordings: new Map() },
      messages: { events: [], bytes: 0 },
      lastSeq: recorded.lastSeq,
      // Servers before 0.9 stored the app's own seq.
      seq: recorded.seq ?? recorded.events.reduce((highest, event) => Math.max(highest, event.seq), recorded.lastSeq),
      socket: null,
      lastSeen: recorded.lastSeen,
      address: recorded.address,
      sites: new Map(),
      threads: new Map(),
    };
    for (const event of recorded.events) keep(session, event);
    for (const { id, ...thread } of recorded.threads ?? []) Object.assign(session.threads.get(id) ?? {}, thread);
    sessions.set(recorded.info.id, session);
  }

  /** An event of a worker as one of its page's: in the page's time, with call sites that are not taken for the page's. */
  const fromThread = ({ sitesFrom, shift, started }: Thread, event: CapybaraEvent): CapybaraEvent => {
    const payload: Record<string, unknown> = { ...(event.payload as object) };
    if (typeof payload.site === 'number') payload.site += sitesFrom;
    if (event.kind === 'code.site' && typeof payload.id === 'number') payload.id += sitesFrom;
    if (event.kind.startsWith('perf.') && typeof payload.start === 'number') payload.start += shift;
    return { ...event, ...(typeof event.mono === 'number' && { mono: event.mono + shift }), payload, thread: started.payload.id } as CapybaraEvent;
  };

  const ingest = (session: Session, events: unknown, thread?: Thread) => {
    if (!Array.isArray(events)) return;
    const source = thread ?? session;
    const fresh: CapybaraEvent[] = [];
    // After a reconnect the app replays from its buffer; anything at or below lastSeq is a duplicate.
    for (const event of events as CapybaraEvent[]) {
      if (event && typeof event.seq === 'number' && typeof event.kind === 'string' && event.seq > source.lastSeq) {
        source.lastSeq = event.seq;
        // Only the server maps call sites, and tells of workers and recordings.
        if (SERVER_KINDS.has(event.kind)) continue;
        if (thread) {
          const own = fromThread(thread, event);
          fresh.push(cutSite(own));
          continue;
        }
        fresh.push(cutSite(event));
      }
    }
    if (fresh.length === 0) return;
    const webOrigin = localWebOrigin(session.info);
    const server = serverOf(session);
    if (!session.queue && !needsSymbolication(fresh, webOrigin, server)) {
      store(session, fresh);
      return;
    }
    inOrder(session, async () => {
      await symbolicateEvents(fresh, { signal: closing.signal, webOrigin, server }).catch(() => {});
      // The session may have been removed while Metro or the dev server was answering.
      if (sessions.get(session.info.id) === session && !closed) store(session, fresh);
    });
  };

  /** Maps a new call site without holding back the events that name it: what it maps to is an event of its own. */
  const mapSite = (session: Session, site: CodeSitePayload) => {
    if (typeof site?.id !== 'number' || typeof site.stack !== 'string') return;
    void siteMapper.map(site, siteContextOf(session)).then(
      (payload) => {
        if (closed || sessions.get(session.info.id) !== session) return;
        const mapped = { seq: 0, ts: Date.now(), kind: 'code.site.mapped', payload } as CapybaraEvent;
        if (session.queue) inOrder(session, () => (sessions.get(session.info.id) === session ? store(session, [mapped]) : undefined));
        else store(session, [mapped]);
      },
      () => {},
    );
  };

  const store = (session: Session, fresh: CapybaraEvent[]) => {
    const stored = fresh.map((event) => ({ ...event, seq: ++session.seq }));
    for (const event of stored) keep(session, event);
    for (const event of stored) {
      if (event.kind === 'code.site') mapSite(session, event.payload);
      else if (event.kind === 'network.mock' && event.payload?.action !== 'skipped') mocks.used(perfAppKey(session.info), event.payload?.rule);
    }
    trimTo(session.events, maxEvents);
    trimTo(session.state.events, maxStateEvents);
    trimTo(session.perf.events, maxPerfEvents);
    trimTo(session.perf.samples, maxPerfSamples);
    const { messages } = session;
    while (messages.events.length > 0 && (messages.events.length > maxMessageEvents || messages.bytes > maxMessageBytes)) {
      messages.bytes -= JSON.stringify(messages.events.shift()!.payload ?? null).length;
    }
    session.lastSeen = Date.now();
    broadcast({ t: 'events', sessionId: session.info.id, events: stored });
  };

  /** Runs `task` once the batches still waiting for Metro are stored, so nothing overtakes them. */
  const inOrder = (session: Session, task: () => void | Promise<void>) => {
    const queued = (session.queue ?? Promise.resolve()).then(task).catch(() => {});
    session.queue = queued;
    void queued.then(() => {
      if (session.queue === queued) session.queue = undefined;
    });
  };

  const acceptClient = (ws: WebSocket, req: http.IncomingMessage) => {
    watch(ws);
    let session: Session | undefined;
    let thread: Thread | undefined;
    const address = isLocalConnection(req.socket) ? undefined : unmapped(req.socket.remoteAddress);
    const page = req.headers.origin !== undefined;

    ws.on('message', (raw) => {
      const message = parse<ClientToServer>(raw);
      if (!message) return;
      if (message.t === 'hello') {
        if (message.protocol !== PROTOCOL_VERSION) {
          send(ws, {
            t: 'reject',
            reason: `protocol ${String(message.protocol)} is not supported; this server speaks ${PROTOCOL_VERSION}`,
          });
          ws.close();
          return;
        }
        if (!isSessionInfo(message.session)) {
          ws.close();
          return;
        }
        const info = message.session;
        const { join } = message;
        if (isJoin(join)) {
          void sessionToJoin(join.sessionId, address).then((found) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            thread = found && attachThread(found, join, ws);
            // A page this server does not know, or one with too many: a session of its own says what it does all the same.
            session = thread ? found : attach(Number.isFinite(info.startedAt) ? info : { ...info, startedAt: Date.now() }, ws, address, page);
            send(ws, { t: 'welcome', lastSeq: (thread ?? session!).lastSeq });
          });
          return;
        }
        session = attach(Number.isFinite(info.startedAt) ? info : { ...info, startedAt: Date.now() }, ws, address, page);
        send(ws, { t: 'welcome', lastSeq: session.lastSeq });
        if (session.info.plugins?.includes('mock')) mocks.seed(perfAppKey(session.info), session.info.appName);
        // Sent without rules too: a page that kept some from before its reload learns here which still hold.
        sendMocks(session);
        return;
      }
      const current = session;
      if (!current) return;
      if (message.t === 'events') {
        ingest(current, message.events, thread);
      } else if (message.t === 'result' && !thread) {
        if (pending.get(message.id)?.sessionId === current.info.id) finish(message.id, message);
      }
    });

    ws.on('close', () => {
      const current = session;
      if (current && thread?.socket === ws) endThread(current, thread);
      if (!current || current.socket !== ws) return;
      current.socket = null;
      current.lastSeen = Date.now();
      broadcast({ t: 'session', session: meta(current) });
      for (const [id, command] of pending) {
        if (command.sessionId === current.info.id) finish(id, { t: 'result', id, ok: false, error: 'The app disconnected' });
      }
      prune();
    });
  };

  // ---------------------------------------------------------------------------
  // Viewers (the UI)
  // ---------------------------------------------------------------------------

  const forward = (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'command' }>) => {
    // The app sends it signed in as its user, and it may change what the server keeps.
    if (message.plugin === 'resend' && !localViewers.get(viewer)) {
      send(viewer, { t: 'result', id: message.id, ok: false, error: 'Only the computer Capybara runs on can have the app send a request' });
      return;
    }
    const session = sessions.get(message.sessionId);
    const joined = session?.joined?.find((source) => source.plugins.includes(message.plugin) && source.onCommand);
    if (joined?.onCommand) {
      let answered = false;
      const reply = (result: CommandResult) => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        send(viewer, result);
      };
      const timer = setTimeout(() => reply({ t: 'result', id: message.id, ok: false, error: 'No answer in time' }), commandTimeout);
      joined.onCommand(message.plugin, message.method, message.params, { local: localViewers.get(viewer) === true }).then(
        (result) => reply({ t: 'result', id: message.id, ok: true, result }),
        (error: unknown) => reply({ t: 'result', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (!session?.socket || session.socket.readyState !== WebSocket.OPEN) {
      send(viewer, { t: 'result', id: message.id, ok: false, error: 'The app is not connected' });
      return;
    }
    // Ids from different viewers could collide, so the app only ever sees server-issued ones.
    const id = `c${++commandCounter}`;
    const timer = setTimeout(
      () => finish(id, { t: 'result', id, ok: false, error: 'The app did not answer in time' }),
      commandTimeout,
    );
    pending.set(id, { viewer, viewerId: message.id, sessionId: session.info.id, timer });
    send(session.socket, {
      t: 'command',
      id,
      plugin: message.plugin,
      method: message.method,
      params: message.params,
      ...(localViewers.get(viewer) === true && { local: true as const }),
    });
  };

  // The address grants running code in the app: it is taken only from this computer and never stored or sent on.
  const attachFlutter = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'attach' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can add Flutter apps');
    if (!flutterAttach) return fail('Reading Flutter apps is turned off');
    if (typeof message.uri !== 'string') return fail('No address given');
    try {
      const result = await flutterAttach(message.uri.trim());
      send(viewer, { t: 'result', id: message.id, ok: true, result });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  // The browser holds the person's sites, and its socket runs code in any of them: only this computer may use it.
  const chromeAction = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'chrome' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can use its Chrome');
    if (!chrome) return fail('Reading pages through Chrome is turned off');
    try {
      const result = await chrome.control.act(message.action);
      send(viewer, { t: 'result', id: message.id, ok: true, result });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  // Slowing a page down changes the person's browser; watching it only reads numbers.
  const perfAction = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'perf' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (message.action?.kind !== 'monitor' && !localViewers.get(viewer)) return fail('Only the computer Capybara runs on can slow a page down or record it');
    if (message.action.kind === 'forget') {
      const recording = sessions.get(message.sessionId)?.perf.recordings.get(message.action.id)?.payload;
      if (!recording || recording.state === 'recording' || recording.state === 'saving') return fail('There is no such recording to delete');
      heaps.forget(recordings.path(recording.id) ?? '');
      await recordings.remove(recording.id);
      tellRecording(message.sessionId, { ...recording, state: 'removed' });
      return send(viewer, { t: 'result', id: message.id, ok: true });
    }
    if (message.action.kind === 'heap') {
      const { id, before, holders } = message.action;
      const fileOf = (one: string) => (recordings.get(one)?.kind === 'heap' ? recordings.path(one) : undefined);
      const file = fileOf(id);
      const earlier = before === undefined ? undefined : fileOf(before);
      if (!file || (before !== undefined && !earlier)) return fail('This snapshot is gone');
      try {
        return send(viewer, { t: 'result', id: message.id, ok: true, result: await heaps.read(file, { before: earlier, ...(typeof holders === 'string' && { holders }) }) });
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    if (message.action.kind === 'stop' && lighthouse.owns(message.action.id)) {
      lighthouse.stop(message.action.id);
      return send(viewer, { t: 'result', id: message.id, ok: true });
    }
    const control = perfControls.get(message.sessionId);
    if (message.action.kind === 'lighthouse') {
      if (sessions.get(message.sessionId)?.info.platform !== 'web') return fail('Lighthouse measures web pages');
      try {
        return send(viewer, { t: 'result', id: message.id, ok: true, result: await lighthouse.run(message.sessionId, message.action, control?.seed) });
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    if (!control) return fail(sessions.get(message.sessionId)?.socket ? 'Capybara can neither slow this app down nor record it' : 'The app is not connected');
    try {
      const result = await control.act(message.action);
      send(viewer, { t: 'result', id: message.id, ok: true, result });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  const stop = (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'stop' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can stop it');
    const { onStop } = options;
    if (!onStop) return fail('This Capybara is the desktop app: quit it from its menu');
    // Stopping closes this socket at once, which would drop an answer still waiting to be sent.
    viewer.send(JSON.stringify({ t: 'result', id: message.id, ok: true }), () => onStop());
  };

  const diagnose = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'diagnose' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (typeof message.url === 'string') {
      // The server sends a request to whatever URL it is given, so only this computer may ask.
      if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can check a URL');
      const info = sessions.get(message.sessionId)?.info;
      const { url, note } = urlFromHere(message.url, { android: info?.platform === 'android', emulator: info?.device?.isEmulator });
      try {
        const result = await checkUrl({ url, method: message.method === 'HEAD' ? 'HEAD' : 'GET' });
        if (note) result.checks.unshift({ label: 'Address', outcome: 'info', detail: note });
        return send(viewer, { t: 'result', id: message.id, ok: true, result });
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    const session = sessions.get(message.sessionId);
    const find = <K extends 'network.request' | 'network.error'>(kind: K) =>
      session?.events.find((event): event is EventOf<K> => event.kind === kind && event.payload.id === message.requestId);
    const request = find('network.request');
    if (!session || !request) return fail('This request is no longer in the session');
    if (!session.info.url) return fail('Only requests from web pages can be checked; CORS applies only in browsers');
    try {
      const result = await diagnoseRequest({
        url: new URL(request.payload.url, session.info.url).href,
        method: request.payload.method,
        headers: request.payload.headers,
        origin: new URL(session.info.url).origin,
        credentials: find('network.error')?.payload.credentials === true,
        userAgent: session.info.userAgent,
      });
      send(viewer, { t: 'result', id: message.id, ok: true, result });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  /** Places of a session's scripts in its source files, null for those a map does not come for in time. */
  const locateIn = async (session: Session | undefined, positions: ScriptPosition[]) => {
    if (!session) throw new Error('This session is gone');
    const signal = AbortSignal.any([AbortSignal.timeout(LOCATE_TIMEOUT_MS), closing.signal]);
    const asked = positions.slice(0, PERF_MAX_LOCATE);
    const origin = localWebOrigin(session.info);
    if (origin) return mapScriptPositions(asked, origin, signal);
    if (isFlutterSession(session.info)) return asked.map((one) => dartPlace(one, session.info.dartPackages));
    // An app's whole JavaScript is one bundle, which its Metro maps.
    const inBundle = asked.filter((one): one is Extract<ScriptPosition, { line: number }> => Boolean(one) && 'line' in one && typeof one.url === 'string' && isBundleUrl(one.url));
    if (inBundle.length === 0) throw new Error('Only pages and apps served from this computer can be mapped to their source files');
    const places = await locateInBundle(inBundle, siteContextOf(session), signal);
    return asked.map((one) => places[inBundle.indexOf(one as (typeof inBundle)[number])] ?? null);
  };

  const locate = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'locate' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (sessions.has(message.sessionId) && !Array.isArray(message.positions)) return fail('No positions given');
    try {
      send(viewer, { t: 'result', id: message.id, ok: true, result: await locateIn(sessions.get(message.sessionId), message.positions) });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  /**
   * A baseline belongs to an app, not to a session: reloading the page starts a new session, and what it measures
   * is compared with what the page measured before the change.
   */
  const setBaseline = (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'baseline' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    const session = sessions.get(message.sessionId);
    if (!session) return fail('This session is gone');
    const app = perfAppKey(session.info);
    if (message.clear === true) {
      if (baselines.delete(app)) broadcast({ t: 'baseline', app, baseline: null });
      return send(viewer, { t: 'result', id: message.id, ok: true });
    }
    const events = [...session.perf.pins.values(), ...session.perf.events].sort((a, b) => a.seq - b.seq);
    const slice = applySessionEvents(emptySessionModel(), events).perf;
    const baseline = baselineOf(slice, {
      at: Date.now(),
      session: session.info.id,
      seq: events.at(-1)?.seq ?? 0,
      url: session.info.url ?? '',
    });
    const production = perfEnv(slice)?.build === 'production';
    const kind = nativeApp(session.info);
    const { insights } = perfInsights({ slice, navigation: wholePage(slice), production, pageUrl: session.info.url, ...(kind && { app: kind }) });
    if (insights.length > 0) baseline.insights = insights.map((insight) => insight.id);
    if (Object.keys(baseline.metrics).length === 0 && baseline.interactions.length === 0) return fail('Nothing is measured yet to take a baseline of');
    baselines.delete(app);
    baselines.set(app, baseline);
    while (baselines.size > MAX_BASELINES) baselines.delete(baselines.keys().next().value!);
    broadcast({ t: 'baseline', app, baseline });
    send(viewer, { t: 'result', id: message.id, ok: true, result: baseline });
  };

  // It changes what the app gets, so it is for this computer only; the apps themselves have no way to ask for it.
  const mock = (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'mock' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can mock requests');
    const session = sessions.get(message.sessionId);
    if (!session) return fail('This session is gone');
    // Rules already there can be taken away whatever reads the app now.
    if ((message.op === 'set' || message.op === 'load') && !withJoinedPlugins(session).plugins?.includes('mock')) {
      return fail('Nothing that reads this app can mock its requests: update its Capybara SDK, or open the page through Chrome');
    }
    try {
      const rule = mocks.apply(perfAppKey(session.info), message);
      send(viewer, { t: 'result', id: message.id, ok: true, ...(rule && { result: rule }) });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  const edit = async (viewer: WebSocket, message: Extract<ViewerToServer, { t: 'edit' }>) => {
    const fail = (error: string) => send(viewer, { t: 'result', id: message.id, ok: false, error });
    // It acts on this computer, as stopping the server does.
    if (!localViewers.get(viewer)) return fail('Only the computer Capybara runs on can open files in its editor');
    const session = sessions.get(message.sessionId);
    if (!session) return fail('This session is gone');
    const origin = editorOrigin(session);
    if (!origin) return fail('Only pages served from this computer, and a Next.js server on it, can have their source files opened');
    try {
      await openInEditor(origin, message.file, message.line, message.column, AbortSignal.any([AbortSignal.timeout(EDIT_TIMEOUT_MS), closing.signal]));
      send(viewer, { t: 'result', id: message.id, ok: true });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  /**
   * A busy session's history can pass what a client takes in one message (ws stops at 100 MiB) and even what one
   * string can hold, so viewers that ask get it in parts.
   */
  const sendHistory = (ws: WebSocket, sessionId: string, inParts: boolean) => {
    const session = sessions.get(sessionId);
    const events = session ? history(session) : [];
    if (!inParts) {
      try {
        send(ws, { t: 'history', sessionId, events });
        return;
      } catch {
        // Longer than a string can be: an older viewer still gets the first part rather than a crashed server.
      }
    }
    const head = `{"t":"history","sessionId":${JSON.stringify(sessionId)},"events":[`;
    let part: string[] = [];
    let chars = 0;
    const flush = (more: boolean) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(`${head}${part.join(',')}]${more ? ',"more":true' : ''}}`);
      part = [];
      chars = 0;
    };
    for (const event of events) {
      const json = JSON.stringify(event);
      if (part.length > 0 && chars + json.length > HISTORY_PART_CHARS) flush(true);
      part.push(json);
      chars += json.length;
    }
    flush(false);
  };

  const acceptViewer = (ws: WebSocket) => {
    watch(ws);
    viewers.add(ws);
    send(ws, { t: 'init', server: serverInfo(ws), sessions: [...sessions.values()].map(meta), ...(baselines.size > 0 && { baselines: Object.fromEntries(baselines) }), mocks: mocks.all() });

    ws.on('message', (raw) => {
      const message = parse<ViewerToServer>(raw);
      if (!message) return;
      switch (message.t) {
        case 'history':
          sendHistory(ws, message.sessionId, message.parts === true);
          break;
        case 'command':
          forward(ws, message);
          break;
        case 'diagnose':
          void diagnose(ws, message);
          break;
        case 'attach':
          void attachFlutter(ws, message);
          break;
        case 'stop':
          stop(ws, message);
          break;
        case 'chrome':
          void chromeAction(ws, message);
          break;
        case 'perf':
          void perfAction(ws, message);
          break;
        case 'locate':
          void locate(ws, message);
          break;
        case 'edit':
          void edit(ws, message);
          break;
        case 'baseline':
          setBaseline(ws, message);
          break;
        case 'mock':
          mock(ws, message);
          break;
        case 'clear': {
          const session = sessions.get(message.sessionId);
          if (!session) break;
          // As documented for servers that do not know a scope: everything.
          const scope = CLEAR_SCOPES.includes(message.scope as ClearScope) ? message.scope : undefined;
          const clear = () => {
            // lastSeq stays, so events the app replays later are still recognised as already seen.
            if (!scope || scope === 'logs' || scope === 'network') session.events = clearEvents(session.events, scope);
            if (!scope || scope === 'network') session.messages = { events: [], bytes: 0 };
            // Registered stores stay: the app still has them, and their current state can still be read.
            if (!scope || scope === 'state') session.state.events = [];
            // Pins stay: Web Vitals belong to a page load, and are measured again by reloading.
            if (!scope || scope === 'perf') {
              session.perf.events = [];
              session.perf.samples = [];
              session.perf.profiles = [];
              session.perf.profileBytes = 0;
            }
            broadcast(scope ? { t: 'cleared', sessionId: message.sessionId, scope } : { t: 'cleared', sessionId: message.sessionId });
          };
          // Batches waiting for Metro arrived before the clear, so they are cleared too.
          if (session.queue) inOrder(session, clear);
          else clear();
          break;
        }
        case 'remove': {
          const session = sessions.get(message.sessionId);
          if (!session || session.socket) break;
          sessions.delete(message.sessionId);
          void recordings.removeSession(message.sessionId);
          broadcast({ t: 'session.removed', sessionId: message.sessionId });
          break;
        }
      }
    });

    ws.on('close', () => {
      viewers.delete(ws);
      for (const [id, command] of pending) {
        if (command.viewer !== ws) continue;
        clearTimeout(command.timer);
        pending.delete(id);
      }
    });
  };

  return {
    start: () =>
      new Promise((resolve, reject) => {
        const onError = (error: Error) => {
          httpServer.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.off('error', onError);
          const address = httpServer.address();
          if (address && typeof address === 'object') {
            port = address.port;
            bound = address.address;
          }
          if (options.latestVersions) {
            void refreshLatest();
            latestTimer = setInterval(() => void refreshLatest(), LATEST_REFRESH_MS);
            latestTimer.unref();
          }
          resolve({ port, address: bound });
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        if (options.host) httpServer.listen(options.port, options.host);
        else httpServer.listen(options.port);
      }),

    close: async () => {
      await new Promise<void>((resolve) => {
        closed = true;
        closing.abort();
        chrome?.unsubscribe();
        clearInterval(heartbeat);
        clearInterval(latestTimer);
        for (const command of pending.values()) clearTimeout(command.timer);
        pending.clear();
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      await lighthouse.close();
      await recordings.close();
    },

    hint,

    setRemoteUi(enabled) {
      if (remoteUi === enabled) return;
      remoteUi = enabled;
      if (!enabled) {
        for (const viewer of viewers) if (!localViewers.get(viewer)) viewer.close(1008, 'Only the computer Capybara runs on can open it now');
      }
      broadcastServer();
    },

    setFlutterAttach(next) {
      if (flutterAttach === next) return;
      flutterAttach = next;
      broadcastServer();
    },

    endLighthouse: () => lighthouse.close(),
    recordings: { store: recordings, tell: tellRecording, locate: (sessionId, positions) => locateIn(sessions.get(sessionId), positions).catch(() => positions.map(() => null)) },

    setPerfControl(sessionId, control) {
      if (control) perfControls.set(sessionId, control);
      else perfControls.delete(sessionId);
    },

    setMockControl(sessionId, apply) {
      if (apply) {
        mockControls.set(sessionId, apply);
        const info = sessions.get(sessionId)?.info;
        if (info) apply(mocks.of(perfAppKey(info)));
      } else mockControls.delete(sessionId);
    },

    setChrome(control) {
      if (chrome?.control === control) return;
      chrome?.unsubscribe();
      chrome = control ? { control, unsubscribe: control.subscribe(broadcastServer) } : undefined;
      broadcastServer();
    },

    recorded: () => {
      const files = recordings.handOver();
      return [...sessions.values()].map((s) => ({
        info: s.info,
        events: history(s),
        lastSeq: s.lastSeq,
        seq: s.seq,
        lastSeen: s.lastSeen,
        ...(s.address && { address: s.address }),
        ...(s.threads.size > 0 && { threads: [...s.threads].map(([id, { sitesFrom, shift, lastSeq }]) => ({ id, sitesFrom, shift, lastSeq })) }),
        ...(s.perf.recordings.size > 0 && { recordings: files.filter((file) => file.sessionId === s.info.id) }),
      }));
    },

    kept: () => ({ baselines: Object.fromEntries(baselines), mocks: mocks.all(), ...(mocks.seeded().length > 0 && { seeded: mocks.seeded() }) }),

    join(sessionId, joinOptions) {
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      const answers = joinOptions?.onCommand !== undefined && (joinOptions.plugins?.length ?? 0) > 0;
      const source: Joined | undefined =
        answers || joinOptions?.note
          ? { plugins: answers ? joinOptions!.plugins! : [], ...(answers && { onCommand: joinOptions!.onCommand }), ...(joinOptions?.note && { note: joinOptions.note }) }
          : undefined;
      if (source) {
        session.joined = [...(session.joined ?? []), source];
        broadcast({ t: 'session', session: meta(session) });
      }
      let batch: CapybaraEvent[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      let open = true;
      const current = () => !closed && sessions.get(sessionId) === session;
      const flush = () => {
        timer = undefined;
        const events = batch;
        batch = [];
        if (events.length === 0 || !current()) return;
        // Batches of the app still waiting for their stacks to be mapped came first.
        if (session.queue) inOrder(session, () => (current() ? store(session, events) : undefined));
        else store(session, events);
      };
      return {
        emit(kind, payload, ts = Date.now()) {
          if (!open) return;
          batch.push({ seq: 0, ts, kind, payload } as CapybaraEvent);
          timer ??= setTimeout(flush, SINK_BATCH_MS);
        },
        close() {
          if (!open) return;
          open = false;
          clearTimeout(timer);
          flush();
          if (source && session.joined?.includes(source)) {
            session.joined = session.joined.filter((one) => one !== source);
            if (sessions.get(sessionId) === session) broadcast({ t: 'session', session: meta(session) });
          }
        },
      };
    },
  };
}

/** The session as viewers see it: with the plugins of the sources that joined it, when the app lists its own. */
function withJoinedPlugins(session: Session): SessionInfo {
  const own = session.info.plugins;
  if (!own || !session.joined?.length) return session.info;
  const plugins = [...new Set([...own, ...session.joined.flatMap((source) => source.plugins)])];
  return plugins.length === own.length ? session.info : { ...session.info, plugins };
}

/** A call site's stack as long as one is kept. */
function cutSite(event: CapybaraEvent): CapybaraEvent {
  const stack = event.kind === 'code.site' ? event.payload?.stack : undefined;
  return typeof stack === 'string' && stack.length > MAX_SITE_STACK ? ({ ...event, payload: { ...event.payload, stack: stack.slice(0, MAX_SITE_STACK) } } as CapybaraEvent) : event;
}

function isJoin(join: unknown): join is NonNullable<Extract<ClientToServer, { t: 'hello' }>['join']> {
  const { sessionId, thread, shift } = (join ?? {}) as Partial<NonNullable<Extract<ClientToServer, { t: 'hello' }>['join']>>;
  return typeof sessionId === 'string' && typeof thread?.id === 'string' && typeof thread.name === 'string' && typeof thread.url === 'string' && Number.isFinite(shift);
}

/** What no app may say of itself. */
const SERVER_KINDS = new Set<EventKind>(['code.site.mapped', 'thread.start', 'thread.end', 'perf.recording']);

/** In the order viewers list them. */
const CLEAR_SCOPES: readonly ClearScope[] = ['logs', 'network', 'state', 'perf'];

const isNetworkKind = (kind: string) => kind.startsWith('network.') || kind.startsWith('ws.') || kind.startsWith('sse.');

/** Kept in a ring of their own: one busy stream or socket sends many of them. */
const MESSAGE_KINDS = new Set(['ws.message', 'network.chunk', 'sse.events']);

/**
 * What stays of the shared ring when `scope` (or everything) is cleared. A socket, an EventSource or a streamed
 * response still open keeps the events that open it, without its messages: a viewer that loads the history later
 * still has a row for what comes next.
 */
function clearEvents(events: CapybaraEvent[], scope: 'logs' | 'network' | undefined): CapybaraEvent[] {
  if (scope === 'logs') return events.filter((event) => event.kind !== 'log');
  const open = new Map<string, CapybaraEvent[]>();
  const requests = new Map<string, CapybaraEvent>();
  for (const event of events) {
    const payload = (event.payload ?? {}) as { id?: unknown; streaming?: unknown; readyState?: unknown };
    const id = payload.id;
    if (typeof id !== 'string') continue;
    if (event.kind === 'ws.connect' || event.kind === 'sse.connect') open.set(id, [event]);
    else if (event.kind === 'ws.open' || event.kind === 'sse.open') open.get(id)?.push(event);
    else if (event.kind === 'ws.close' || event.kind === 'sse.close' || (event.kind === 'sse.error' && payload.readyState === 2)) open.delete(id);
    else if (event.kind === 'network.request') requests.set(id, event);
    else if (event.kind === 'network.response' && payload.streaming === true) {
      const request = requests.get(id);
      // The latest of its responses is enough: each carries the headers.
      if (request) open.set(id, [request, event]);
    } else if (event.kind === 'network.response' || event.kind === 'network.error') open.delete(id);
  }
  const opening = new Set([...open.values()].flat());
  return events.filter((event) => opening.has(event) || (scope === 'network' && !isNetworkKind(event.kind)));
}

/** Where a `perf.*` event is pinned, through clears and past the ring; undefined for those the ring keeps. */
function pinKey(event: CapybaraEvent): string | undefined {
  const payload = event.payload as Record<string, unknown> | undefined;
  switch (event.kind) {
    case 'perf.env':
      return typeof payload?.source === 'string' ? `env:${payload.source}` : undefined;
    case 'perf.navigation':
      return typeof payload?.id === 'number' ? `navigation:${payload.id}` : undefined;
    case 'perf.metric':
      return typeof payload?.navigation === 'number' && typeof payload.name === 'string' ? `metric:${payload.navigation}:${payload.name}` : undefined;
    case 'perf.page':
      return typeof payload?.navigation === 'number' ? `page:${payload.navigation}` : undefined;
    default:
      return undefined;
  }
}

function trimTo(list: unknown[], max: number) {
  if (list.length > max) list.splice(0, list.length - max);
}

/** Where phones on the network reach a server listening on `bound`: nowhere when that is loopback. */
export function reachableAddresses(bound: string): string[] {
  if (bound === '::' || bound === '0.0.0.0') return lanAddresses();
  return isIPv4(bound) && !isLoopbackAddress(bound) ? [bound] : [];
}

export function lanAddresses(): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

function parse<T extends { t: string }>(raw: RawData): T | undefined {
  try {
    const value = JSON.parse(raw.toString()) as unknown;
    return value && typeof value === 'object' && typeof (value as { t?: unknown }).t === 'string' ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

function isSessionInfo(value: unknown): value is SessionInfo {
  const info = value as Partial<SessionInfo> | null;
  return (
    !!info &&
    typeof info.id === 'string' &&
    info.id.length > 0 &&
    info.id.length <= 200 &&
    typeof info.appName === 'string' &&
    typeof info.platform === 'string'
  );
}
