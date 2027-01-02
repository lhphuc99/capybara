import type { LighthouseDevice } from './lighthouse.js';
import type { MockAction, MockBook, MockOp } from './mock.js';
import type { PerfBaseline } from './perf-model.js';
import type { PerfRecordingPayload, RecordingKind } from './recordings.js';
import type { PerfRenderWhy } from './render-why.js';
import { isPubPackage, type LatestVersions } from './versions.js';

/** Bump on breaking changes to any message shape below; the server rejects mismatched clients. */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7357;
export const CLIENT_PATH = '/client';
export const VIEWER_PATH = '/viewer';
/** `sdk.name` of sessions the server reads from Metro, for React Native apps without the SDK. */
export const METRO_SDK = 'metro';
/** `sdk.name` of sessions the server reads through the Dart VM service, for Flutter apps without the Capybara package. */
export const FLUTTER_VM_SDK = 'dart-vm-service';
/** `sdk.name` of sessions the server reads through Chrome's DevTools protocol, for pages that run without the SDK. */
export const CHROME_SDK = 'chrome';
/** `sdk.name` of servers that run the SDK for Node. */
export const NODE_SDK = '@capybara-devtools/node';
/** Service extensions of the Flutter package. The server leaves apps that register them to the package. */
export const DART_EXTENSION_PREFIX = 'ext.capybara.';

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** `node`: a server, as the one a web app's pages and API come from. */
export type Platform = 'web' | 'ios' | 'android' | 'windows' | 'macos' | 'linux' | 'node' | 'unknown';

export interface DeviceInfo {
  model?: string;
  osVersion?: string;
  isEmulator?: boolean;
}

/**
 * Dart packages whose stack frames are the app's own rather than a library's. `dirs` maps those found in the
 * app's package_config.json to their lib folder on this computer, so `package:` URIs can name files.
 */
export interface DartPackages {
  app: string[];
  dirs?: Record<string, string>;
}

/** One app launch or page load. */
export interface SessionInfo {
  id: string;
  appName: string;
  platform: Platform;
  sdk: { name: string; version: string };
  startedAt: number;
  device?: DeviceInfo;
  /** JS engine and framework version, e.g. "Hermes · RN 0.86.3". */
  runtime?: string;
  /** Page URL, web only. */
  url?: string;
  userAgent?: string;
  /** Names of the plugins the SDK runs, e.g. "network". Older SDKs and Metro sessions leave it out. */
  plugins?: string[];
  /**
   * Capybara began reading this app through Metro or the Dart VM service after the app had started, so requests
   * from before `startedAt` are missing. Its logs are not: the engine, or the Dart Development Service, keeps them
   * for a debugger that attaches later.
   */
  attachedLate?: boolean;
  /** Flutter apps: which packages' stack frames are the app's own. */
  dartPackages?: DartPackages;
  /**
   * Files whose frames a call site skips, as an app's own log wrapper: plain text matched anywhere in the file's path,
   * or `/source/flags` for a regular expression. From `init({ callSites: { ignore } })`.
   */
  siteIgnore?: string[];
  /** Servers: the origins they were asked at so far, e.g. `http://localhost:3000`. */
  serves?: string[];
  /** Servers: the folder they run in, which the files their stacks name are shown from. */
  root?: string;
  /** Servers: their dev server opens source files in the editor, as Next.js's does. */
  opensFiles?: boolean;
  pid?: number;
}

/** A Flutter app, read through the Dart VM service or sending through the Capybara package. */
export function isFlutterSession(info: Pick<SessionInfo, 'sdk'>): boolean {
  const name = info.sdk?.name;
  return name === FLUTTER_VM_SDK || (name !== undefined && isPubPackage(name));
}

/** Which kind of app a session is of when it is no web page: its frames, presses and requests are measured otherwise. */
export function nativeApp(info: Pick<SessionInfo, 'sdk' | 'platform'>): 'react-native' | 'flutter' | undefined {
  if (isFlutterSession(info)) return 'flutter';
  return info.sdk?.name === METRO_SDK || info.sdk?.name === '@capybara-devtools/react-native' || ['ios', 'android', 'windows', 'macos'].includes(info.platform) ? 'react-native' : undefined;
}

/** Capybara reads the app itself, through Metro, the Dart VM service or Chrome, instead of the app sending through an SDK. */
export function readsWithoutSdk(info: Pick<SessionInfo, 'sdk'>): boolean {
  const name = info.sdk?.name;
  return name === METRO_SDK || name === FLUTTER_VM_SDK || name === CHROME_SDK;
}

/** Sessions of one app on one device, as each reload or restart of an app starts a new session. */
export function sameApp(a: Pick<SessionMeta, 'info' | 'address'>, b: Pick<SessionMeta, 'info' | 'address'>): boolean {
  return (
    a.info.appName === b.info.appName &&
    a.info.platform === b.info.platform &&
    a.info.device?.model === b.info.device?.model &&
    a.info.userAgent === b.info.userAgent &&
    a.address === b.address
  );
}

// ---------------------------------------------------------------------------
// Serialized values
// ---------------------------------------------------------------------------

/**
 * JSON-safe representation of an arbitrary JS value. Values JSON cannot carry
 * are encoded as objects with a `$t` tag. Plain objects that happen to own a
 * `$t` key are wrapped in `{ $t: 'object' }` so the tag is never ambiguous.
 */
export type SerializedValue =
  | null
  | boolean
  | number
  | string
  | SerializedValue[]
  | SpecialValue
  | { [key: string]: SerializedValue };

export type SpecialValue =
  | { $t: 'undefined' }
  /** `v` is 'NaN', 'Infinity', '-Infinity', '-0', or the digits of a Dart int too big for a JS number to hold. */
  | { $t: 'number'; v: string }
  | { $t: 'bigint'; v: string }
  | { $t: 'symbol'; v: string }
  | { $t: 'function'; name: string }
  | { $t: 'date'; v: string }
  | { $t: 'regexp'; v: string }
  | { $t: 'error'; name: string; message: string; stack?: string; props?: Record<string, SerializedValue> }
  /** Truncated string; `length` is the original length. */
  | { $t: 'string'; v: string; length: number }
  /** Truncated array; `length` is the original length. */
  | { $t: 'array'; items: SerializedValue[]; length: number }
  /** Class instance, truncated object, or object owning a `$t` key. `more` counts omitted keys. */
  | { $t: 'object'; name?: string; props: Record<string, SerializedValue>; more?: number }
  | { $t: 'map'; entries: [SerializedValue, SerializedValue][]; size: number }
  | { $t: 'set'; values: SerializedValue[]; size: number }
  | { $t: 'binary'; name: string; size: number }
  | { $t: 'node'; v: string }
  | { $t: 'circular' }
  /** Depth or size budget exhausted; `name` describes what was cut, e.g. "Array(12)". */
  | { $t: 'limit'; name: string };

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'log' | 'info' | 'warn' | 'error';
/** `browser`: what the browser itself reported, e.g. a request CORS blocked, from pages read through Chrome. */
export type LogSource = 'console' | 'uncaught' | 'unhandledrejection' | 'api' | 'browser';

export interface LogPayload {
  level: LogLevel;
  source: LogSource;
  args: SerializedValue[];
  /** How many `console.group()` calls the entry was logged in; absent outside any. */
  depth?: number;
  /**
   * Console methods shown differently from a plain log. `table` has the data as its first argument and the
   * columns, if given, as its second; `trace` ends with an error value named Trace that holds the stack.
   */
  method?: 'table' | 'group' | 'groupCollapsed' | 'trace';
  /** Where in the app's code the call was made: a `code.site` of the session. */
  site?: number;
  /** Not looked for: the app logged faster than call sites are taken, as a busy loop does. */
  siteSkipped?: true;
  /** For `browser` entries: the request it is about, by its `network.request` id. */
  request?: string;
  /** For `browser` entries: the browser's code of the issue, e.g. `CorsIssue`. */
  issue?: string;
  /** A server's: the incoming request it was answering. */
  during?: string;
  /** A page's: logged by its server while it rendered, and repeated in the browser by React: `Server`, `Prerender`, `Prefetch` or `Cache`. */
  env?: string;
}

/** Through Metro, `other` is a request reported without the JS stack that tells fetch from XHR, as Expo Go reports them. */
/** `eventsource`: the browser's EventSource; `beacon`: navigator.sendBeacon, whose response the app never sees. */
/** `http`: a server's request through `http.request`, as axios and got make there. */
export type NetworkInitiator = 'fetch' | 'xhr' | 'image' | 'eventsource' | 'beacon' | 'http' | 'other';

