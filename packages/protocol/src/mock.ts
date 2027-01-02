import { MAX_BODY_SIZE } from './limits.js';
import type { NetworkEntry } from './session-model.js';

// Rules that change what an app gets for its requests. The SDK applies them in the page, Capybara's Chrome bridge in
// the browser, and the server keeps them: all three match and check them with what is here. A rule is data, never code.

export type MockAction = 'respond' | 'modify' | 'fail' | 'delay' | 'block';

export interface MockMatch {
  /**
   * `contains` looks for `url` anywhere in the request's; `exact` and `glob` (where `*` stands for any characters)
   * take all of it. One that starts with `/` leaves the origin out, and one without `?` the query.
   */
  kind: 'contains' | 'exact' | 'glob';
  url: string;
  /** Any method when missing. */
  method?: string[];
}

export interface MockRule {
  id: string;
  enabled: boolean;
  match: MockMatch;
  /**
   * `respond` answers without the network; `modify` changes the status, headers or body given of the real answer;
   * `fail` is a network error; `delay` only waits; `block` refuses it at once, as a browser's own blocking does.
   */
  action: MockAction;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Waited before any action. */
  delayMs?: number;
  /** Turns itself off once used this many times. */
  times?: number;
  /** How often it was used, kept by the server for rules with `times`. */
  used?: number;
  note?: string;
  by: 'ui' | 'mcp';
  /** When it was made or last edited. */
  at: number;
}

/** The rules of an app, the first that matches a request winning. `off` turns all of them off. */
export interface MockBook {
  rules: MockRule[];
  off?: true;
}

/**
 * What a viewer asks of an app's rules (`t: 'mock'`). `set` adds a rule, above the others, or replaces the one with its
 * id; `load` adds those of a file in their order, all or none of them, in place of the app's own with `replace`.
 */
export type MockOp =
  | { op: 'set'; rule: MockDraft }
  | { op: 'load'; rules: MockDraft[]; replace?: true }
  | { op: 'remove' | 'enable' | 'disable'; ruleId: string }
  | { op: 'clear' | 'off' | 'on' };

/** A rule as a viewer writes it; the server gives it an id. */
export type MockDraft = Omit<MockRule, 'id' | 'enabled' | 'at' | 'used' | 'by'> & Partial<Pick<MockRule, 'id' | 'enabled' | 'by'>>;

export const MAX_MOCK_RULES = 50;
export const MAX_MOCK_DELAY_MS = 60_000;
export const MAX_MOCK_URL = 2_000;
const MAX_MOCK_TIMES = 1_000;
const MAX_HEADERS = 50;
const MAX_MOCK_NOTE = 500;

