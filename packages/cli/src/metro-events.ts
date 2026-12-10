import { serialize } from '@capybara-devtools/core';
import { isUnhandledRejection, MAX_CALL_SITES, type BodyPreview, type LogPayload, type NetworkInitiator, type SerializedValue } from '@capybara-devtools/protocol';
import {
  headerValue,
  initiatorOf,
  isTextual,
  logLevel,
  type CallFrame,
  primitiveValue,
  responseBody,
  textBody,
  type RemoteObject,
  type RequestInitiator,
} from './cdp.js';
import { debug } from './debug.js';
import type { CdpCall, CdpEvent, EvaluateResult } from './metro-debugger.js';
import type { Session } from './metro-relay.js';
import { parseWebSocketReport, WEBSOCKET_BINDING } from './metro-websocket.js';

const MAX_BODY_FETCH = 4 * 1024 * 1024;
/** CDP hands over a body once it has all arrived; a response still arriving after this long shows its headers. */
const STREAM_AFTER_MS = 500;

const SERIALIZER_GLOBAL = '__CAPYBARA_SERIALIZE__';
const INSTALL_SERIALIZER = `globalThis.${SERIALIZER_GLOBAL} = ${serialize.toString()}`;
/** Returns null until the serializer is installed in this JS context, e.g. right after a reload. */
const SERIALIZE_ARGS = `function () {
  var serialize = globalThis.${SERIALIZER_GLOBAL};
  if (typeof serialize !== 'function') return null;
  var out = [];
  for (var i = 0; i < arguments.length; i++) out.push(serialize(arguments[i]));
  return JSON.stringify(out);
}`;

export interface ConsoleCall {
  type: string;
  args: RemoteObject[];
  executionContextId: number;
  timestamp?: number;
  stackTrace?: { callFrames?: CallFrame[] };
}

/** CDP console types shown differently from a plain log, as the SDK names them. */
const METHODS: Record<string, LogPayload['method']> = {
  table: 'table',
  startGroup: 'group',
  startGroupCollapsed: 'groupCollapsed',
  trace: 'trace',
};

interface ExceptionThrown {
  timestamp?: number;
  exceptionDetails: { text?: string; exception?: RemoteObject; executionContextId?: number };
}

interface RequestSent {
  requestId: string;
  type?: string;
  initiator?: RequestInitiator;
  timestamp: number;
  wallTime?: number;
  request: { url: string; method: string; headers?: Record<string, string>; postData?: string };
}

interface ResponseReceived {
  requestId: string;
  timestamp: number;
  response: { status: number; statusText?: string; headers?: Record<string, string>; mimeType?: string };
}

interface LoadingFinished {
  requestId: string;
  timestamp: number;
  encodedDataLength?: number;
}

interface LoadingFailed {
  requestId: string;
  timestamp: number;
  errorText?: string;
  canceled?: boolean;
}

export interface Request {
  start: number;
  ignored: boolean;
  initiator?: NetworkInitiator;
  /** The resource type the browser gave, e.g. `Script`. */
  type?: string;
  response?: ResponseReceived['response'];
  responseAt?: number;
  streaming?: ReturnType<typeof setTimeout>;
}

/** What reading the events of one run of the app needs from its watcher. */
export interface EventContext {
  session: Session;
  call: CdpCall;
  /** Object handles stay alive in the app until released. */
  release(objects: RemoteObject[]): void;
  contextId: number;
  requests: Map<string, Request>;
  /** Open `console.group()` calls of this run. */
  groups: { depth: number };
  /** The call sites of this run, by stack: an app without the SDK has them from the stacks CDP sends. */
  sites: SiteTable;
  /** Requests left out, e.g. the dev server's own. */
  ignore(url: string): boolean;
  /** What made a request, when the source says it plainly; React Native leaves it to be told from the stack. */
  initiatorOf?(type: string | undefined, initiator?: RequestInitiator): NetworkInitiator;
  /** Requests of this resource type keep their body unread, e.g. a page's scripts. */
  skipBody?(type: string | undefined): boolean;
  /** Names the app in debug lines. */
  label(): string;
}

/** Stacks seen in one run of the app, by id, the one used longest ago first. */
export interface SiteTable {
  ids: Map<string, number>;
  next: number;
}

/** Frames of a CDP stack a call site keeps; React Native's own console wrappers come first. */
const SITE_FRAMES = 50;