/** What in a server answers a request, as far as its framework says. */
export interface RequestHandler {
  /** `rsc` is the payload of a page a client navigation asks for, `action` a server action. */
  kind: 'page' | 'rsc' | 'prefetch' | 'action' | 'route' | 'asset' | 'other';
  /** E.g. `/products/[id]`. */
  route?: string;
  /** A server action's function. */
  name?: string;
  /** From the app's folder. */
  file?: string;
}

export interface BodyPreview {
  /** Only `text` and `form` bodies carry `text`; the rest are described by `summary`. */
  kind: 'text' | 'form' | 'binary' | 'stream' | 'unknown';
  text?: string;
  /** Size in bytes, when known. */
  size?: number;
  truncated?: boolean;
  contentType?: string;
  summary?: string;
  /** Not read yet, as a page's own script or style sheet: the `network` plugin's `body` command reads it while the browser keeps it. */
  lazy?: true;
}

/** What the browser loads a request as, when it tells: pages read through Chrome. */
export type NetworkResource =
  | 'document'
  | 'stylesheet'
  | 'script'
  | 'image'
  | 'font'
  | 'media'
  | 'fetch'
  | 'xhr'
  | 'eventsource'
  | 'websocket'
  | 'manifest'
  | 'other';

export interface NetworkRequestPayload {
  id: string;
  initiator: NetworkInitiator;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: BodyPreview;
  /** The app never sees a response, as with sendBeacon: none follows. */
  oneWay?: true;
  /** What sendBeacon returned: false when the browser would not queue the data, as past 64 KiB. */
  queued?: boolean;
  /** A fetch with `keepalive`, which may go on after the page is gone. */
  keepalive?: true;
  /**
   * Seen only through a component's events, as an image React Native's native code loaded: no headers, no body, and
   * a status only when the error gave one.
   */
  observed?: 'events';
  /** Where in the app's code the request was made: a `code.site` of the session. */
  site?: number;
  /** What the browser loads it as; from pages read through Chrome. */
  resource?: NetworkResource;
  /** The browser's priority for it, as Chrome names it, e.g. `High`. */
  priority?: string;
  /** A server's: a request it was asked, rather than one it made. */
  incoming?: true;
  /** A server's: the incoming request it was answering when it made this one. */
  during?: string;
  /** An id both the page and its server know the request by, where the framework gives it one. */
  linkId?: string;
  /** Asked for with the cookies of another origin: fetch's `credentials: 'include'`, or an XHR's `withCredentials`. */
  credentials?: 'include';
  /** Capybara had the app make it; `of` is the recorded request it started from. */
  resent?: { of?: string };
}

/** What a server's framework said of a request once it was answered: what answered an incoming one, or the cache of one it made. */
export interface NetworkServerPayload {
  id: string;
  handler?: RequestHandler;
  /** Next.js's data cache: a `hit` never left the server. */
  cache?: { status: string; reason?: string };
}

/** One redirect a request went through before its last answer. */
export interface NetworkHop {
  url: string;
  method: string;
  status: number;
  statusText?: string;
  /** Where it sent the request next. */
  location?: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  /** Milliseconds from this hop's start to the next one's. */
  duration: number;
  cookies?: NetworkCookie[];
  setCookies?: NetworkSetCookie[];
}

/**
 * A mock rule changed what the app gets for a request. Sent once the rule applies, so a request it holds back says so
 * while it waits; `skipped` when it could not apply, with `why`.
 */
export interface NetworkMockPayload {
  /** The request's `network.request` id. */
  id: string;
  rule: string;
  action: MockAction | 'skipped';
  /** The rule as it was then (`ruleSummary`), as it may be changed or gone when this is read. */
  label: string;
  why?: string;
}

/** A redirect the browser followed, in order; the last answer is the request's `network.response`. */
export interface NetworkRedirectPayload {
  id: string;
  hop: NetworkHop;
}

/**
 * The preflight the browser sent before a request to another origin. A preflight the browser answered from its own
 * cache leaves no trace, so a request may have had one without this.
 */
export interface NetworkPreflightPayload {
  /** The request it was for. */
  id: string;
  status?: number;
  statusText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  duration: number;
  /** It got no answer, e.g. `net::ERR_CONNECTION_REFUSED`. */
  error?: string;
}

/** A cookie the browser sent with a request, or held back. */
export interface NetworkCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  /** Why it was not sent, as the browser names its reasons, e.g. `SameSiteStrict`; missing when it was sent. */
  blocked?: string[];
}

/** A `Set-Cookie` of a response, stored or refused. */
export interface NetworkSetCookie {
  line: string;
  name?: string;
  /** Why the browser refused it, e.g. `InvalidDomain`; missing when it was stored. */
  blocked?: string[];
}

/**
 * What the browser itself knows of a request and the page cannot: the headers that went over the wire and came back,
 * the cookies it sent or held back, the `Set-Cookie` it stored or refused. From pages read through Chrome; it comes
 * on its own, before or after the response. `hop` is the redirect it belongs to; without it, the last request.
 */
export interface NetworkExtraPayload {
  id: string;
  hop?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** The status the server sent: of an answer CORS kept from the page, or a 304 the browser answered from its cache. */
  status?: number;
  cookies?: NetworkCookie[];
  setCookies?: NetworkSetCookie[];
  /** The browser slowed it down as Capybara asked (`PerfConditions.network`). */
  throttled?: true;
}

/**
 * The part of a response body that arrived since the last one, for a body still coming in: a stream of events, a long
 * answer. Its `ts` is when the first byte of it came. The `network.response` that ends the request follows.
 */
export interface NetworkChunkPayload {
  id: string;
  text: string;
  /** Bytes it came in. */
  size: number;
  /** Bytes after these that the SDK left out, past what one part carries. */
  skipped?: number;
}

/** Why a response's body stopped before its end, after its headers came. */
export interface NetworkCut {
  reason: 'cancelled' | 'aborted' | 'failed';
  message?: string;
  /** Milliseconds from the start of the request. */
  after: number;
}

export interface NetworkResponsePayload {
  id: string;
  status: number;
  statusText?: string;
  headers: Record<string, string>;
  body?: BodyPreview;
  /** Milliseconds from request start to response headers; for an XHR, to its `loadend`. */
  duration: number;
  /** An XHR's milliseconds from start to response headers: its `loadend` runs after the app's own handlers did. */
  headersAt?: number;
  /**
   * The body is still arriving, and another `network.response` for the request follows with all of it. SDKs since
   * 0.10 send its parts as `network.chunk` and no `body` here; older ones sent what came so far each second.
   * Older viewers take the first one as the whole response until the next comes.
   */
  streaming?: true;
  /** The body stopped before its end; `body` holds what came. */
  cut?: NetworkCut;
  /** What the request turned out to be once its response came, as an image told by its content type. */
  initiator?: NetworkInitiator;
  /** The body loaded, as an image does, and its status is not known: `status` is 0. */
  loaded?: true;
}

/**
 * Why a request failed, as far as the app can tell. Browsers never tell a page why a request
 * failed, so `cross-origin` only says the cause is unknown there: usually CORS, otherwise the
 * server being unreachable. The Capybara server can find out with a `diagnose` request.
 */
export type NetworkFailureCause = 'offline' | 'mixed-content' | 'csp' | 'cross-origin';

export interface NetworkErrorPayload {
  id: string;
  message: string;
  duration: number;
  aborted?: boolean;
  timeout?: boolean;
  cause?: NetworkFailureCause;
  /** Cookies were sent cross-origin, which CORS allows only with Access-Control-Allow-Credentials. */
  credentials?: boolean;
  /** The HTTP status of an answer the app refused, as an image that got a 403. */
  status?: number;
  /** That answer's headers, when the app was given them. */
  headers?: Record<string, string>;
  /** Why CORS refused the answer, as Chrome names it, e.g. `MissingAllowOriginHeader`; from pages read through Chrome. */
  corsError?: string;
  /** What stopped it before it left, as Chrome names it, e.g. `csp`, `mixed-content`, `inspector`. */
  blockedReason?: string;
  /** Chrome's error, e.g. `net::ERR_CONNECTION_REFUSED`. */
  netError?: string;
}

/**
 * How long each step of a request took, in milliseconds, from the browser's Resource Timing or Chrome's DevTools
 * protocol. Steps the browser hides are missing: another origin's requests without `Timing-Allow-Origin` give no
 * connection steps, and requests answered from a cache none.
 */
