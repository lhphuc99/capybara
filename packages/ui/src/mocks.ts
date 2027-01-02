import { CHROME_SDK, isFlutterSession, perfAppKey, type MockBook, type MockDraft, type MockOp, type MockRule } from '@capybara-devtools/protocol';
import { mockCommand } from './connection';
import { useKept } from './keep';
import type { SendForm } from './resend';
import { useStore, type NetworkEntry, type SessionState } from './store';
import { showToast } from './toast';

const NONE: MockBook = { rules: [] };

/** What is beside the requests in place of the details of one: the app's mock rules, one being written, or a request to send. */
export type SidePane = null | 'list' | { form: MockForm } | { send: SendForm };

/** A rule as its fields are typed. */
export interface MockForm {
  /** The rule being edited; none for a new one. */
  ruleId?: string;
  method: string;
  url: string;
  kind: MockRule['match']['kind'];
  action: MockRule['action'];
  status: string;
  headers: string;
  body: string;
  delay: string;
  times: string;
  /** Said above the fields, as that the request's body was not all there to copy. */
  note?: string;
}

/** The same whichever session is shown: a reload, which one often tries a rule with, is a new one. */
export const useSidePane = () => useKept<SidePane>('network:mocks', null);

/** Which mocked requests the list is narrowed to: all of them, or those of one rule. */
export const useMockFilter = () => useKept<'all' | { rule: string; label: string } | null>('network:mock-filter', null);

export interface MocksOfSession {
  book: MockBook;
  /** Rules on now. */
  on: number;
  /** Something that reads the app can mock its requests. */
  supported: boolean;
  /** This viewer may change rules. */
  allowed: boolean;
  /** By Capybara's Chrome rather than the SDK in the page. */
  inChrome: boolean;
}

export function useMocks(session: SessionState): MocksOfSession {
  const { info } = session.meta;
  const book = useStore((state) => state.mocks[perfAppKey(info)]) ?? NONE;
  const allowed = useStore((state) => state.server?.mock === true);
  return {
    book,
    on: book.off ? 0 : book.rules.filter((rule) => rule.enabled).length,
    supported: info.plugins?.includes('mock') === true,
    allowed,
    inChrome: info.sdk.name === CHROME_SDK || info.plugins?.includes('browser') === true,
  };
}

/** Apps whose requests could be mocked with another SDK, or already are: the others are not told of it. */
export const mayMock = (session: SessionState, mocks: MocksOfSession) => mocks.supported || mocks.book.rules.length > 0 || !isFlutterSession(session.meta.info);

/** Whether a rule can be for a request like this one. */
export function isMockable(entry: NetworkEntry, { supported, inChrome }: MocksOfSession): boolean {
  if (!supported || entry.socket || entry.oneWay || entry.observed) return false;
  return inChrome ? entry.initiator !== 'eventsource' : entry.initiator === 'fetch' || entry.initiator === 'xhr';
}

/** Asks for a change and says why it was refused, if it was. */
export async function changeMocks(session: SessionState, op: MockOp): Promise<MockRule | undefined> {
  try {
    return await mockCommand(session.meta.info.id, op);
  } catch (error) {
    showToast((error as Error).message);
    throw error;
  }
}

export const emptyForm: MockForm = { method: '', url: '', kind: 'contains', action: 'respond', status: '200', headers: '', body: '', delay: '', times: '' };

export function formOf(rule: MockDraft, extra: Pick<MockForm, 'ruleId' | 'note'> = {}): MockForm {
  return {
    ...extra,
    method: rule.match.method?.join(', ') ?? '',
    url: rule.match.url,
    kind: rule.match.kind,
    action: rule.action,
    status: rule.status === undefined ? '' : String(rule.status),
    headers: headerLines(rule.headers),
    body: pretty(rule.body ?? ''),
    delay: rule.delayMs === undefined ? '' : String(rule.delayMs),
    times: rule.times === undefined ? '' : String(rule.times),
  };
}

/** Headers as they are typed, one a line. */
export const headerLines = (headers: Record<string, string> = {}) =>
  Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');

export const headersOf = (lines: string): Record<string, string> =>
  Object.fromEntries(
    lines
      .split('\n')
      .filter((line) => line.trim())
      .map((line): [string, string] => {
        const colon = line.indexOf(':');
        return colon < 0 ? [line.trim(), ''] : [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
      }),
  );

/** What the fields say, for `validateRule` to check: a number that is none stays wrong rather than being left out. */
export function draftOf(form: MockForm, before?: MockRule): MockDraft {
  const number = (text: string) => (text.trim() === '' ? undefined : Number(text));
  const answers = form.action === 'respond' || form.action === 'modify';
  const delayMs = number(form.delay);
  const times = number(form.times);
  const status = number(form.status);
  const headers = headersOf(form.headers);
  return {
    ...(form.ruleId && { id: form.ruleId, enabled: true }),
    match: { kind: form.kind, url: form.url, ...(form.method.trim() && { method: form.method.split(/[\s,]+/).filter(Boolean) }) },
    action: form.action,
    ...(delayMs !== undefined && { delayMs }),
    ...(times !== undefined && { times }),
    ...(answers && status !== undefined && { status }),
    ...(answers && Object.keys(headers).length > 0 && { headers }),
    // An empty body changes nothing of a real answer, unless the rule already said so.
    ...(answers && (form.body !== '' || (form.action === 'modify' && before?.body === '')) && { body: compact(form.body) }),
    ...(before?.note && { note: before.note }),
    by: 'ui',
  };
}

/** Past this a body is left as it came: indenting it would make the field slow to type in. */
const MAX_PRETTY = 64 * 1024;

export function pretty(text: string): string {
  if (text.length > MAX_PRETTY || !/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** JSON goes out as APIs send it, without the indentation it is edited with. */
export function compact(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}