/** The call site of a stack CDP sent, as the SDK would send it: defined the first time, then named by id. */
function siteOf(frames: CallFrame[] | undefined, context: EventContext): number | undefined {
  if (!Array.isArray(frames) || frames.length === 0) return undefined;
  const stack = frames
    .slice(0, SITE_FRAMES)
    .map((frame) => `    at ${frame.functionName || 'anonymous'} (${frame.url ? `${frame.url}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1}` : 'native'})`)
    .join('\n');
  const { sites } = context;
  let id = sites.ids.get(stack);
  if (id !== undefined) {
    sites.ids.delete(stack);
    sites.ids.set(stack, id);
    return id;
  }
  id = ++sites.next;
  sites.ids.set(stack, id);
  if (sites.ids.size > MAX_CALL_SITES) sites.ids.delete(sites.ids.keys().next().value!);
  context.session.emit('code.site', { id, stack });
  return id;
}

/** For an event that is not read: the objects it holds in the app can go. */
export function releaseEvent(event: CdpEvent, release: (objects: RemoteObject[]) => void): void {
  if (event.method === 'Runtime.consoleAPICalled') release((event.params as ConsoleCall).args);
  if (event.method === 'Runtime.exceptionThrown') {
    const exception = (event.params as ExceptionThrown).exceptionDetails.exception;
    if (exception) release([exception]);
  }
}