export interface NetworkTimingPayload {
  id: string;
  /** Waiting in the browser before the request went out (queueing, stalled). */
  queued?: number;
  dns?: number;
  /** Connecting, TLS included. */
  connect?: number;
  tls?: number;
  /** Sending the request. */
  sent?: number;
  /** Request sent to first byte of the response: the server's time plus the round trip. */
  waiting?: number;
  download?: number;
  /** The browser hid the steps: another origin without `Timing-Allow-Origin`. Only the total is known. */
  hidden?: boolean;
  /** Milliseconds from the start to the last byte, as the browser measured it. */
  total?: number;
  /** e.g. `h2`, `http/1.1`. */
  protocol?: string;
  /** Answered from the browser's cache, or by a service worker. */
  cached?: boolean;
  /**
   * It went to the page's service worker first, and waited this long for that to be ready. When it is `cached` too,
   * `waiting` is the worker's own time rather than a server's, unless the worker left it to the browser's cache.
   */
  worker?: number;
}

/** A WebSocket the app created. Later `ws.*` events refer to it by `id`. */
export interface WebSocketConnectPayload {
  id: string;
  url: string;
  protocols?: string[];
  /** First seen after it was created, so earlier traffic was not captured. */
  existing?: boolean;
  /** Where in the app's code the socket was created: a `code.site` of the session. */
  site?: number;
}

export interface WebSocketOpenPayload {
  id: string;
  /** Subprotocol the server selected. */
  protocol?: string;
  extensions?: string;
  /** Milliseconds from creation (or first sight) to the handshake. */
  duration: number;
}

export interface WebSocketMessagePayload {
  id: string;
  direction: 'sent' | 'received';
  /** Text frames carry `text`; binary frames only their size. */
  data: BodyPreview;
}

export interface WebSocketErrorPayload {
  id: string;
  message: string;
}

export interface WebSocketClosePayload {
  id: string;
  code?: number;
  reason?: string;
  wasClean?: boolean;
  /** Milliseconds from creation (or first sight) to the close. */
  duration: number;
}

export type StorageOp = 'set' | 'remove' | 'clear' | 'merge' | 'unknown';

export interface StorageChangePayload {
  adapter: string;
  op: StorageOp;
  key?: string;
}

/** `riverpod`, `bloc` and `watch` (Listenables and streams the app watches) come from the Capybara package for Flutter. */
export type StateLibrary =
  | 'redux'
  | 'zustand'
  | 'xstate'
  | 'mobx'
  | 'valtio'
  | 'jotai'
  | 'tanstack-query'
  | 'swr'
  | 'context'
  | 'riverpod'
  | 'bloc'
  | 'watch'
  /** Stores another library, or the app, reports through the Redux DevTools extension's connect(). */
  | 'devtools';

/** Keys from the root of a store's state or an entry's data, e.g. `['todos', 0, 'title']`. */
export type StatePath = Array<string | number>;

/** Commands on one cache entry; each store lists the ones it supports in `ops`. */
export type StateEntryOp = 'refetch' | 'invalidate' | 'reset' | 'cancel' | 'remove' | 'revalidate' | 'clear';

/** A store the app registered. Sent again under the same `id` whenever this changes, e.g. once it is disposed. */
export interface StateStoreInfo {
  /** Stable for the session, e.g. "redux:1". */
  id: string;
  library: StateLibrary;
  label: string;
  /** How the SDK found the store. */
  via: 'shim' | 'enhancer' | 'connect' | 'subscribe' | 'client' | 'cache' | 'fiber' | 'module' | 'observer';
  /** False when changes come with a diff but no action name. */
  actions: boolean;
  /** Commands its entries support. Only stores with entries (TanStack Query, SWR) have any. */
  ops?: StateEntryOp[];
  /** React Context: the library the context belongs to, e.g. "react-redux", rather than the app. */
  vendor?: string;
  /** React Context: providers of the context mounted under this label, when there is more than one. */
  instances?: number;
  disposed?: boolean;
  note?: string;
}

/** `value` and `prev` are short previews; the `get` command reads the full value. */
export interface StateDiffOp {
  op: 'set' | 'add' | 'del';
  path: StatePath;
  value?: SerializedValue;
  prev?: SerializedValue;
}

export interface StateChangePayload {
  store: string;
  /** Counts up by one per `state.change` of the store, so a gap means some were missed. */
  rev: number;
  cause: 'init' | 'action' | 'set' | 'external';
  /** `payload` previews the rest of the action without `type`, e.g. `{payload, meta}` for Redux Toolkit. */
  action?: { type: string; payload?: SerializedValue };
  ops: StateDiffOp[];
  /** Number of ops before `ops` was cut, when it was. */
  opCount?: number;
  /** Changes folded into this one, by the rate limit or while the app was not connected. */
  skipped?: number;
}

/** A TanStack Query or SWR cache entry, without its data. */
export interface StateEntrySummary {
  /** Names the entry in the `entry` and `act` commands, e.g. a query hash. */
  key: string;
  label: string;
  kind: 'query' | 'infinite' | 'mutation' | 'swr' | 'swr-infinite' | 'swr-subscription';
  status: 'pending' | 'success' | 'error' | 'idle';
  fetching: boolean;
  paused?: boolean;
  stale?: boolean;
  invalidated?: boolean;
  active?: boolean;
  disabled?: boolean;
  observers?: number;
  updatedAt?: number;
  error?: string;
  /** Short description of the data, e.g. "Array(20)". */
  preview?: string;
}

export interface StateEntriesPayload {
  store: string;
  upserts: StateEntrySummary[];
  removed: string[];
  /** Forget every entry seen before. `upserts` may then hold only some; the `entries` command lists them all. */
  reset?: boolean;
}

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------
// Times named `start` are on the page's clock: milliseconds since `performance.timeOrigin`, which `perf.env` gives.

/** Who measured: the SDK in the app, or Capybara through Chrome's DevTools protocol, Metro or the Dart VM service. */
export type PerfSource = 'sdk' | 'chrome' | 'metro' | 'flutter';

export type PerfRating = 'good' | 'needs-improvement' | 'poor';

export type PerfMetricName = 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB';

/** As web-vitals names them; `soft-navigation` is a route change in a single-page app. */
export type PerfNavigationType =
  | 'navigate'
  | 'reload'
  | 'back-forward'
  | 'back-forward-cache'
  | 'prerender'
  | 'restore'
  | 'soft-navigation'
  /** An app's start, which its page times count from. */
  | 'startup';

/**
 * A place in the page's code: in a script as the dev server served it, which the server maps to its source file
 * (`locate`), or in a source file already, as React 18 records its elements. `line` and `column` are 1-based.
 */
export type CodePlace =
  | { url: string; line: number; column: number }
  /** `line` 0: only the file is known. `fn`: a function in it, whose place the server finds (`locate`), better than this one. */
  | { file: string; line: number; column: number; fn?: FunctionText };

/**
 * A function told by its text, without sending any: its length, and two rolling hashes of its UTF-16 units (each the last
 * times 31, or 131, plus the next, modulo 2^32). `scripts` are the page's own it can be in, as the dev server served them.
 */
export interface FunctionText {
  scripts: string[];
  length: number;
  hash: [number, number];
}

/** An element someone interacted with, or one that moved. For an interaction, the control around what was hit. */
export interface PerfTarget {
  /** Precise enough to find it again, e.g. `section.lab > button:nth-of-type(2)`. */
  selector: string;
  /** Its text, shortened. */
  text?: string;
  /** The component of the app's own code that `source` is in; from development builds of React, Vue, Svelte and Angular. */
  component?: string;
  /** The event handler the interaction ran, e.g. `onSave`; left out when it is a package's own. */
  handler?: string;
  /**
   * Where to look in the app's own code: where it gave the element its handler, or, when the handler is a package's
   * or there is none, where it renders the element. From development builds of React.
   */
  source?: CodePlace;
}

/** Network presets as DevTools has them, by their numbers whatever a browser calls them (`PERF_NETWORK_PRESETS`). */
export type PerfNetworkPreset = 'fast-4g' | 'slow-4g' | '3g' | 'offline';

/** What Chrome draws over the page: repainted areas, areas that shifted, and a frame rate meter. */
export type PerfOverlay = 'paint' | 'layout-shifts' | 'fps';

export type PerfControlName = 'cpu' | 'network' | 'cache' | 'overlays' | 'monitor' | 'trace' | 'profile' | 'heap' | 'coverage';

/**
 * How Capybara slowed a page down through the DevTools protocol, from `since` (epoch ms) on. Nothing set is the page
 * at full speed again.
 */
export interface PerfConditions {
  /** How many times slower the page's CPU runs. */
  cpu?: number;
  /** A `PerfNetworkPreset`; older servers wrote a name. */
  network?: string;
  cacheDisabled?: boolean;
  /** Change no number. */
  overlays?: PerfOverlay[];
  since: number;
}

