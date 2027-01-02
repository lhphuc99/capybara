import { mockHeaders, streamFormat, type MockRule } from '@capybara-devtools/protocol';
import { abortReason, isSafari, type FetchCall, type Mocks } from './mock.js';
import { restoreIdentity } from './stream.js';

/** A response with one of these has no body, and `new Response` throws when given one. */
const BODILESS = new Set([204, 205, 304]);

/** Answers a fetch as its rule says. */
export async function answerFetch(rule: MockRule, call: FetchCall, mocks: Mocks, skip: (why: string) => void): Promise<Response> {
  const { signal } = call;
  const answers = rule.action === 'respond' || rule.action === 'fail' || rule.action === 'block';
  if (answers) call.check();
  // An app may abort right after it calls fetch.
  await Promise.resolve();
  if (signal?.aborted) throw abortReason(signal);
  if (rule.delayMs) {
    await mocks.wait(rule, signal);
    if (rule.action !== 'delay' && !mocks.holds(rule)) {
      skip('The rule was turned off while the request waited.');
      return call.send();
    }
  }
  if (rule.action === 'fail' || rule.action === 'block') throw new TypeError(networkErrorMessage());
  if (rule.action === 'delay') return call.send();
  if (rule.action === 'modify') return modify(rule, await call.send(), skip);
  const bodiless = BODILESS.has(rule.status ?? 200) || call.method === 'HEAD';
  const response = new Response(bodiless ? null : (rule.body ?? null), {
    status: rule.status ?? 200,
    statusText: rule.statusText ?? '',
    headers: mockHeaders(rule),
  });
  return identify(response, { url: call.url.split('#', 1)[0]!, type: sameOrigin(call.url) ? 'basic' : 'cors', redirected: false });
}

async function modify(rule: MockRule, real: Response, skip: (why: string) => void): Promise<Response> {
  if (real.type === 'opaque' || real.type === 'opaqueredirect') {
    skip('The browser keeps this answer from the page (no-cors), so there is nothing to change.');
    return real;
  }
  const headers = new Headers(real.headers);
  if (rule.body !== undefined && streamFormat(headers.get('content-type') ?? undefined) === 'sse') {
    skip('An event stream cannot be given another body.');
    return real;
  }
  const status = rule.status ?? real.status;
  let body: BodyInit | null = null;
  if (rule.body !== undefined) {
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (!BODILESS.has(status)) body = rule.body;
  } else if (!BODILESS.has(status)) {
    // React Native's Response takes no stream.
    body = 'body' in Response.prototype ? real.body : await real.text();
  }
  for (const [name, value] of Object.entries(rule.headers ?? {})) headers.set(name, value);
  const changed = new Response(body, {
    status,
    statusText: rule.statusText ?? (status === real.status ? real.statusText : ''),
    headers,
  });
  // The server's answer is no longer read by anyone.
  if (body !== real.body) real.body?.cancel().catch(() => {});
  return identify(changed, real);
}

/** What a response the app builds does not have: where it came from. Its clones keep it too. */
function identify(response: Response, from: Pick<Response, 'url' | 'type' | 'redirected'>): Response {
  restoreIdentity(response, { url: from.url, type: from.type, redirected: from.redirected, headers: response.headers }, { failed: false, error: undefined }, undefined);
  return response;
}

function sameOrigin(url: string): boolean {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return origin !== undefined && (url === origin || url.startsWith(`${origin}/`));
}

/** Each engine words it its own way, and apps show or compare it. */
function networkErrorMessage(): string {
  const g = globalThis as { navigator?: { product?: string; userAgent?: string } };
  if (g.navigator?.product === 'ReactNative') return 'Network request failed';
  const agent = g.navigator?.userAgent ?? '';
  if (/Firefox\//.test(agent)) return 'NetworkError when attempting to fetch resource.';
  if (isSafari()) return 'Load failed';
  return 'Failed to fetch';
}