/** Reads one CDP event of the app and reports what it says to Capybara. */
export async function relayEvent(event: CdpEvent, context: EventContext): Promise<void> {
  const { session } = context;
  switch (event.method) {
    case 'Runtime.consoleAPICalled': {
      const { type, args, executionContextId, timestamp, stackTrace } = event.params as ConsoleCall;
      const { groups } = context;
      if (type === 'endGroup') groups.depth = Math.max(0, groups.depth - 1);
      const level = logLevel(type);
      if (!level) {
        context.release(args);
        return;
      }
      const method = METHODS[type];
      const values = await serializeArgs(args, executionContextId ?? context.contextId, context);
      if ((method === 'group' || method === 'groupCollapsed') && values.length === 0) values.push(`console.${method}`);
      if (method === 'trace') {
        if (values.length === 0) values.push('console.trace');
        values.push({ $t: 'error', name: 'Trace', message: '', stack: traceStack(stackTrace) });
      }
      const source = level === 'error' && isUnhandledRejection(values) ? 'unhandledrejection' : 'console';
      const depth = groups.depth;
      if (method === 'group' || method === 'groupCollapsed') groups.depth++;
      const site = siteOf(stackTrace?.callFrames, context);
      session.emit(
        'log',
        { level, source, args: values, ...(depth > 0 && { depth }), ...(method && { method }), ...(site !== undefined && { site }) },
        epochMs(timestamp),
      );
      return;
    }
    case 'Runtime.bindingCalled': {
      const { name, payload } = event.params as { name?: string; payload?: unknown };
      if (name !== WEBSOCKET_BINDING) return;
      const report = parseWebSocketReport(payload);
      if (report) session.emit(report.kind, report.payload as never, report.ts);
      return;
    }
    case 'Runtime.exceptionThrown': {
      const { exceptionDetails: details, timestamp } = event.params as ExceptionThrown;
      const args = details.exception
        ? await serializeArgs([details.exception], details.executionContextId ?? context.contextId, context)
        : [details.text ?? 'Uncaught exception'];
      session.emit('log', { level: 'error', source: 'uncaught', args }, epochMs(timestamp));
      return;
    }
    case 'Network.requestWillBeSent': {
      const { requestId, request, type, initiator, timestamp, wallTime } = event.params as RequestSent;
      // Redirects reuse the id; the first request stands for the chain.
      if (context.requests.has(requestId)) return;
      const ignored = context.ignore(request.url);
      const kind = context.initiatorOf ? context.initiatorOf(type, initiator) : initiatorOf(type, initiator);
      context.requests.set(requestId, { start: timestamp, ignored, initiator: kind, type });
      if (ignored) return;
      const headers = request.headers ?? {};
      const site = siteOf(initiator?.stack?.callFrames, context);
      session.emit(
        'network.request',
        {
          id: requestId,
          initiator: kind,
          method: request.method,
          url: request.url,
          headers,
          body: request.postData ? textBody(request.postData, headerValue(headers, 'content-type')) : undefined,
          ...(site !== undefined && { site }),
        },
        wallTime ? Math.round(wallTime * 1000) : undefined,
      );
      return;
    }
    case 'Network.responseReceived': {
      const { requestId, response, timestamp } = event.params as ResponseReceived;
      const request = context.requests.get(requestId);
      if (!request || request.ignored) return;
      request.response = response;
      request.responseAt = timestamp;
      request.streaming = setTimeout(() => {
        session.emit('network.response', {
          id: requestId,
          status: response.status,
          statusText: response.statusText || undefined,
          headers: response.headers ?? {},
          duration: elapsed(request.start, timestamp),
          streaming: true,
        });
      }, STREAM_AFTER_MS);
      request.streaming.unref?.();
      return;
    }
    case 'Network.loadingFinished': {
      const { requestId, timestamp, encodedDataLength } = event.params as LoadingFinished;
      const request = context.requests.get(requestId);
      context.requests.delete(requestId);
      clearTimeout(request?.streaming);
      if (!request || request.ignored) return;
      const response = request.response;
      if (!response) {
        session.emit('network.error', {
          id: requestId,
          message: 'The app reported no response',
          duration: elapsed(request.start, timestamp),
        });
        return;
      }
      const headers = response.headers ?? {};
      const contentType = headerValue(headers, 'content-type') || response.mimeType || undefined;
      session.emit('network.response', {
        id: requestId,
        status: response.status,
        statusText: response.statusText || undefined,
        headers,
        body: context.skipBody?.(request.type)
          ? { kind: 'unknown', contentType, size: encodedDataLength, summary: contentType ?? 'Not read' }
          : await readBody(requestId, contentType, encodedDataLength, context),
        duration: elapsed(request.start, request.responseAt ?? timestamp),
        // Expo reports every request as "Other", the images its native code loads too: their content type tells.
        ...(request.initiator === 'other' && /^image\//i.test(contentType ?? '') && { initiator: 'image' as const }),
      });
      return;
    }
    case 'Network.loadingFailed': {
      const { requestId, timestamp, errorText, canceled } = event.params as LoadingFailed;
      const request = context.requests.get(requestId);
      context.requests.delete(requestId);
      clearTimeout(request?.streaming);
      if (!request || request.ignored) return;
      session.emit('network.error', {
        id: requestId,
        message: errorText || 'Request failed',
        duration: elapsed(request.start, timestamp),
        aborted: canceled || undefined,
      });
      return;
    }
  }
}

async function serializeInApp(objects: RemoteObject[], contextId: number, call: CdpCall): Promise<SerializedValue[]> {
  const params = {
    executionContextId: contextId,
    functionDeclaration: SERIALIZE_ARGS,
    arguments: objects.map((object) => ({ objectId: object.objectId })),
    returnByValue: true,
  };
  let reply = await call<EvaluateResult>('Runtime.callFunctionOn', params);
  if (reply.result?.value === null) {
    await call('Runtime.evaluate', { expression: INSTALL_SERIALIZER, contextId });
    reply = await call<EvaluateResult>('Runtime.callFunctionOn', params);
  }
  const json = reply.result?.value;
  if (typeof json !== 'string') throw new Error('The app could not serialize the values');
  return JSON.parse(json) as SerializedValue[];
}

async function serializeArgs(args: RemoteObject[], contextId: number, context: EventContext): Promise<SerializedValue[]> {
  const objects = args.filter((arg) => arg.objectId);
  const inApp =
    objects.length > 0
      ? await serializeInApp(objects, contextId, context.call).catch((error: unknown) => {
          debug(`Could not read logged values in ${context.label()}, so they show as descriptions`, error);
          return undefined;
        })
      : undefined;
  context.release(objects);
  let next = 0;
  // Without the in-app values, objects keep the one-line description CDP gave.
  return args.map((arg) => (arg.objectId && inApp ? inApp[next++]! : primitiveValue(arg)));
}

async function readBody(
  requestId: string,
  contentType: string | undefined,
  size: number | undefined,
  context: EventContext,
): Promise<BodyPreview | undefined> {
  if (contentType && /^text\/event-stream/i.test(contentType)) {
    return { kind: 'stream', contentType, summary: 'Event stream' };
  }
  if (!isTextual(contentType)) return { kind: 'binary', contentType, size, summary: contentType ?? 'Binary' };
  if (size !== undefined && size > MAX_BODY_FETCH) {
    return { kind: 'unknown', contentType, size, summary: 'Too large to capture' };
  }
  const result = await context.call<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId }).catch(
    (error: unknown) => {
      debug(`No body for request ${requestId} of ${context.label()}`, error);
      return undefined;
    },
  );
  return result ? responseBody(result, contentType) : undefined;
}

/** A stack in the format of V8 and Hermes, which the server maps to the app's sources. CDP lines and columns count from 0. */
function traceStack(stackTrace: ConsoleCall['stackTrace']): string {
  const frames = (stackTrace?.callFrames ?? []).map(
    (frame) => `    at ${frame.functionName || 'anonymous'} (${frame.url ?? ''}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1})`,
  );
  return ['Trace', ...frames].join('\n');
}

/** CDP console and exception timestamps are milliseconds since the epoch. */
function epochMs(timestamp: number | undefined): number {
  return typeof timestamp === 'number' && timestamp > 1e12 ? Math.round(timestamp) : Date.now();
}

/** Network timestamps are in seconds. */
function elapsed(start: number, end: number): number {
  return Math.max(0, Math.round((end - start) * 1000));
}