/** What a session can measure, and under which conditions. The latest of each source is kept through `clear`. */
export interface PerfFramework {
  name: 'vue' | 'svelte' | 'angular';
  version?: string;
  /** It says how long components take to render; `note` says why not. */
  renders: boolean;
  note?: string;
}

export interface PerfEnvPayload {
  source: PerfSource;
  /** Development builds are several times slower; their numbers are for comparing before and after a change. */
  build?: 'development' | 'production';
  /** `performance.timeOrigin` (epoch ms): a page time plus it is a wall-clock time. */
  timeOrigin?: number;
  /** Entry types the runtime reports, e.g. `long-animation-frame`. A missing one explains an empty list. */
  entryTypes?: string[];
  /** Only development builds of React report render times. */
  react?: { version?: string; profiling: boolean };
  /** The page's other frameworks that Capybara reads. */
  frameworks?: PerfFramework[];
  /** Why part of the measuring stopped, e.g. React internals it could not read. */
  notes?: string[];
  /** The page was not in view when it began loading: browsers time no paint for it, so it has no LCP and no FCP. */
  background?: true;
  /** CPU and network conditions Capybara applied through the DevTools protocol, and since when (epoch ms). */
  conditions?: PerfConditions;
  /** The conditions before `conditions` in this session, oldest first, each until the next one's `since`. */
  earlier?: PerfConditions[];
  /**
   * What Capybara can change and watch in this page through `t: 'perf'`. A browser that lacks one leaves it out, and
   * `notes` says so.
   */
  controls?: PerfControlName[];
  /**
   * Sampling the page's call stacks: `blocked` when the browser has it but the page was served without the
   * `Document-Policy: js-profiling` header, `unsupported` when the browser has none. `interval` is in ms.
   */
  profiler?: { state: 'on' | 'paused' | 'blocked' | 'unsupported' | 'off'; interval?: number };
  /** Frames a second the display shows, which a Flutter frame's budget is of. */
  refreshRate?: number;
}

/** How an app got to its first screen, in ms from the start of its native side, or of its JavaScript where that is not known. */
export interface PerfStartup {
  /** Its JavaScript began to run; 0 when nothing says when the native side started. */
  bundle: number;
  /** All of it had run once: its modules, up to registering the app. */
  ran?: number;
  /** React's first commit. */
  render?: number;
}

/**
 * A page load, a restore from the back/forward cache, a route change, or an app's start. Entries on the page's clock belong to the
 * latest navigation that started before them.
 */
export interface PerfNavigationPayload {
  /** web-vitals' `navigationId`, which metrics refer to. */
  id: number;
  type: PerfNavigationType;
  url: string;
  start: number;
  /** Page loads only: when each step ended, in ms from the navigation start, from Navigation Timing. */
  timing?: {
    requestStart?: number;
    /** The first byte (TTFB). */
    responseStart?: number;
    responseEnd?: number;
    domInteractive?: number;
    domContentLoaded?: number;
    load?: number;
    dns?: number;
    connect?: number;
    tls?: number;
    /** Redirects before the page's own request, when they stayed on its origin. */
    redirect?: number;
    transferSize?: number;
    protocol?: string;
  };
  /**
   * A back/forward navigation the browser did not restore from its back/forward cache, and why, as it says
   * (`notRestoredReasons`, Chrome): e.g. `unload-listener`, `response-cache-control-no-store`.
   */
  notRestored?: string[];
  /** The server's id of the document's request, where its Capybara SDK gave one. */
  serverId?: string;
  /** `startup` only. */
  startup?: PerfStartup;
}

/** The LCP element as the page had it when the browser named it. Sizes are [width, height]. */
export interface PerfLcpElement {
  /** `img`, `image`, `video`, or another tag: text, or a CSS background image. */
  tag: string;
  /** `loading="lazy"`: the browser asks for the image only once layout shows it in view. */
  lazy?: true;
  /** `fetchpriority`, when set. */
  priority?: 'high' | 'low';
  /** A `<link rel="preload" as="image">` asks for the same file. */
  preloaded?: true;
  /** No width and height, nor an aspect ratio, given: it takes its room only once it has loaded. */
  sized?: false;
  /** The image file's own pixels. */
  natural?: [number, number];
  /** CSS pixels it is painted at, from the area the browser painted. */
  shown?: [number, number];
  /** A CSS background image, which the browser finds only after the styles that set it. */
  background?: true;
}

interface PerfMetricBase {
  /** Milliseconds; CLS has no unit. */
  value: number;
  rating: PerfRating;
  /** web-vitals' id: one per metric and navigation. */
  id: string;
  /** The `PerfNavigationPayload.id` the value is for. */
  navigation: number;
}

/** The interaction INP points at. Script fields describe where the browser called into JavaScript, not where time went. */
export interface PerfInpAttribution {
  target?: string;
  type?: 'pointer' | 'keyboard';
  /** Page time of the interaction. */
  time?: number;
  inputDelay: number;
  processing: number;
  presentation: number;
  loadState?: string;
  longestScript?: { invoker?: string; url?: string; fn?: string; char?: number; duration: number; subpart?: string };
  scriptTime?: number;
  layoutTime?: number;
  paintTime?: number;
}

export type PerfMetricPayload =
  | (PerfMetricBase & {
      name: 'LCP';
      attribution?: {
        target?: string;
        /** The component of the app's own code that renders the element, and where; from development builds of React. */
        component?: string;
        source?: CodePlace;
        url?: string;
        element?: PerfLcpElement;
        ttfb: number;
        loadDelay: number;
        loadDuration: number;
        renderDelay: number;
      };
    })
  | (PerfMetricBase & { name: 'INP'; attribution?: PerfInpAttribution })
  | (PerfMetricBase & { name: 'CLS'; attribution?: { target?: string; time?: number; value?: number; loadState?: string } })
  | (PerfMetricBase & { name: 'FCP'; attribution?: { ttfb: number; toFcp: number; loadState?: string } })
  | (PerfMetricBase & {
      name: 'TTFB';
      attribution?: { waiting: number; cache: number; dns: number; connection: number; request: number };
    });

/** One user interaction (a tap, click or key press), all its events taken together, as INP measures it. */
export interface PerfInteractionPayload {
  /** Event Timing's `interactionId`, unique within the page. */
  id: number;
  /** The event that names it, e.g. `click`, `keydown`; `press` and `key` in React Native. */
  type: string;
  target?: PerfTarget;
  start: number;
  /** To the next paint; the browser rounds it to 8 ms and reports none under 16 ms. In React Native, to the native views being mounted. */
  duration: number;
  inputDelay: number;
  processing: number;
  presentation: number;
  /** Interactions dropped by the rate limit since the previous one sent. */
  skipped?: number;
}

/**
 * Each click, tap or key press, however quick, with what was pressed: the browser times none under 16 ms, and a
 * baseline still has to know that an interaction was done again after a fix made it that fast.
 */
export interface PerfPressesPayload {
  presses: Array<{ type: string; start: number; target?: PerfTarget }>;
  skipped?: number;
}

/** x, y, width, height in CSS pixels. */
export type PerfRect = [number, number, number, number];

/**
 * What likely moved the page: the browser tells what moved, not what pushed it. Found in the page as the shift came:
 * media given no size that finished loading just before, above what moved, by about its own height; a web font
 * that finished just before; an animation of a property that changes layout.
 */
export interface PerfShiftCause {
  kind: 'image' | 'iframe' | 'video' | 'font' | 'animation';
  /** The media element, or the animated one. */
  target?: PerfTarget;
  /** The media's or the font's file. */
  url?: string;
  family?: string;
  /** The animated property, e.g. `height`. */
  property?: string;
}

export interface PerfShiftPayload {
  start: number;
  value: number;
  /** Within 500 ms of input, so it does not count toward CLS. */
  hadRecentInput: boolean;
  sources: Array<{ target?: PerfTarget; from?: PerfRect; to?: PerfRect }>;
  causes?: PerfShiftCause[];
  /**
   * Shifts of one run taken together, frame after frame moving the same elements, as an animation does: `value` is
   * their sum, `start` the first one's, `duration` from it to the last, and `to` where the last one left them.
   */
  count?: number;
  duration?: number;
  skipped?: number;
}

/** Where the browser called into JavaScript during a long frame. */
export interface PerfScript {
  /** e.g. `DIV#root.onclick`, `TimerHandler:setTimeout`, `Response.json.then`. */
  invoker: string;
  invokerType: string;
  url?: string;
  /** The function called, when the browser could tell. */
  fn?: string;
  /** UTF-16 offset of that function in the script as served; the server maps it to a source file (`locate`). */
  char?: number;
  start: number;
  duration: number;
  forcedLayout?: number;
  pause?: number;
}

