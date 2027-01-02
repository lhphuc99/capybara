import { mockHeaders, validateRule, type MockDraft, type MockRule } from './mock.js';

// A set of mock rules as a file: written to be read, edited and committed by people, so a JSON body is JSON in it.

const VERSION = 1;

/** A rule as the file has it; the first that matches a request wins. */
interface FileRule {
  url: string;
  method?: string | string[];
  /** How `url` is compared; `exact` when missing. */
  match?: 'exact' | 'contains' | 'glob';
  /** `respond` when missing. */
  action?: string;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  /** The body as JSON, or as text in `body`. */
  json?: unknown;
  body?: string;
  delayMs?: number;
  times?: number;
  note?: string;
  enabled?: false;
}

/** `app` is the app the rules are for, by its name in Capybara. */
export function writeMockFile(rules: readonly MockRule[], app?: string): string {
  const file = {
    capybaraMocks: VERSION,
    ...(app && { app }),
    rules: rules.map((rule): FileRule => {
      const { url, kind, method } = rule.match;
      const json = rule.body === undefined ? undefined : asJson(rule.body);
      return {
        url,
        ...(kind !== 'exact' && { match: kind }),
        ...(method && { method: method.length === 1 ? method[0]! : method }),
        action: rule.action,
        ...(rule.status !== undefined && { status: rule.status }),
        ...(rule.statusText !== undefined && { statusText: rule.statusText }),
        ...(rule.headers && { headers: rule.headers }),
        ...(json !== undefined ? { json } : rule.body !== undefined && { body: rule.body }),
        ...(rule.delayMs !== undefined && { delayMs: rule.delayMs }),
        ...(rule.times !== undefined && { times: rule.times }),
        ...(rule.note && { note: rule.note }),
        ...(!rule.enabled && { enabled: false as const }),
      };
    }),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The rules of a file, or what is wrong with it, in words for whoever edited it. */
export function readMockFile(text: string): { ok: true; app?: string; rules: MockDraft[] } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  let file: { capybaraMocks?: unknown; app?: unknown; rules?: unknown } | null;
  try {
    // Editors on Windows may put a byte order mark first.
    file = JSON.parse(text.replace(/^\ufeff/, '')) as typeof file;
  } catch (error) {
    return fail(`It is not JSON: ${(error as Error).message}`);
  }
  if (typeof file !== 'object' || file === null || typeof file.capybaraMocks !== 'number' || !Array.isArray(file.rules)) return fail('It is not a file of Capybara mocks');
  if (file.capybaraMocks > VERSION) return fail('A newer Capybara wrote it: update this one');
  const rules: MockDraft[] = [];
  for (const [index, given] of file.rules.entries()) {
    const where = `Rule ${index + 1}`;
    if (typeof given !== 'object' || given === null || Array.isArray(given)) return fail(`${where} is not an object`);
    const { url, match = 'exact', method, action = 'respond', json, body, enabled, ...rest } = given as FileRule;
    if (json !== undefined && body !== undefined) return fail(`${where} has both json and body: keep one`);
    const text = json === undefined ? body : JSON.stringify(json);
    const checked = validateRule({
      ...rest,
      match: { kind: match, url, ...(method !== undefined && { method: Array.isArray(method) ? method : [method] }) },
      action,
      ...(text !== undefined && { body: text }),
      ...(enabled === false && { enabled }),
      id: undefined,
      by: undefined,
    });
    if (!checked.ok) return fail(`${where}${typeof url === 'string' ? ` (${url.slice(0, 80)})` : ''}: ${checked.error}`);
    const { rule } = checked;
    // `true` or `7` on its own would be told for text.
    if (json !== undefined && rule.action === 'respond' && !/json/.test(mockHeaders(rule)['content-type'] ?? 'json')) rule.headers = { 'content-type': 'application/json', ...rule.headers };
    rules.push(rule);
  }
  return { ok: true, ...(typeof file.app === 'string' && file.app && { app: file.app }), rules };
}

/** `shop.mocks.json`, from the app's name. */
export function mockFileName(app: string): string {
  const name = app.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\d]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60);
  return `${name || 'capybara'}.mocks.json`;
}

/** An object or a list that comes out of JSON as it went in; anything else, as a number past 2^53, stays text. */
function asJson(body: string): unknown {
  if (!/^\s*[[{]/.test(body)) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return JSON.stringify(value) === body ? value : undefined;
  } catch {
    return undefined;
  }
}
