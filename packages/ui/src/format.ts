import {
  formatLogMessage,
  isExpandable,
  isSpecial,
  operationErrors,
  valueText,
  type LogSource,
  type Platform,
  type SerializedValue,
  type SessionInfo,
} from '@capybara-devtools/protocol';
import type { LogEntry, NetworkEntry } from './store';

export {
  formatBytes,
  formatKey,
  formatLogMessage,
  isExpandable,
  isSpecial,
  makeMatcher,
  plainValue,
  preview,
  valueText,
  type Matcher,
} from '@capybara-devtools/protocol';

export const LOG_SOURCE_LABELS: Record<LogSource, string | null> = {
  console: null,
  api: 'api',
  uncaught: 'uncaught',
  unhandledrejection: 'unhandled rejection',
  browser: 'browser',
};

/** A log entry as copied text: the line as the list shows it, then each object or error in full. `where` it was logged. */
export function logEntryText(entry: LogEntry, where?: string): string {
  const source = LOG_SOURCE_LABELS[entry.source];
  const indent = '  '.repeat(entry.depth ?? 0);
  const head = `${formatTime(entry.ts)} ${entry.level.toUpperCase().padEnd(5)} ${indent}${source ? `(${source}) ` : ''}${formatLogMessage(entry.args)}${where ? `  (${where})` : ''}`;
  const details = entry.args
    .filter((arg) => isExpandable(arg) || (isSpecial(arg) && arg.$t === 'string'))
    .map((arg) => valueText(arg).replace(/^/gm, '  '));
  return [head, ...details].join('\n');
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function splitUrl(url: string): { path: string; host: string } {
  try {
    const parsed = new URL(url);
    return { path: `${parsed.pathname}${parsed.search}`, host: parsed.host };
  } catch {
    return { path: url, host: '' };
  }
}

/** What a request is: what the browser loaded it as, when it told and that says more than what made it. */
export function requestType(entry: Pick<NetworkEntry, 'resource' | 'initiator'>): string {
  return entry.resource && entry.resource !== 'other' ? entry.resource : entry.initiator;
}

/** The preflight before a request refused it, or never got an answer. */
export function preflightFailed(entry: NetworkEntry): boolean {
  const preflight = entry.preflight;
  if (!preflight) return false;
  return Boolean(preflight.error || entry.failure?.corsError?.startsWith('Preflight') || (preflight.status !== undefined && preflight.status >= 300));
}

/** `warn`: a GraphQL or JSON-RPC answer that holds errors under a 2xx status. */
export function statusTone(entry: NetworkEntry): 'ok' | 'redirect' | 'warn' | 'error' | 'pending' {
  if (entry.oneWay) return entry.queued === false ? 'error' : 'ok';
  if (entry.initiator === 'eventsource' && entry.state !== 'failed') return entry.state === 'pending' ? 'pending' : 'ok';
  if (entry.state === 'pending' && !entry.streaming) return 'pending';
  if (entry.state === 'failed' || (entry.status ?? 0) >= 400 || entry.cut?.reason === 'failed') return 'error';
  if ((entry.status ?? 0) >= 300) return 'redirect';
  if (responseErrors(entry).length > 0) return 'warn';
  return 'ok';
}

// Entries are immutable, so each response is read once.
const errorsOf = new WeakMap<NetworkEntry, string[]>();
/** The errors a GraphQL or JSON-RPC API answered the request with. */
export function responseErrors(entry: NetworkEntry): string[] {
  if (!entry.operation || entry.state !== 'done') return [];
  let errors = errorsOf.get(entry);
  if (!errors) {
    errors = operationErrors(entry.operation, entry.responseBody);
    errorsOf.set(entry, errors);
  }
  return errors;
}

export function responseSize(entry: NetworkEntry): number | undefined {
  if (entry.socket) return entry.socket.bytes;
  if (entry.responseBody?.size !== undefined) return entry.responseBody.size;
  const header = findHeader(entry.responseHeaders, 'content-length');
  return header === undefined ? undefined : Number(header);
}

export function findHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === target) return headers[key];
  return undefined;
}

/** The request as a cURL command, with a short note when the command cannot send it as the app did. */
export function toCurl(entry: NetworkEntry): { command: string; note?: string } {
  const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
  const parts = [`curl ${quote(entry.url)}`];
  // With -X HEAD, curl waits for a body that never comes.
  if (entry.method === 'HEAD') parts.push('--head');
  else if (entry.method !== 'GET') parts.push(`-X ${entry.method}`);
  const body = entry.requestBody;
  const form = body?.kind === 'form' && body.text !== undefined ? formFields(body.text) : undefined;
  for (const [name, value] of Object.entries(entry.requestHeaders)) {
    // curl sets multipart's Content-Type itself, with the boundary it picks.
    if (form && name.toLowerCase() === 'content-type') continue;
    parts.push(`-H ${quote(`${name}: ${value}`)}`);
  }
  let note: string | undefined;
  if (form) {
    for (const field of form) {
      if (!field.file) {
        // Unlike -F, it sends a value starting with @ or < as it is.
        parts.push(`--form-string ${quote(`${field.name}=${field.value}`)}`);
        continue;
      }
      const type = field.file.type ? `;type=${field.file.type}` : '';
      parts.push(`-F ${quote(`${field.name}=@"${field.file.name.replace(/["\\]/g, '\\$&')}"${type}`)}`);
      note = 'Copied. Files upload from the current folder';
    }
  } else if (body?.text !== undefined) {
    parts.push(`--data-raw ${quote(body.text)}`);
  } else if (body) {
    note = 'Copied without the body, not captured as text';
  }
  if (body?.truncated) note = 'Copied with only the beginning of the body';
  return { command: parts.join(' \\\n  '), note };
}