/**
 * What kept the app from responding or from drawing on time: a long animation frame on the web, a long task of React
 * Native's JavaScript thread, a Flutter frame that took longer than the display gives it.
 */
export type PerfFramePayload =
  | {
      type: 'loaf';
      start: number;
      duration: number;
      /** The part beyond 50 ms of each long task in it, render included. */
      blocking: number;
      renderStart?: number;
      styleStart?: number;
      scripts: PerfScript[];
      skipped?: number;
    }
  | { type: 'longtask'; start: number; duration: number; skipped?: number }
  | {
      type: 'flutter';
      start: number;
      /** From the display's signal to the frame being drawn. */
      duration: number;
      /** What Dart took to build it, on the UI thread. */
      build: number;
      /** What the engine took to draw it, on the raster thread. */
      raster: number;
      /** What one frame may take at the display's refresh rate; build and raster each have that long. */
      budget: number;
      number?: number;
      skipped?: number;
    };

/** Something a worker did in one go for 50 ms or more, timed by the SDK: browsers report no long tasks there. */
export interface PerfTaskPayload {
  start: number;
  duration: number;
  /** What ran it. */
  cause: 'message' | 'timer';
  /** The function's name. */
  handler?: string;
}

/** A worker of the page, which connects on its own and adds to the page's session. */
export interface ThreadInfo {
  id: string;
  /** What `new Worker(url, { name })` called it, else its script's file name. */
  name: string;
  url: string;
}

/** A resource the page loaded, from Resource Timing. Step times are missing when the server did not allow them. */
export interface PerfResource {
  url: string;
  /** `initiatorType`: script, link, img, css, fetch, xmlhttprequest, other… */
  type: string;
  start: number;
  duration: number;
  dns?: number;
  connect?: number;
  tls?: number;
  /** Request sent to first byte. */
  waiting?: number;
  download?: number;
  /** Bytes over the network; 0 when it came from a cache. */
  transfer?: number;
  /** Decoded size in bytes. */
  size?: number;
  protocol?: string;
  status?: number;
  renderBlocking?: boolean;
  /** `Content-Encoding` as the browser got it (`contentEncoding`, Chrome), e.g. `br`, `gzip`; empty when none. */
  encoding?: string;
  /** Where the browser took it from besides the network (`deliveryType`), e.g. `cache`. */
  delivery?: string;
  /** As `NetworkTimingPayload.worker`. */
  worker?: number;
  /** A module of the dev server (Vite, Next.js), which the UI can hide. */
  dev?: boolean;
}

/** An image of the page worth a word: larger than it is shown, out of view and not lazy, or given no size. */
export interface PerfPageImage {
  target?: PerfTarget;
  url: string;
  /** The file's own pixels, [width, height]. */
  natural: [number, number];
  /** CSS pixels it is shown at. */
  shown: [number, number];
  lazy?: true;
  /** Far below the first screen, or beside it. */
  offscreen?: true;
  /** It has `srcset` or a `<picture>`: the browser picked the file, so its size says less. */
  responsive?: true;
  sized?: false;
}

export interface PerfPageFont {
  family: string;
  /** `font-display`: `auto` and `block` hide text until the font is in, `swap` shows a fallback first. */
  display: string;
  status: string;
}

/** What the page is made of, read once after it loaded and when a viewer asks again (`inspect`). */
export interface PerfPagePayload {
  /** The `PerfNavigationPayload.id` it is about. */
  navigation: number;
  dpr: number;
  /** The `<meta name="viewport">` content; null when the page has none. */
  viewport: string | null;
  /** A touch screen, where the viewport tag decides how the page is laid out and pressed. */
  touch?: true;
  /** Elements in the document. */
  elements: number;
  images?: PerfPageImage[];
  fonts?: PerfPageFont[];
  /** It stopped at its time budget or at the images it reads: the lists are of the part read. */
  partial?: true;
}

export interface PerfResourcesPayload {
  entries: PerfResource[];
  skipped?: number;
}

export interface PerfTimingPayload {
  kind: 'mark' | 'measure';
  name: string;
  start: number;
  duration?: number;
  detail?: SerializedValue;
  skipped?: number;
}

/** Time a component took in one commit; `self` leaves out child components, not the DOM elements it renders. */
export interface PerfComponentTime {
  name: string;
  self: number;
  total: number;
  /** Instances that rendered, e.g. one per row of a list. */
  count: number;
  /** How many of them mounted rather than updated. */
  mounts?: number;
  /** Why its updates rendered, from React's development build. */
  why?: PerfRenderWhy;
}

export interface PerfCommit {
  /** What rendered it; React when it does not say. */
  framework?: PerfFramework['name'];
  start: number;
  /** How long it took to render what changed at once: React's commit, Vue's flush, Angular's change detection. */
  duration: number;
  /** The slowest ones, by `self`. */
  components: PerfComponentTime[];
  /** The walk of a large tree stopped early, so components further down are missing. */
  truncated?: boolean;
}

export interface PerfRenderPayload {
  commits: PerfCommit[];
  skipped?: number;
}

/** A function of a sampled call stack, and where it is defined in the script as served (1-based). */
export interface PerfProfileFrame {
  name: string;
  /** Index into `resources`; none for the browser's own functions. */
  resource?: number;
  line?: number;
  column?: number;
  /** The package it is of, where the script does not say: an app's whole JavaScript is one bundle. */
  package?: string;
}

/**
 * Call stacks the page sampled while it was slow (a slow interaction, a long frame), with the browser's JS
 * Self-Profiling API. `times` are ms after `start` (page time), one per sample; `stackOf` is each sample's stack, -1
 * when no JavaScript ran.
 */
export interface PerfProfilePayload {
  start: number;
  end: number;
  /** Ms between samples, as the browser took them. */
  interval: number;
  /** Script URLs, which frames refer to. */
  resources: string[];
  frames: PerfProfileFrame[];
  /** Each frame of a stack with the one that called it, as indexes into this list. */
  stacks: Array<{ frame: number; parent?: number }>;
  times: number[];
  stackOf: number[];
  /** Samples were cut at the limit. */
  truncated?: true;
  /** Profiles dropped by the rate limit since the previous one sent. */
  skipped?: number;
}

/** Numbers sampled while someone watches, e.g. `jsHeap` in bytes, `domNodes`, `fps`. Not kept with the other events. */
export interface PerfSamplesPayload {
  source: 'page' | 'chrome' | 'hermes' | 'flutter';
  /** `t` is epoch ms. */
  samples: Array<{ t: number; values: Record<string, number> }>;
}

/** An EventSource the app created. Later `sse.*` events refer to it by `id`. */
export interface SseConnectPayload {
  id: string;
  url: string;
  withCredentials?: boolean;
  /** Where in the app's code the EventSource was created: a `code.site` of the session. */
  site?: number;
}

/**
 * A place in the app's code that logs or makes requests, sent once, before the first event that names it by `id`.
 * `stack` is as the engine wrote it, from the app's call down, without the SDK's own frames.
 */
export interface CodeSitePayload {
  id: number;
  stack: string;
}

/** One frame of a call site, mapped to its source file where a source map or Metro could. */
export interface SiteFrame {
  /** The function, without the `async ` an engine writes before a frame it resumed in after an `await`. */
  name?: string;
  /** The source file as people read it (`src/App.tsx`), or the script's URL when nothing mapped it. */
  file: string;
  line: number;
  /** 1-based. */
  column: number;
  /** The app's own code: not the SDK's, a package's, one its source map or Metro hides, nor one the app skips. */
  app: boolean;
  /** Resumed after an `await`: the engine keeps such frames, though the call that awaited is no longer running. */
  async?: true;
  /** The npm package the frame's file is of, for frames that are not the app's. */
  package?: string;
  /** Not mapped: `file`, `line` and `column` are the script's own. */
  raw?: true;
}

/**
 * What the server made of a `code.site`, added to the session's events once it is mapped (or given up on). `at` is
 * the frame that names the place: the first of the app's own. Without one, `via` names the package the top frame is
 * of, as a request a library sent from its own code.
 */
export interface CodeSiteMappedPayload {
  id: number;
  at?: SiteFrame;
  via?: string;
  /** From the app's call down, the SDK's frames left out; trimmed past the first few frames of the app. */
  frames: SiteFrame[];
}

export interface SseOpenPayload {
  id: string;
  /** Milliseconds from creation, or from the last error when it connected again. */
  duration: number;
}

/** Events the app's listeners were given, as the browser parsed them: named events only when the app listens to them. */
export interface SseEventsPayload {
  id: string;
  events: Array<{ event: string; data: string; lastEventId: string; at: number }>;
  /** Events left out, past what one part carries. */
  skipped?: number;
}