const ACTIONS: readonly MockAction[] = ['respond', 'modify', 'fail', 'delay', 'block'];
const KINDS: readonly MockMatch['kind'][] = ['contains', 'exact', 'glob'];
/** A response may have no body with these. */
const BODILESS = new Set([204, 205, 304]);
const TOKEN = /^[!#$%&'*+.^_`|~\dA-Za-z-]+$/;
/** What a header's value and a reason phrase may hold; `new Response` throws on the rest. */
const HEADER_VALUE = /^[^\0\r\n\u0100-\uffff]*$/;

/**
 * The rule in the form everyone applies, or why it cannot be one. Checked here, when it is set, so that building the
 * response never throws into the app. Unknown fields are dropped.
 */
export function validateRule(value: unknown): { ok: true; rule: MockDraft } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!isRecord(value)) return fail('A rule is an object');
  const { match, action, status, statusText, headers, body, delayMs, times, note } = value;
  if (!isRecord(match) || typeof match.url !== 'string' || match.url.trim() === '') return fail('Give the URL the rule is for');
  if (match.url.length > MAX_MOCK_URL) return fail(`The URL is longer than ${MAX_MOCK_URL} characters`);
  if (!KINDS.includes(match.kind as MockMatch['kind'])) return fail(`match.kind is one of ${KINDS.join(', ')}`);
  const url = match.kind === 'contains' ? match.url.trim() : match.url.trim().split('#', 1)[0]!;
  let method: string[] | undefined;
  if (match.method !== undefined) {
    if (!Array.isArray(match.method) || !match.method.every((one) => typeof one === 'string' && TOKEN.test(one))) return fail('match.method is a list of HTTP methods');
    method = [...new Set(match.method.map((one: string) => one.toUpperCase()))];
  }
  if (!ACTIONS.includes(action as MockAction)) return fail(`action is one of ${ACTIONS.join(', ')}`);
  if (delayMs !== undefined && !isWhole(delayMs, 0, MAX_MOCK_DELAY_MS)) return fail(`The delay is a whole number of milliseconds, at most ${MAX_MOCK_DELAY_MS}`);
  if (action === 'delay' && !delayMs) return fail('Say how long to delay it');
  if (times !== undefined && !isWhole(times, 1, MAX_MOCK_TIMES)) return fail(`times is a whole number from 1 to ${MAX_MOCK_TIMES}`);
  if (note !== undefined && (typeof note !== 'string' || note.length > MAX_MOCK_NOTE)) return fail(`The note is text of at most ${MAX_MOCK_NOTE} characters`);

  const rule: MockDraft = {
    match: { kind: match.kind as MockMatch['kind'], url, ...(method?.length && { method }) },
    action: action as MockAction,
    ...(delayMs ? { delayMs: delayMs as number } : undefined),
    ...(times !== undefined && { times: times as number }),
    ...(note ? { note } : undefined),
    ...(typeof value.id === 'string' && value.id && { id: value.id.slice(0, 100) }),
    ...(typeof value.enabled === 'boolean' && { enabled: value.enabled }),
    ...((value.by === 'ui' || value.by === 'mcp') && { by: value.by }),
  };
  if (action !== 'respond' && action !== 'modify') return { ok: true, rule };

  if (status !== undefined && !isWhole(status, 200, 599)) return fail('The status is a number from 200 to 599: a page cannot be given any other');
  if (statusText !== undefined && (typeof statusText !== 'string' || statusText.length > 200 || !HEADER_VALUE.test(statusText))) return fail('The status text holds characters a response cannot have');
  if (body !== undefined && typeof body !== 'string') return fail('The body is text');
  if (body !== undefined && body.length > MAX_BODY_SIZE) return fail(`The body is longer than ${MAX_BODY_SIZE / 1024} KB`);
  let kept: Record<string, string> | undefined;
  if (headers !== undefined) {
    const checked = checkHeaders(headers);
    if (typeof checked === 'string') return fail(checked);
    if (Object.keys(checked).length > 0) kept = checked;
  }
  if (action === 'modify' && status === undefined && statusText === undefined && body === undefined && !kept) {
    return fail('Say what to change: the status, the headers or the body');
  }
  return {
    ok: true,
    rule: {
      ...rule,
      ...(action === 'respond' ? { status: (status as number | undefined) ?? 200 } : status !== undefined && { status: status as number }),
      ...(statusText ? { statusText } : undefined),
      ...(kept && { headers: kept }),
      ...(body !== undefined && !(status !== undefined && BODILESS.has(status as number)) && { body }),
    },
  };
}

/** The headers, or what is wrong with them: `fetch` and `new Response` throw on these. */
export function checkHeaders(headers: unknown): Record<string, string> | string {
  if (!isRecord(headers)) return 'headers is an object of names and values';
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS) return `There are more than ${MAX_HEADERS} headers`;
  for (const [name, text] of entries) {
    if (!TOKEN.test(name)) return `"${name}" is not a header name`;
    if (typeof text !== 'string' || !HEADER_VALUE.test(text)) return `The value of ${name} holds characters a header cannot have`;
  }
  return Object.fromEntries(entries as Array<[string, string]>);
}