interface FormField {
  name: string;
  value: string;
  file?: { name: string; type?: string };
}

/** The SDK writes a form as `name=value` lines, a file as `name=[file photo.jpg, image/jpeg, 1200 B]`. */
function formFields(text: string): FormField[] {
  const fields: FormField[] = [];
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    const last = fields[fields.length - 1];
    // The rest of a value that has line breaks.
    if (at < 0 && last) {
      last.value += `\n${line}`;
      continue;
    }
    fields.push(at < 0 ? { name: line, value: '' } : { name: line.slice(0, at), value: line.slice(at + 1) });
  }
  for (const field of fields) {
    const file = /^\[file (.*?)(?:, ([\w.+-]+\/[\w.+-]+))?(?:, \d+ B)?\]$/.exec(field.value);
    // React Native names a file by its URI when it has no name.
    if (file) field.file = { name: file[1]!.split('/').pop() || 'file', type: file[2] };
  }
  return fields;
}

const ENGINE_IO_PACKETS = ['open', 'close', 'ping', 'pong', 'message', 'upgrade', 'noop'];
const SOCKET_IO_PACKETS = ['connect', 'disconnect', 'event', 'ack', 'connect error', 'binary event', 'binary ack'];

/**
 * Names a socket.io (engine.io v4) text frame, e.g. `42["chat",{"text":"hi"}]` is event "chat".
 * `payload` is the JSON that follows: the event's arguments, or the packet's data.
 */
export function decodeSocketIo(text: string): { label: string; payload?: string } | undefined {
  const engine = ENGINE_IO_PACKETS[Number(text[0])];
  if (!engine || !/^\d/.test(text)) return undefined;
  if (engine !== 'message') return { label: engine, payload: text.slice(1) || undefined };
  // 4<type>[<attachments>-][<namespace>,][<ack id>][<data>]
  const match = /^4([0-6])(?:\d+-)?(\/[^,]*,)?(\d+)?([\s\S]*)$/.exec(text);
  if (!match) return { label: 'message', payload: text.slice(1) || undefined };
  const [, type, namespace, ack, data] = match;
  const parts = [SOCKET_IO_PACKETS[Number(type)]!];
  let payload = data || undefined;
  if ((type === '2' || type === '5') && data) {
    try {
      const args = JSON.parse(data) as unknown;
      if (Array.isArray(args) && typeof args[0] === 'string') {
        parts.push(JSON.stringify(args[0]));
        payload = args.length > 1 ? JSON.stringify(args.length === 2 ? args[1] : args.slice(1)) : undefined;
      }
    } catch {
      // not JSON; keep the raw data
    }
  }
  if (namespace && namespace !== '/,') parts.push(`in ${namespace.slice(0, -1)}`);
  if (ack) parts.push(`#${ack}`);
  return { label: parts.join(' '), payload };
}

export function parseJson(text: string): { ok: true; value: SerializedValue } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed || !'{["'.includes(trimmed[0]!)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as SerializedValue };
  } catch {
    return { ok: false };
  }
}

const PLATFORM_LABELS: Record<Platform, string> = {
  web: 'Web',
  ios: 'iOS',
  android: 'Android',
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  unknown: 'App',
};

export function platformLabel(platform: Platform): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

const BROWSERS: Array<[RegExp, string]> = [
  [/Edg(?:A|iOS)?\/(\d+)/, 'Edge'],
  [/OPR\/(\d+)/, 'Opera'],
  [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
  // A WebView inside an Android app says so; its number is that of the Chrome it is built from.
  [/; wv\).*Chrome\/(\d+)/, 'Android WebView'],
  [/(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
  [/Version\/(\d+).*Safari/, 'Safari'],
  // A WebView inside an iOS app names no browser. No number: its engine is the system's, and the iOS version in
  // a user agent stopped counting at 18.
  [/\((?:iPhone|iPad|iPod)[^)]*\) AppleWebKit\//, 'iOS WebView'],
];
/** A phone's browser is a slower device than this computer's, worth telling apart in the list. */
const DEVICES: Array<[RegExp, string]> = [
  [/Android/, 'Android'],
  [/iPhone|iPod/, 'iPhone'],
  [/iPad/, 'iPad'],
];

export function describeSession(info: SessionInfo): string {
  if (info.platform === 'web') {
    const agent = info.userAgent ?? '';
    let browser = 'Browser';
    for (const [pattern, name] of BROWSERS) {
      const match = pattern.exec(agent);
      if (match) {
        browser = match[1] ? `${name} ${match[1]}` : name;
        break;
      }
    }
    const device = /WebView/.test(browser) ? undefined : DEVICES.find(([pattern]) => pattern.test(agent))?.[1];
    return [device ? `${browser} on ${device}` : browser, info.url ? splitUrl(info.url).host : undefined].filter(Boolean).join(' · ');
  }
  return [info.device?.model, info.device?.osVersion, info.device?.isEmulator ? 'emulator' : undefined, info.runtime]
    .filter(Boolean)
    .join(' · ');
}

/**
 * What the Fetch/XHR filter shows. React Native's fetch is an XHR underneath, and through Metro Expo
 * reports both without saying which (`other`), so the two are one filter, as in Chrome's DevTools.
 */
export function isFetchOrXhr(initiator: string): boolean {
  return initiator === 'fetch' || initiator === 'xhr' || initiator === 'other';
}

/** Resolves false when neither the Clipboard API nor the older copy command worked. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API needs a secure context; LAN addresses over plain HTTP are not one.
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}