export interface SseErrorPayload {
  id: string;
  /** 0: the browser will connect again; 2: it gave up, as on a status other than 200 or a wrong content type. */
  readyState: number;
}

export interface SseClosePayload {
  id: string;
}

export interface EventPayloads {
  log: LogPayload;
  'network.request': NetworkRequestPayload;
  'network.response': NetworkResponsePayload;
  'network.error': NetworkErrorPayload;
  /** Kept apart from logs and requests by the server, with WebSocket messages, so a busy stream cannot push them out. */
  'network.chunk': NetworkChunkPayload;
  /** Often after the request's last `network.response`: the browser reports timing once the body is in. */
  'network.timing': NetworkTimingPayload;
  /** From pages read through Chrome, as are the two that follow. */
  'network.redirect': NetworkRedirectPayload;
  'network.preflight': NetworkPreflightPayload;
  'network.extra': NetworkExtraPayload;
  'network.mock': NetworkMockPayload;
  'network.server': NetworkServerPayload;
  'ws.connect': WebSocketConnectPayload;
  'ws.open': WebSocketOpenPayload;
  'ws.message': WebSocketMessagePayload;
  'ws.error': WebSocketErrorPayload;
  'ws.close': WebSocketClosePayload;
  'sse.connect': SseConnectPayload;
  'sse.open': SseOpenPayload;
  'sse.events': SseEventsPayload;
  'sse.error': SseErrorPayload;
  'sse.close': SseClosePayload;
  /** Kept by the server apart from the other events, through `clear` too: later events name them. */
  'code.site': CodeSitePayload;
  /** Added by the server, never sent by an app. */
  'code.site.mapped': CodeSiteMappedPayload;
  'storage.change': StorageChangePayload;
  /** The server keeps the latest one of each store in the history, through `clear` too. */
  'state.store': { store: StateStoreInfo };
  'state.change': StateChangePayload;
  'state.entries': StateEntriesPayload;
  /**
   * The server keeps `perf.*` apart from the other events, so a busy page cannot push out logs and requests. The
   * latest `perf.env` of each source, `perf.navigation` of each navigation and `perf.metric` of each navigation and
   * metric stay through `clear`; `perf.samples` are kept apart again, and fewer.
   */
  'perf.env': PerfEnvPayload;
  'perf.navigation': PerfNavigationPayload;
  'perf.metric': PerfMetricPayload;
  'perf.interaction': PerfInteractionPayload;
  'perf.shift': PerfShiftPayload;
  'perf.frame': PerfFramePayload;
  'perf.resources': PerfResourcesPayload;
  'perf.timing': PerfTimingPayload;
  'perf.render': PerfRenderPayload;
  'perf.samples': PerfSamplesPayload;
  'perf.profile': PerfProfilePayload;
  'perf.page': PerfPagePayload;
  'perf.presses': PerfPressesPayload;
  'perf.task': PerfTaskPayload;
  'perf.recording': PerfRecordingPayload;
  /** Added by the server as a worker joins its page's session, and as it ends. */
  'thread.start': ThreadInfo;
  'thread.end': { id: string };
}

export type EventKind = keyof EventPayloads;

export type CapybaraEvent = {
  [K in EventKind]: {
    seq: number;
    ts: number;
    /**
     * The page's `performance.now()` at `ts`, on `perf.*` events: page times are dated by it. `timeOrigin` alone does
     * not do, as browsers stop that clock while the computer sleeps.
     */
    mono?: number;
    /** What ran it, when that is a worker of the page rather than the page: the `id` of its `thread.start`. */
    thread?: string;
    kind: K;
    payload: EventPayloads[K];
  };
}[EventKind];

export type EventOf<K extends EventKind> = Extract<CapybaraEvent, { kind: K }>;

// ---------------------------------------------------------------------------
// Storage commands
// ---------------------------------------------------------------------------

export interface StorageAdapterInfo {
  id: string;
  label: string;
  /** Values cannot be set. */
  readOnly: boolean;
  canClear: boolean;
  note?: string;
  /** Every value is a secret, as in a keychain, so `capybara mcp` hides them all. Missing from the JS SDKs. */
  secret?: boolean;
  /** The heading it is listed under with the stores of the same group, as `IndexedDB · shop-db` for its object stores. */
  group?: string;
  /** Columns for each entry's `meta`, shown after its key. */
  columns?: Array<{ id: string; label: string }>;
  /** The whole store can be deleted (`drop`), as a database or a cache: the label of that action and what it does. */
  drop?: { label: string; warning: string };
  /** Entries come a page at a time: `entries` takes `after` and `limit`, and says where the next page starts. */
  paged?: true;
  /** `false` when no entry can be added from the viewer, though values may be edited (IndexedDB keys have types). */
  canAdd?: boolean;
  /** Entries can be removed though values cannot be set, as from a cache. */
  removable?: true;
  /** What removing an entry does where it is more than deleting a key, as unregistering a service worker. */
  removeAction?: { label: string; warning: string };
  /** The value's preview is a column of its own, before `columns`, as a cookie's. */
  valueColumn?: true;
  /** Attributes of each entry, from its `meta`, that a viewer sets beside its value (`set` with `meta`), as a cookie's SameSite. */
  fields?: StorageField[];
  /** Read again this often (ms) while a viewer shows it: what changes it cannot be told of, as cookies a page's scripts write. */
  refresh?: number;
  /**
   * The plugin that answers this store's commands when not `storage`: `browser` for what Capybara's Chrome reads beside a
   * page's SDK, as cookies HttpOnly ones included. Set by `mergeAdapters` on the viewer's side.
   */
  plugin?: string;
}

/** An attribute of a store's entries that a viewer sets: text, a switch, or one of `choices` (`''` for none). */
export interface StorageField {
  id: string;
  label: string;
  type: 'text' | 'boolean' | 'choice';
  choices?: string[];
  /** Shown, not set, as a cookie's partition. */
  readOnly?: true;
  /** What it means, as `The page's scripts cannot read it` for HttpOnly. */
  hint?: string;
}

export interface StorageEntry {
  /** What commands name the entry by. An IndexedDB key is encoded with its type (`n:42`), and `keyLabel` reads it. */
  key: string;
  value: string | null;
  /** Size of the full value in bytes. */
  size: number;
  truncated: boolean;
  /** How the key reads, where `key` encodes a typed one. */
  keyLabel?: string;
  /** Values for the adapter's `columns`. */
  meta?: Record<string, string | number | boolean>;
  /** This value cannot be set, though others of the store can, as one that JSON would change. */
  readOnly?: true;
  /** `capybara mcp` hides this value. */
  secret?: true;
  /**
   * `value` is the JSON of a `SerializedValue`: what is stored holds more than JSON can (a Date, a Map, a Blob), so it
   * is shown, not edited.
   */
  serialized?: true;
}

export interface StorageEntries {
  entries: StorageEntry[];
  /** Total number of keys; `entries` may be capped. */
  total: number;
  /** Where the next page starts, to pass as `after`; missing on the last page. */
  next?: string;
}

/** `plugin: 'storage'` commands, keyed by method. */
export interface StorageCommands {
  list: { params: undefined; result: StorageAdapterInfo[] };
  /** `after` and `limit` page through a `paged` store; others cap the listing at `MAX_STORAGE_KEYS`. */
  entries: { params: { adapter: string; after?: string; limit?: number }; result: StorageEntries };
  get: { params: { adapter: string; key: string }; result: StorageEntry | null };
  /** `meta`: values for the store's `fields`. A change that gives the entry another key, as a cookie's new path, answers it. */
  set: { params: { adapter: string; key: string; value: string; meta?: Record<string, string | boolean> }; result: null | { key: string } };
  remove: { params: { adapter: string; key: string }; result: null };
  clear: { params: { adapter: string }; result: null };
  /** Deletes the whole store, for one that says it can (`drop`). Missing from older SDKs. */
  drop: { params: { adapter: string }; result: null };
}

// ---------------------------------------------------------------------------
// State commands
// ---------------------------------------------------------------------------

/**
 * `plugin: 'state'` commands, keyed by method. Events only say what changed; current values are read here,
 * by path. A `truncated` value was cut to fit: read a deeper `path` for the rest.
 */
export interface StateCommands {
  stores: { params: undefined; result: StateStoreInfo[] };
  /** `rev` is the latest recorded change; `pending` means the store has changed since. */
  get: {
    params: { store: string; path?: StatePath };
    result: { rev: number; pending: boolean; value: SerializedValue; truncated: boolean };
  };
  /** `total` counts every entry; `entries` may be capped. */
  entries: { params: { store: string }; result: { entries: StateEntrySummary[]; total: number } };
  entry: {
    params: { store: string; key: string; path?: StatePath };
    result: { summary: StateEntrySummary; data: SerializedValue; truncated: boolean } | null;
  };
  /** `done: false` comes with a `note` saying why, e.g. no mounted hook to revalidate. */
  act: { params: { store: string; key: string; op: StateEntryOp }; result: { done: boolean; note?: string } };
}

