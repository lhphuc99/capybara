import { MAX_MOCK_URL, checkHeaders, isMethod } from './mock.js';
import type { NetworkEntry } from './session-model.js';

// A request Capybara has the app make: one it made before, as it was or changed. The app itself sends it, so it has
// the app's cookies, origin and network.

/** What stands in an event for a header's value the app hides (`redactHeaders`). */
export const REDACTED = '[redacted]';

export interface SendRequest {
  /** Absolute, or a path of the page's own origin. */
  url: string;
  method: string;
  /** A value of `[redacted]` stands for the one the app hid, which it puts back itself. */
  headers: Record<string, string>;
  body?: string;
  /** Fields of a form sent as `multipart/form-data`, in place of `body`. */
  form?: Array<[string, string]>;
  /** With the cookies of another origin too, as the page's `credentials: 'include'`. */
  credentials?: 'include';
  /** The recorded request it started from. */
  of?: string;
}

export interface SendResult {
  /** The request as the session records it; missing when the app leaves its address out of what it records. */
  id?: string;
  /** Headers it went without: the app hides their values and no longer knows this request's. */
  withheld?: string[];
}

/** `plugin: 'resend'` commands, which the server takes only from a viewer on its computer. */
export interface ResendCommands {
  send: { params: SendRequest; result: SendResult };
}

export const MAX_SEND_BODY = 1024 * 1024;
const MAX_SEND_URL = 8 * MAX_MOCK_URL;
/** fetch refuses to make these. */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

export const hasNoBody = (method: string) => method === 'GET' || method === 'HEAD';

/** The request in the form every sender takes, or why it cannot be sent. */
export function validateSend(value: unknown): { ok: true; request: SendRequest } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (typeof value !== 'object' || value === null) return fail('A request is an object');
  const { url, method = 'GET', headers = {}, body, form, credentials, of } = value as Record<string, unknown>;
  if (typeof url !== 'string' || url.trim() === '') return fail('Give the address to send it to');
  const address = url.trim();
  if (address.length > MAX_SEND_URL) return fail(`The address is longer than ${MAX_SEND_URL} characters`);
  if (!/^https?:\/\/[^/?#]/i.test(address) && !/^\/(?!\/)/.test(address)) return fail('The address starts with http://, https:// or /');
  if (typeof method !== 'string' || !isMethod(method)) return fail('The method is an HTTP method, such as GET');
  const verb = method.toUpperCase();
  if (FORBIDDEN_METHODS.has(verb)) return fail(`An app cannot send ${verb}`);
  const checked = checkHeaders(headers);
  if (typeof checked === 'string') return fail(checked);
  if (body !== undefined && typeof body !== 'string') return fail('The body is text');
  if (form !== undefined && !(Array.isArray(form) && form.every((field) => Array.isArray(field) && field.length === 2 && field.every((part) => typeof part === 'string')))) {
    return fail('form is a list of names and values');
  }
  const given = Boolean(body) || (form as unknown[] | undefined)?.length;
  if (body !== undefined && form !== undefined) return fail('A request has a body or a form, not both');
  if (given && hasNoBody(verb)) return fail(`A ${verb} request has no body`);
  if (((body as string | undefined)?.length ?? 0) > MAX_SEND_BODY) return fail(`The body is longer than ${MAX_SEND_BODY / 1024 / 1024} MB`);
  return {
    ok: true,
    request: {
      url: address,
      method: verb,
      headers: checked,
      ...(body ? { body: body as string } : undefined),
      ...((form as unknown[] | undefined)?.length && { form: form as Array<[string, string]> }),
      ...(credentials === 'include' && { credentials }),
      ...(typeof of === 'string' && of && { of: of.slice(0, 200) }),
    },
  };
}

/** Set by whatever sends a request, wherever that is. */
const FRAMING = /^(?:accept-encoding|connection|content-length|expect|host|keep-alive|te|trailer|transfer-encoding|upgrade)$/i;
/** And by a browser, whatever a page asks for. */
const BROWSERS = /^(?:accept-charset|access-control-request-.*|cookie2?|date|dnt|origin|referer|user-agent|via|proxy-.*|sec-.*)$/i;

/** What to send to make a recorded request again, with what could not be kept of it. */
export function sendFromRequest(
  entry: Pick<NetworkEntry, 'id' | 'method' | 'url' | 'requestHeaders' | 'requestBody' | 'credentials' | 'cookies'>,
  session: { platform: string; url?: string },
): { request: SendRequest; notes: string[] } {
  const notes: string[] = [];
  const web = session.platform === 'web';
  const body = entry.requestBody;
  const fields = body?.kind === 'form' && body.text !== undefined ? formFields(body.text) : undefined;
  const headers = Object.fromEntries(
    Object.entries(entry.requestHeaders).filter(
      ([name]) => !FRAMING.test(name) && !(web && BROWSERS.test(name)) && !(fields && name.toLowerCase() === 'content-type'),
    ),
  );
  const files = fields?.filter((field) => field.file) ?? [];
  if (files.length > 0) notes.push(`Files are not recorded, so ${files.map((field) => `“${field.name}”`).join(', ')} ${files.length === 1 ? 'is' : 'are'} left out.`);
  const whole = body?.kind === 'text' && body.text !== undefined && !body.truncated;
  if (body?.truncated) notes.push('Only the beginning of its body was recorded, so it is left out.');
  else if (body && !whole && !fields) notes.push('Its body was not text, so it is left out.');
  // Chrome does not tell how the page asked, but it does tell which cookies went along.
  const included = entry.credentials === 'include' || (web && !sameOrigin(entry.url, session.url) && entry.cookies?.some((cookie) => !cookie.blocked?.length) === true);
  return {
    request: {
      url: entry.url,
      method: entry.method,
      headers,
      ...(whole && body.text && !hasNoBody(entry.method) && { body: body.text }),
      ...(fields && !body!.truncated && { form: fields.filter((field) => !field.file).map(({ name, value }): [string, string] => [name, value]) }),
      ...(included && { credentials: 'include' as const }),
      of: entry.id,
    },
    notes,
  };
}

function sameOrigin(url: string, page: string | undefined): boolean {
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i;
  const own = origin.exec(page ?? '')?.[0].toLowerCase();
  return own !== undefined && own === origin.exec(url)?.[0].toLowerCase();
}

/** Whether an app could make this request again: one of its code's, rather than the browser's own or a server's. */
export function isResendable(entry: Pick<NetworkEntry, 'initiator' | 'socket' | 'incoming' | 'observed' | 'oneWay' | 'url'>): boolean {
  if (entry.socket || entry.incoming || entry.observed || entry.oneWay) return false;
  // Expo Go reports its requests as `other`.
  return (entry.initiator === 'fetch' || entry.initiator === 'xhr' || entry.initiator === 'other') && /^https?:/i.test(entry.url);
}

export interface FormField {
  name: string;
  value: string;
  file?: { name: string; type?: string };
}

/** The SDK writes a form as `name=value` lines, a file as `name=[file photo.jpg, image/jpeg, 1200 B]`. */
export function formFields(text: string): FormField[] {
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
