import { mockHeaders, mockRules, ruleSummary, type MockBook, type MockMatch, type MockRule, type NetworkMockPayload } from '@capybara-devtools/protocol';
import { debug } from './debug.js';

/** What Capybara reads of `Fetch.requestPaused`: a request about to go out, or its answer about to reach the page. */
export interface PausedRequest {
  requestId: string;
  request: { url: string; urlFragment?: string; method: string; headers?: Record<string, string> };
  frameId?: string;
  resourceType?: string;
  /** The request's id in the Network domain; the same for each hop of a redirect. */
  networkId?: string;
  /** An earlier hop led here. */
  redirectedRequestId?: string;
  responseStatusCode?: number;
  responseStatusText?: string;
  responseErrorReason?: string;
  responseHeaders?: Array<{ name: string; value: string }>;
}

export interface MockHost {
  call<T = unknown>(method: string, params: object, sessionId: string): Promise<T>;
  /** Requests that are nobody's to change, e.g. those to Capybara itself. */
  leave(paused: PausedRequest): boolean;
  /** Tells of a request a rule applied to, or could not. */
  mark(networkId: string | undefined, mock: Omit<NetworkMockPayload, 'id'>): void;
}

/** Targets whose own requests can be mocked. Not a service worker's: what it is given it may keep in its caches for good. */
const TARGETS = new Set(['page', 'iframe', 'worker', 'shared_worker']);
const BODILESS = new Set([204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Applies an app's mock rules to everything a tab loads, in the browser: images, scripts and documents as well as fetch
 * and XHR, from the first request of a page load. The `Fetch` domain is on only while a rule is, as it takes every
 * request of the tab through the browser process. A paused request waits for an answer for as long as Capybara is
 * connected (spike 15), so each gets one at once, and the browser lets them all go when it is not.
 */
export class ChromeMock {
  private readonly rules = mockRules();
  private readonly sessions = new Set<string>();
  /** The patterns in force, as JSON; empty while the domain is off. */
  private patterns = '';
  /** Requests whose answer a rule changes, until it comes. */
  private readonly changing = new Map<string, MockRule>();
  private readonly waiting = new Set<{ rule: MockRule; stop: () => void }>();

  constructor(private readonly host: MockHost) {}

  get active(): boolean {
    return this.patterns !== '';
  }

  book(): MockBook {
    return this.rules.book();
  }

  async set(book: MockBook): Promise<void> {
    this.rules.set(book);
    for (const one of [...this.waiting]) if (!this.holds(one.rule)) one.stop();
    const patterns = book.off ? [] : fetchPatterns(book.rules.filter((rule) => rule.enabled));
    const next = patterns.length > 0 ? JSON.stringify(patterns) : '';
    if (next === this.patterns) return;
    this.patterns = next;
    await Promise.all([...this.sessions].map((sessionId) => this.apply(sessionId)));
  }

  /** A target of the tab, before it runs: its first requests are mocked too. */
  attach(sessionId: string, type: string): Array<Promise<unknown>> {
    if (!TARGETS.has(type)) return [];
    this.sessions.add(sessionId);
    return this.active ? [this.apply(sessionId)] : [];
  }

  detach(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Lets everything go: the browser sends what is still held on its own once the domain is off. */
  async stop(): Promise<void> {
    await this.set({ rules: [] });
    this.sessions.clear();
  }

  private async apply(sessionId: string): Promise<void> {
    await (this.patterns
      ? this.host.call('Fetch.enable', { patterns: JSON.parse(this.patterns) }, sessionId)
      : this.host.call('Fetch.disable', {}, sessionId)
    ).catch((error: unknown) => debug('Could not mock the requests of a tab', error));
  }

  private holds(rule: MockRule): boolean {
    const { rules, off } = this.rules.book();
    const now = rules.find((one) => one.id === rule.id);
    return !off && now !== undefined && now.at === rule.at && (now.enabled || (now.times !== undefined && (now.used ?? 0) >= now.times));
  }

  async onPaused(paused: PausedRequest, sessionId: string): Promise<void> {
    const go = (extra: object = {}) => this.host.call('Fetch.continueRequest', { requestId: paused.requestId, ...extra }, sessionId);
    try {
      await this.answer(paused, sessionId, go);
    } catch (error) {
      // Gone meanwhile, as with its page, or Chrome would not take the answer: the real one then.
      debug(`Could not mock ${paused.request.url}`, error);
      await go().catch(() => {});
    }
  }

  private async answer(paused: PausedRequest, sessionId: string, go: (extra?: object) => Promise<unknown>): Promise<unknown> {
    const key = paused.networkId ?? paused.requestId;
    if (paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined) {
      const rule = this.changing.get(key);
      const redirect = REDIRECTS.has(paused.responseStatusCode ?? 0);
      if (!rule || redirect || paused.responseErrorReason !== undefined) {
        if (!redirect) this.changing.delete(key);
        return go();
      }
      this.changing.delete(key);
      return this.change(rule, paused, sessionId, go);
    }
    if (this.host.leave(paused)) return go();
    // A rule is for the request the page made; where its server sends it on is part of the real answer.
    if (paused.redirectedRequestId) return go(this.changing.has(key) ? { interceptResponse: true } : {});
    const { url, method } = paused.request;
    if (method === 'OPTIONS') {
      const asked = headerOf(paused.request.headers, 'access-control-request-method');
      const rule = asked && this.rules.peek({ url, method: asked });
      // The server behind a made-up answer is never asked, not even whether it may be.
      if (rule && rule.action === 'respond') return this.allow(paused, sessionId);
    }
    const rule = this.rules.take({ url, method });
    if (!rule) return go();
    const mark = (why?: string) => this.host.mark(paused.networkId, { rule: rule.id, action: why === undefined ? rule.action : 'skipped', label: ruleSummary(rule), ...(why !== undefined && { why }) });
    mark();
    if (rule.delayMs) {
      await this.wait(rule);
      if (!this.holds(rule)) {
        if (rule.action !== 'delay') mark('The rule was turned off while the request waited.');
        return go();
      }
    }
    switch (rule.action) {
      case 'respond': {
        const status = rule.status ?? 200;
        const body = BODILESS.has(status) ? undefined : rule.body;
        return this.host.call(
          'Fetch.fulfillRequest',
          {
            requestId: paused.requestId,
            responseCode: status,
            ...(rule.statusText && { responsePhrase: rule.statusText }),
            responseHeaders: [...list(mockHeaders(rule)), ...this.cors(paused, rule.headers ?? {})],
            ...(body !== undefined && { body: base64(body) }),
          },
          sessionId,
        );
      }
      case 'fail':
      case 'block':
        return this.host.call('Fetch.failRequest', { requestId: paused.requestId, errorReason: rule.action === 'block' ? 'BlockedByClient' : 'Failed' }, sessionId);
      case 'modify':
        this.changing.set(key, rule);
        return go({ interceptResponse: true });
      default:
        return go();
    }
  }

  private async change(rule: MockRule, paused: PausedRequest, sessionId: string, go: () => Promise<unknown>): Promise<unknown> {
    const skip = (why: string) => {
      this.host.mark(paused.networkId, { rule: rule.id, action: 'skipped', label: ruleSummary(rule), why });
      return go();
    };
    const status = rule.status ?? paused.responseStatusCode!;
    const changed = Object.keys(rule.headers ?? {}).map((name) => name.toLowerCase());
    const dropped = new Set([...changed, ...(rule.body !== undefined || BODILESS.has(status) ? ['content-length', 'content-encoding', 'transfer-encoding'] : [])]);
    const headers = [...(paused.responseHeaders ?? []).filter(({ name }) => !dropped.has(name.toLowerCase())), ...list(rule.headers ?? {})];
    const phrase = rule.statusText ?? (status === paused.responseStatusCode ? paused.responseStatusText : undefined);
    const answer = { requestId: paused.requestId, responseCode: status, ...(phrase && { responsePhrase: phrase }), responseHeaders: headers };
    if (BODILESS.has(status)) return this.host.call('Fetch.fulfillRequest', answer, sessionId);
    // Its body goes on as it comes, a stream's too.
    if (rule.body === undefined) return this.host.call('Fetch.continueResponse', answer, sessionId);
    if (/^text\/event-stream/i.test(headerOf(Object.fromEntries((paused.responseHeaders ?? []).map(({ name, value }) => [name, value])), 'content-type') ?? '')) {
      return skip('An event stream cannot be given another body.');
    }
    return this.host.call('Fetch.fulfillRequest', { ...answer, body: base64(rule.body) }, sessionId);
  }

  /** What a page of another origin needs to be let see a made-up answer, unless the rule says something of its own. */
  private cors(paused: PausedRequest, own: Record<string, string>): Array<{ name: string; value: string }> {
    const origin = headerOf(paused.request.headers, 'origin');
    if (!origin || origin === originOf(paused.request.url) || headerOf(own, 'access-control-allow-origin') !== undefined) return [];
    const names = Object.keys(own);
    return list({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      ...(names.length > 0 && { 'Access-Control-Expose-Headers': names.join(', ') }),
    });
  }

  private allow(paused: PausedRequest, sessionId: string): Promise<unknown> {
    const { headers } = paused.request;
    return this.host.call(
      'Fetch.fulfillRequest',
      {
        requestId: paused.requestId,
        responseCode: 204,
        responseHeaders: list({
          'Access-Control-Allow-Origin': headerOf(headers, 'origin') ?? '*',
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': headerOf(headers, 'access-control-request-method') ?? '*',
          'Access-Control-Allow-Headers': headerOf(headers, 'access-control-request-headers') ?? '*',
          ...(headerOf(headers, 'access-control-request-private-network') && { 'Access-Control-Allow-Private-Network': 'true' }),
        }),
      },
      sessionId,
    );
  }

  private wait(rule: MockRule): Promise<void> {
    return new Promise((resolve) => {
      const one = {
        rule,
        stop: () => {
          clearTimeout(timer);
          this.waiting.delete(one);
          resolve();
        },
      };
      const timer = setTimeout(one.stop, rule.delayMs);
      timer.unref?.();
      this.waiting.add(one);
    });
  }
}

/**
 * The patterns that pause the requests some rule may be for. Chrome's are globs over the whole URL, so they only sift:
 * each paused request is matched again with the rules' own way.
 */
export function fetchPatterns(rules: readonly Pick<MockRule, 'match'>[]): Array<{ urlPattern: string }> {
  return [...new Set(rules.flatMap((rule) => patternsOf(rule.match)))].map((urlPattern) => ({ urlPattern }));
}

function patternsOf({ kind, url }: MockMatch): string[] {
  const text = url.replace(/[\\?]/g, '\\$&');
  const glob = kind === 'glob' ? text : text.replace(/\*/g, '\\*');
  if (kind === 'contains') return [`*${glob}*`];
  const whole = url.startsWith('/') ? `*${glob}` : glob;
  return url.includes('?') ? [whole] : [whole, `${whole}\\?*`];
}

const list = (headers: Record<string, string>) => Object.entries(headers).map(([name, value]) => ({ name, value }));

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  return Object.entries(headers ?? {}).find(([one]) => one.toLowerCase() === name)?.[1];
}

export function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}