export const isMethod = (text: string) => TOKEN.test(text);

/** A request's URL without its fragment, as rules look at it; each part is worked out once, however many rules there are. */
class Target {
  private readonly all: string;
  private at: string | undefined;
  constructor(url: string) {
    const fragment = url.indexOf('#');
    this.all = fragment < 0 ? url : url.slice(0, fragment);
  }

  matches({ kind, url: wanted }: MockMatch): boolean {
    if (kind === 'contains') return this.all.includes(wanted);
    let text = wanted[0] === '/' ? (this.at ??= this.path()) : this.all;
    if (!wanted.includes('?')) {
      const query = text.indexOf('?');
      if (query >= 0) text = text.slice(0, query);
    }
    return kind === 'exact' ? text === wanted : matchesGlob(wanted, text);
  }

  private path(): string {
    const scheme = this.all.indexOf('://');
    if (scheme < 0) return this.all;
    for (let i = scheme + 3; i < this.all.length; i++) {
      if (this.all[i] === '/') return this.all.slice(i);
      if (this.all[i] === '?') return `/${this.all.slice(i)}`;
    }
    return '/';
  }
}

/** Whether `url` of a request, its fragment left out, is one the rule is for. */
export function matchesUrl(match: MockMatch, url: string): boolean {
  return new Target(url).matches(match);
}