// ---------------------------------------------------------------------------
// Performance commands
// ---------------------------------------------------------------------------

/** `plugin: 'performance'` commands, keyed by method. */
export interface PerformanceCommands {
  status: { params: undefined; result: { env: PerfEnvPayload; monitoring: boolean } };
  /**
   * Sample `perf.samples` until `ttl` ms from now, at most 60 s. The app cannot tell who is watching, so a viewer
   * that wants more asks again before it runs out.
   */
  monitor: { params: { ttl: number }; result: { until: number } };
  /** Outline the element in the page for a moment. */
  highlight: { params: { selector: string }; result: { found: boolean } };
  /** Read what the page is made of again (`perf.page`), as after it loaded; at most once every 10 s. */
  inspect: { params: undefined; result: { sent: boolean } };
  /** Stop sampling call stacks while `hold` is true, e.g. while the DevTools protocol records a trace of the page. */
  profile: { params: { hold: boolean }; result: { state: NonNullable<PerfEnvPayload['profiler']>['state'] } };
}

// ---------------------------------------------------------------------------
// App commands
// ---------------------------------------------------------------------------

/**
 * `plugin: 'app'` commands, keyed by method. SDKs that can run them list `app` in `SessionInfo.plugins`; older ones
 * and apps read without an SDK cannot.
 */
export interface AppCommands {
  /** Reload the page or the app's JavaScript, as its reload does, just after answering. It comes back as a new session. */
  reload: { params: undefined; result: { reloading: true } };
}

/**
 * `plugin: 'browser'` commands: what Capybara's Chrome reads of a page beside its SDK, as the page's cookies, HttpOnly
 * ones included. The same commands as `storage`; `mergeAdapters` puts its stores among the app's.
 */
export type BrowserCommands = StorageCommands;

/** `plugin: 'network'` commands, keyed by method: pages read through Chrome. */
export interface NetworkCommands {
  /** The body of a response left unread (`BodyPreview.lazy`), while the browser still keeps it. */
  body: { params: { id: string }; result: BodyPreview };
}

/** A place in a script as the dev server served it: a UTF-16 `offset`, or a 1-based `line` and `column`. */
export type ScriptPosition = { url: string; offset: number } | { url: string; line: number; column: number } | FunctionText;

