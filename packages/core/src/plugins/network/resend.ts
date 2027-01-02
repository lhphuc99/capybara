import { REDACTED, validateSend, type ResendCommands, type SendResult } from '@capybara-devtools/protocol';
import type { Plugin } from '../../client.js';
import { isXhrFetch } from './fetch.js';

/** What the patches of fetch and XHR ask of a request being made. */
export interface Resend {
  /** When Capybara had the app make it: what it started from. `id` is how the session knows it from now on. */
  claim(id: string): { of?: string } | undefined;
  /** Remembers the headers whose values the app hides from Capybara, to send them again. */
  keep(id: string, headers: Record<string, string>): void;
}

/** Requests whose hidden headers are remembered, the oldest forgotten first. */
const MAX_KEPT = 200;
/** A stream that has no end is read for this long. */
const READ_MS = 2 * 60_000;

/** `plugin` makes the requests Capybara asks for, through the app's own `fetch`; its name says that the app can. */
export function createResend(redactHeaders: readonly string[] = []): { resend: Resend; plugin: Plugin } {
  const hidden = new Set(redactHeaders.map((name) => name.toLowerCase()));
  const kept = new Map<string, Record<string, string>>();
  // Set while the app's fetch is called, which records the request before it returns.
  let asked: { of?: string; id?: string } | undefined;

  const resend: Resend = {
    claim(id) {
      if (!asked || asked.id !== undefined) return undefined;
      asked.id = id;
      return asked.of === undefined ? {} : { of: asked.of };
    },
    keep(id, headers) {
      if (hidden.size === 0) return;
      const values = Object.entries(headers).filter(([name]) => hidden.has(name.toLowerCase()));
      if (values.length === 0) return;
      kept.set(id, Object.fromEntries(values.map(([name, value]) => [name.toLowerCase(), value])));
      if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
    },
  };

  const send = (params: unknown): SendResult => {
    const checked = validateSend(params);
    if (!checked.ok) throw new Error(checked.error);
    const { url, method, body, form, credentials, of } = checked.request;
    const g = globalThis as { fetch?: typeof fetch; FormData?: typeof FormData };
    if (typeof g.fetch !== 'function') throw new Error('This app has no fetch to send it with');
    const headers: Record<string, string> = {};
    const withheld: string[] = [];
    for (const [name, value] of Object.entries(checked.request.headers)) {
      const real = value === REDACTED ? kept.get(of ?? '')?.[name.toLowerCase()] : value;
      if (real === undefined) withheld.push(name);
      else headers[name] = real;
    }
    let data: BodyInit | undefined = body;
    if (form) {
      const fields = new g.FormData!();
      for (const [name, value] of form) fields.append(name, value);
      data = fields;
    }
    const now: { of?: string; id?: string } = of === undefined ? {} : { of };
    asked = now;
    try {
      const answer = g.fetch(url, {
        method,
        headers,
        ...(data !== undefined && { body: data }),
        ...(credentials && { credentials }),
        // Asked for anew, and the app's cache left as it is. React Native's fetch would add a parameter to the address.
        ...(!isXhrFetch() && { cache: 'no-store' as const }),
      });
      Promise.resolve(answer).then(readThrough).catch(() => {});
    } catch (error) {
      // What the app would have been thrown is recorded with the request, when it was.
      if (now.id === undefined) throw error;
    } finally {
      asked = undefined;
    }
    return { ...(now.id !== undefined && { id: now.id }), ...(withheld.length > 0 && { withheld }) };
  };

  return { resend, plugin: { name: 'resend', commands: { send } satisfies { [M in keyof ResendCommands]: (params: any) => ResendCommands[M]['result'] } } };
}

/** As an app would: what of a stream is recorded is what is read of it. */
async function readThrough(response: Response): Promise<void> {
  const reader = response.body?.getReader?.();
  if (!reader) return;
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), READ_MS);
  try {
    while (!(await reader.read()).done);
  } finally {
    clearTimeout(timer);
  }
}