/** Without a regular expression: one made from a rule could hang the page on a long URL. */
function matchesGlob(pattern: string, text: string): boolean {
  const parts = pattern.split('*');
  const first = parts.shift()!;
  if (parts.length === 0) return text === first;
  if (!text.startsWith(first)) return false;
  const last = parts.pop()!;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/** The first rule that is on and for this request. */
export function matchRule(rules: readonly MockRule[], request: { url: string; method: string }): MockRule | undefined {
  const target = new Target(request.url);
  return rules.find((rule) => rule.enabled && (!rule.match.method || rule.match.method.includes(request.method.toUpperCase())) && target.matches(rule.match));
}

/** The rules as one place applies them, counting `times` itself: the server's count comes back later than the next request. */
export interface MockRules {
  set(book: MockBook): void;
  /** The rule for a request that is being made now, used up by it when it has `times`. */
  take(request: { url: string; method: string }): MockRule | undefined;
  /** The rule `take` would give, without using it up. */
  peek(request: { url: string; method: string }): MockRule | undefined;
  /** Whether any rule can still match. */
  active(): boolean;
  /** The rules with what was used of them here. */
  book(): MockBook;
}

export function mockRules(): MockRules {
  let book: MockBook = { rules: [] };
  let on: MockRule[] = [];
  // By rule and edit: an edited rule starts over.
  const spent = new Map<string, number>();
  const keyOf = (rule: MockRule) => `${rule.id} ${rule.at}`;
  const left = (rule: MockRule) => rule.times === undefined || Math.max(spent.get(keyOf(rule)) ?? 0, rule.used ?? 0) < rule.times;
  const refresh = () => (on = book.off ? [] : book.rules.filter((rule) => rule.enabled && left(rule)));
  return {
    set(next) {
      book = next;
      const keys = new Set(next.rules.map(keyOf));
      for (const key of [...spent.keys()]) if (!keys.has(key)) spent.delete(key);
      refresh();
    },
    take(request) {
      if (on.length === 0) return undefined;
      const rule = matchRule(on, request);
      if (rule?.times !== undefined) {
        spent.set(keyOf(rule), Math.max(spent.get(keyOf(rule)) ?? 0, rule.used ?? 0) + 1);
        refresh();
      }
      return rule;
    },
    peek: (request) => matchRule(on, request),
    active: () => on.length > 0,
    book: () => ({
      ...book,
      rules: book.rules.map((rule) => (rule.times === undefined ? rule : { ...rule, enabled: rule.enabled && left(rule), used: Math.max(spent.get(keyOf(rule)) ?? 0, rule.used ?? 0) })),
    }),
  };
}

/** The headers a made-up answer has: the rule's, with a type told from its body when it names none. */
export function mockHeaders(rule: Pick<MockRule, 'headers' | 'body'>): Record<string, string> {
  const headers = { ...rule.headers };
  if (rule.body === undefined || Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) return headers;
  return { 'content-type': isJson(rule.body) ? 'application/json' : 'text/plain;charset=UTF-8', ...headers };
}

/** E.g. `POST /api/cart → 500`, `*.png blocked`: how a rule is named in lists, labels and answers. */
export function ruleSummary(rule: Pick<MockRule, 'match' | 'action' | 'status' | 'headers' | 'body' | 'delayMs'>): string {
  const method = rule.match.method?.length ? `${rule.match.method.join(', ')} ` : '';
  return `${method}${rule.match.url} ${ruleEffect(rule)}`;
}

/** What a rule does, without what it is for: `→ 500`, `+2 s`, `fails`. */
export function ruleEffect(rule: Pick<MockRule, 'action' | 'status' | 'headers' | 'body' | 'delayMs'>): string {
  const wait = rule.delayMs ? `+${rule.delayMs >= 1_000 ? `${Number((rule.delayMs / 1_000).toFixed(1))} s` : `${rule.delayMs} ms`}` : '';
  if (rule.action === 'delay') return wait;
  const effect = {
    respond: `→ ${rule.status ?? 200}`,
    modify: `→ ${[rule.status !== undefined && `status ${rule.status}`, rule.headers && 'headers', rule.body !== undefined && 'body'].filter(Boolean).join(', ')} changed`,
    fail: 'fails',
    block: 'blocked',
  }[rule.action];
  return wait ? `${effect}, ${wait}` : effect;
}

/** Whether a rule is for every request, which is rarely meant. */
export function matchesEverything(match: MockMatch): boolean {
  if (match.kind === 'glob') return /^(?:[a-z*]*:\/\/)?[*/]*$/i.test(match.url);
  return match.kind === 'contains' && /^(?:https?:)?\/{0,2}$/i.test(match.url);
}

function isJson(text: string): boolean {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[' && start !== '"') return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function isWhole(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Headers of a real answer that say how it was sent, or that a page is not given: no use in a made-up one. */
const SENDING = /^(?:content-length|content-encoding|transfer-encoding|connection|keep-alive|date|server|etag|last-modified|set-cookie2?|vary|access-control-.*|x-powered-by|strict-transport-security|alt-svc)$/i;

/**
 * A rule to start from for a request already made: the same answer as it got, for its address without the query, and
 * without the origin when that is the page's own. `partial` when its body is not all there to copy.
 */
export function ruleFromRequest(
  entry: Pick<NetworkEntry, 'method' | 'url' | 'status' | 'responseHeaders' | 'responseBody'>,
  pageUrl?: string,
): { draft: MockDraft; partial: boolean } {
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i;
  const own = pageUrl !== undefined && origin.exec(pageUrl)?.[0].toLowerCase() === origin.exec(entry.url)?.[0].toLowerCase();
  const address = entry.url.split(/[?#]/, 1)[0]!;
  const headers = Object.fromEntries(Object.entries(entry.responseHeaders ?? {}).filter(([name]) => !SENDING.test(name)));
  const { responseBody: body } = entry;
  const whole = body?.kind === 'text' && !body.truncated;
  return {
    draft: {
      match: { kind: 'exact', url: own ? address.replace(origin, '') || '/' : address, method: [entry.method] },
      action: 'respond',
      status: entry.status !== undefined && entry.status >= 200 && entry.status <= 599 ? entry.status : 200,
      ...(Object.keys(headers).length > 0 && { headers }),
      ...(whole && body.text !== undefined && { body: body.text }),
    },
    partial: body !== undefined && !whole,
  };
}
