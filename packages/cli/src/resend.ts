import { REDACTED, validateSend, type SendRequest, type SendResult } from '@capybara-devtools/protocol';

/** The app was asked to send it: how long its debugger has to tell of the request. */
const TOLD_WITHIN_MS = 3_000;

const sameUrl = (one: string, other: string) => plain(one) === plain(other);
function plain(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

/** Requests an app without the SDK is having sent for Capybara, until its debugger tells of them. */
export class ExpectedRequests {
  private readonly waiting: Array<{ url: string; method: string; of?: string; settle(id: string | undefined): void }> = [];

  /** Called before the app sends it; answers with the id it is told of by. */
  expect({ url, method, of }: SendRequest): Promise<string | undefined> {
    return new Promise((resolve) => {
      const one = {
        url,
        method,
        ...(of !== undefined && { of }),
        settle: (id: string | undefined) => {
          clearTimeout(timer);
          const at = this.waiting.indexOf(one);
          if (at >= 0) this.waiting.splice(at, 1);
          resolve(id);
        },
      };
      const timer = setTimeout(() => one.settle(undefined), TOLD_WITHIN_MS);
      timer.unref?.();
      this.waiting.push(one);
    });
  }

  /** Asked of each request the debugger tells of; `recorded` is false for one left out of the session. */
  claim(id: string, method: string, url: string, recorded = true): { of?: string } | undefined {
    const one = this.waiting.find((given) => given.method === method && sameUrl(given.url, url));
    if (!one) return undefined;
    one.settle(recorded ? id : undefined);
    return one.of === undefined ? {} : { of: one.of };
  }
}

/**
 * Has the app at the other end of `evaluate` send a request, through the `fetch` of its own. `pageUrl` is what a path
 * is of; `hidden` gives back the value of a header the app keeps from Capybara.
 */
export async function resendIn(
  expected: ExpectedRequests,
  params: unknown,
  options: { evaluate(expression: string): Promise<unknown>; pageUrl?: string; browser?: boolean; hidden?(id: string, name: string): string | undefined },
): Promise<SendResult> {
  const checked = validateSend(params);
  if (!checked.ok) throw new Error(checked.error);
  const { url, headers, ...rest } = checked.request;
  const absolute = url.startsWith('/') ? options.pageUrl && new URL(url, options.pageUrl).href : url;
  if (!absolute) throw new Error('Give the whole address: an app has no origin of its own');
  const sent: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const real = value === REDACTED ? options.hidden?.(rest.of ?? '', name.toLowerCase()) : value;
    if (real === undefined) withheld.push(name);
    else sent[name] = real;
  }
  const request = { ...rest, url: absolute, headers: sent };
  const told = expected.expect(request);
  const failed = await options.evaluate(`(${sendInApp.toString()})(${JSON.stringify({ ...request, noStore: options.browser === true })})`);
  if (typeof failed === 'string') throw new Error(failed);
  const id = await told;
  return { ...(id !== undefined && { id }), ...(withheld.length > 0 && { withheld }) };
}

/** Self-contained, evaluated in the app: says why the request could not be made, if it could not. */
function sendInApp({ url, method, headers, body, form, credentials, noStore }: SendRequest & { noStore: boolean }): string | undefined {
  try {
    let data: string | FormData | undefined = body;
    if (form) {
      const fields = new FormData();
      form.forEach((field) => {
        fields.append(field[0], field[1]);
      });
      data = fields;
    }
    const init: RequestInit & { cache?: string } = { method, headers };
    if (data !== undefined) init.body = data;
    if (credentials) init.credentials = credentials;
    // React Native's fetch would add a parameter to the address.
    if (noStore) init.cache = 'no-store';
    fetch(url, init).then(
      // Read to its end, as an app would.
      (response) => {
        const reader = response.body?.getReader?.();
        if (!reader) return;
        const end = Date.now() + 120_000;
        const next = (): unknown => reader.read().then(({ done }) => (done ? undefined : Date.now() > end ? reader.cancel() : next()));
        Promise.resolve(next()).catch(() => {});
      },
      () => {},
    );
    return undefined;
  } catch (error) {
    return String(error);
  }
}