/** `line` and `column` are 1-based. */
export interface SourcePosition {
  file: string;
  line: number;
  column: number;
  name?: string;
  /** A production build put the function into its caller: the place is where the caller calls it. */
  inlined?: boolean;
  /** The npm package the file is of, when its path does not say: one linked in from elsewhere, as in a monorepo. */
  package?: string;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type CommandResult =
  | { t: 'result'; id: string; ok: true; result?: unknown }
  | { t: 'result'; id: string; ok: false; error: string };

export type ClientToServer =
  /**
   * `join`: a worker adds to the session of the page that made it. `shift` is how many ms after the page's clock its own
   * began. `session` is its own, for when that page is not known here, and for servers that do not know `join`.
   */
  | { t: 'hello'; protocol: number; session: SessionInfo; join?: { sessionId: string; thread: ThreadInfo; shift: number } }
  | { t: 'events'; events: CapybaraEvent[] }
  | CommandResult;

export type ServerToClient =
  /** `lastSeq` is the newest event the server already has for this session. */
  | { t: 'welcome'; lastSeq: number }
  /** `local`: the viewer that asked runs on the server's computer, which Capybara's Chrome bridge requires to change cookies. */
  | { t: 'command'; id: string; plugin: string; method: string; params?: unknown; local?: true }
  /** The app's mock rules, after `welcome` and whenever they change; for SDKs with the plugin `mock`. */
  | ({ t: 'mocks' } & MockBook)
  | { t: 'reject'; reason: string };

export interface SessionMeta {
  info: SessionInfo;
  connected: boolean;
  lastSeen: number;
  eventCount: number;
  /** Where the app connects from when that is not this computer, such as a phone; any device on the network can connect. */
  address?: string;
  /**
   * Its source files open in the editor, for a viewer that may open files (`ServerInfo.edit`): a web page served from
   * this computer, whose dev server opens them. Missing from older servers.
   */
  editable?: boolean;
  /** Workers of the page that are connected now. */
  workers?: number;
  /** What sources that joined the session say of it, as what Capybara's Chrome bridge does not record of a page. */
  notes?: string[];
}

export interface ServerInfo {
  version: string;
  port: number;
  /** Where phones on the network reach the server: its non-internal IPv4 addresses, none when it listens on loopback. */
  addresses: string[];
  /** Other devices may open the UI at those addresses (`--remote-ui`). Missing from older servers. */
  remoteUi?: boolean;
  /** Newest versions on npm, once the server has looked them up. Missing when the check is off or failed. */
  latest?: LatestVersions;
  /**
   * What the person at this computer should know, oldest first: a device was refused the UI, an app cannot be read
   * through Metro. The CLI also prints them; the desktop app has nowhere else to show them. Missing from older servers.
   */
  hints?: string[];
  /**
   * The server reads Flutter apps through the Dart VM service. `attach` says this viewer may give it the VM service
   * address of an app it did not find itself: only viewers on this computer may. Missing from older servers and with
   * `--no-flutter`.
   */
  flutter?: { attach: boolean };
  /**
   * This viewer may stop the server, as `capybara stop` does: only viewers on this computer may, and not when the server
   * runs in the desktop app, which is quit from its menu. Missing from older servers.
   */
  stop?: boolean;
  /**
   * The server runs in the background (`--background`), and writes what it prints to this file. Only viewers on this
   * computer are told, e.g. a second `npx capybara-devtools`, so it can say where the first one runs.
   */
  log?: string;
  /** This viewer may have source files opened in the editor (`edit`): only viewers on this computer may. Missing from older servers. */
  edit?: boolean;
  /** This viewer may have pages and apps recorded: only viewers on this computer may. */
  record?: boolean;
  /** This viewer may run Lighthouse on a page: one on this computer, which has a browser for it. */
  lighthouse?: boolean;
  /**
   * What `clear` clears on its own. Missing from servers before 0.10, which clear `state` and `perf` on their own
   * and everything for any other scope.
   */
  clear?: ClearScope[];
  /**
   * The server reads pages through a Chrome it opens with a profile of its own (`chrome` messages). Only viewers on
   * this computer are told, as only they may use it. Missing from older servers and with `--no-chrome`.
   */
  chrome?: ChromeStatus;
  /**
   * The server keeps mock rules, and this viewer may change them: only viewers on this computer may, the others read
   * them (`mocks`). Missing from older servers.
   */
  mock?: boolean;
}

/** The Chrome Capybara reads pages through, as `ServerInfo.chrome` tells a viewer on this computer. */
export interface ChromeStatus {
  /** Capybara's own Chrome: `idle` until a page is opened in it, `starting` while it starts, `open` while it runs. */
  state: 'idle' | 'starting' | 'open';
  /** The browsers read now: Capybara's own, one given with `--chrome-endpoint`, or one on an Android device. */
  browsers: ChromeBrowserStatus[];
  /** adb was found, so Android devices can be listed (`devices`). */
  android?: boolean;
}

export interface ChromeBrowserStatus {
  id: string;
  kind: 'own' | 'endpoint' | 'android';
  /** E.g. `Chrome 158`, or `WebView 158 · com.example.app` on Android. */
  name: string;
  /** The Android device, by its model. */
  device?: string;
  /** Tabs it reads now. */
  tabs: number;
}

/** A tab of a browser Capybara reads, as `chrome` `tabs` lists them. */
export interface ChromeTab {
  /** `ChromeBrowserStatus.id` of its browser. */
  browser: string;
  targetId: string;
  url: string;
  title: string;
  /** Capybara reads it already. */
  watched: boolean;
}

/** A browser or an app's WebView that can be debugged on an Android device, as `chrome` `devices` lists them. */
export interface AndroidTarget {
  serial: string;
  /** The device's model. */
  device: string;
  /** Its DevTools socket on the device, to give back to `android`. */
  socket: string;
  /** `Chrome`, or `WebView` and the app's package. */
  name: string;
}

/**
 * What a viewer on this computer asks of the Chrome Capybara reads pages through. `open` opens a page in a new tab of
 * Capybara's Chrome, starting it first; `tabs` lists the tabs of the browsers it reads (`ChromeTab[]`) and `watch`
 * starts reading one; `close` closes Capybara's Chrome; `devices` lists what can be read on Android devices
 * (`AndroidTarget[]`) and `android` starts reading one. A page read through Chrome reloads through `app.reload`.
 */
export type ChromeAction =
  | { kind: 'open'; url: string }
  | { kind: 'tabs' }
  | { kind: 'watch'; browser: string; targetId: string }
  | { kind: 'close' }
  | { kind: 'devices' }
  | { kind: 'android'; serial: string; socket: string };

/**
 * What a viewer on this computer asks of a session's page through Capybara's DevTools connection to it (`t: 'perf'`),
 * answered with a `CommandResult`. Any viewer may watch (`monitor`); only one on this computer may slow a page down.
 */
export type PerfAction =
  /** Changes the conditions given and keeps the rest; `cpu: 1` and `network: 'off'` turn those off. Answered with the new `PerfConditions`. */
  | { kind: 'conditions'; cpu?: number; network?: PerfNetworkPreset | 'off'; cacheDisabled?: boolean; overlays?: PerfOverlay[] }
  /** Back to full speed, without overlays. */
  | { kind: 'reset' }
  /** Samples `perf.samples` (source `chrome`) once a second until `ttl` ms from now, at most 60 s; answered with `{ until }`. */
  | { kind: 'monitor'; ttl: number }
  /**
   * Records the page into a file on this computer, until `seconds` are over or it is stopped; `reload` has it load from
   * the start, and the recording is then of that page load. Answered with `{ id }` once it runs, and told of in
   * `perf.recording`. A large heap needs `confirm`, and is answered with `{ heap: bytes }` without it.
   */
  | { kind: 'record'; what: RecordingKind; seconds?: number; reload?: boolean; shots?: boolean; confirm?: boolean }
  | { kind: 'stop'; id: string }
  /**
   * Runs Lighthouse on `url` in a browser of its own, out of sight: with `signedIn`, with the cookies and storage of the
   * page asked from, which has to be read through Chrome. Answered with `{ id }`, and told of in `perf.recording`; or,
   * while Lighthouse is not installed, with `{ install: LighthouseInstall }` until `install` says to go ahead.
   */
  | { kind: 'lighthouse'; url: string; device: LighthouseDevice; signedIn?: boolean; install?: true }
  /** Deletes a recording. */
  | { kind: 'forget'; id: string }
  /**
   * Reads a heap snapshot, answered with a `HeapAnswer`: its classes; with `before`, an earlier snapshot of the same
   * page load, what there is more of; with `holders`, what keeps objects of that class there, those added since `before`.
   */
  | { kind: 'heap'; id: string; before?: string; holders?: string };

/** One step of a diagnosis: a browser rule that passed or failed, or something the server saw on the way. */
export interface DiagnosisCheck {
  label: string;
  outcome: 'pass' | 'fail' | 'info';
  detail: string;
}

/** The result of a `diagnose` request: the server repeats the request's CORS steps from the dev machine. */
export interface NetworkDiagnosis {
  /** `status`: the server answers with an error status, from Capybara's computer too. */
  verdict: 'cors' | 'unreachable' | 'status' | 'ok' | 'unknown';
  summary: string;
  checks: DiagnosisCheck[];
  /** Requests the server sent, e.g. "OPTIONS https://api.example.com/me". */
  sent: string[];
}

/**
 * Part of what a session recorded: `logs`, `network` (requests and WebSocket messages; sockets still open stay, so
 * their next messages have a row), `state` (the state timeline; registered stores stay) or `perf` (performance
 * entries; the Web Vitals of each navigation stay, as they belong to the page load).
 */
export type ClearScope = 'logs' | 'network' | 'state' | 'perf';

export type ViewerToServer =
  /** `parts` asks for the history in parts; servers before 0.5.1 send it in one message whatever its size. */
  | { t: 'history'; sessionId: string; parts?: true }
  | { t: 'command'; id: string; sessionId: string; plugin: string; method: string; params?: unknown }
  /** Answered with a CommandResult whose `result` is a NetworkDiagnosis. */
  /** A recorded request by `requestId`, or a `url` asked for on its own (viewers on the server's computer only). */
  | { t: 'diagnose'; id: string; sessionId: string; requestId?: string; url?: string; method?: 'GET' | 'HEAD' }
  /**
   * Without a scope, clears everything the session recorded but the sockets still open, which stay without their
   * messages. Servers that do not know a scope clear everything: `ServerInfo.clear` lists the ones a server knows.
   */
  | { t: 'clear'; sessionId: string; scope?: ClearScope }
  /**
   * Map script positions of a web session to its source files, through the source maps of the page's dev server on
   * this computer. Answered with a CommandResult whose `result` is `Array<SourcePosition | null>`, in order.
   */
  | { t: 'locate'; id: string; sessionId: string; positions: ScriptPosition[] }
  /**
   * Open a source file of a web session in the editor, at a 1-based line and column, through the page's dev server
   * on this computer, which knows the project and the editor (Vite, Next.js). The server takes it only from a viewer
   * on this computer and answers with a CommandResult.
   */
  | { t: 'edit'; id: string; sessionId: string; file: string; line: number; column: number }
  /**
   * Keep what the session measures now as the baseline of its app (`perfAppKey`), to compare with after a change, or
   * forget it (`clear`). Answered with a CommandResult, and every viewer is told with a `baseline` message.
   */
  | { t: 'baseline'; id: string; sessionId: string; clear?: true }
  | { t: 'remove'; sessionId: string }
  /**
   * Read the Flutter app at this Dart VM service address, e.g. `http://127.0.0.1:50300/abc=/`. The address grants
   * running code in the app, so the server takes it only from a viewer on this computer and only for a loopback
   * host, never stores or repeats it, and answers with a CommandResult whose `result` is `{ appName }`.
   */
  | { t: 'attach'; id: string; uri: string }
  /** Stop the server, as Ctrl+C in its terminal would. Answered with a CommandResult before the server closes. */
  | { t: 'stop'; id: string }
  /**
   * Control the Chrome Capybara reads pages through (`ServerInfo.chrome`). The server takes it only from a viewer on
   * this computer and answers with a CommandResult.
   */
  | { t: 'chrome'; id: string; action: ChromeAction }
  /**
   * Change the mock rules of the session's app (`perfAppKey`), which go on through its reloads. The server takes it only
   * from a viewer on this computer and for apps with the plugin `mock`, answers with a CommandResult whose `result` is
   * the rule for `set`, and tells every viewer with a `mocks` message.
   */
  | ({ t: 'mock'; id: string; sessionId: string } & MockOp)
  /** Answered with a `CommandResult`; for sessions whose page Capybara reads through the DevTools protocol. */
  | { t: 'perf'; id: string; sessionId: string; action: PerfAction };

export type ServerToViewer =
  /** `baselines` are the performance baselines kept and `mocks` the mock rules, by `perfAppKey`; missing from older servers. */
  | { t: 'init'; server: ServerInfo; sessions: SessionMeta[]; baselines?: Record<string, PerfBaseline>; mocks?: Record<string, MockBook> }
  /** The mock rules of an app changed: all of them as they are now. */
  | ({ t: 'mocks'; app: string } & MockBook)
  /** The baseline of an app was set, or cleared (null). */
  | { t: 'baseline'; app: string; baseline: PerfBaseline | null }
  /** Sent when the server info changes after `init`, e.g. once the npm lookup is done. */
  | { t: 'server'; server: ServerInfo }
  | { t: 'session'; session: SessionMeta }
  | { t: 'session.removed'; sessionId: string }
  /** Every part but the last has `more`. */
  | { t: 'history'; sessionId: string; events: CapybaraEvent[]; more?: true }
  | { t: 'events'; sessionId: string; events: CapybaraEvent[] }
  | { t: 'cleared'; sessionId: string; scope?: ClearScope }
  | CommandResult;

export * from './browser-issues.js';
export * from './cpu-profile.js';
export * from './dart-stack.js';
export * from './js-stack.js';
export * from './keys.js';
export * from './lighthouse.js';
export * from './limits.js';
export * from './mock.js';
export * from './mock-file.js';
export * from './moment.js';
export * from './network-groups.js';
export * from './operation.js';
export * from './perf-conditions.js';
export * from './perf-insights.js';
export * from './perf-model.js';
export * from './perf-timeline.js';
export * from './profile-model.js';
export * from './recordings.js';
export * from './render-why.js';
export * from './request-status.js';
export * from './resend.js';
export * from './server-link.js';
export * from './session-model.js';
export * from './sse.js';
export * from './state-model.js';
export * from './storage-model.js';
export * from './values.js';
export * from './versions.js';
