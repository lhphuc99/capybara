import { mockRules, ruleSummary, type MockBook, type MockRule } from '@capybara-devtools/protocol';
import type { Plugin, PluginContext } from '../../client.js';

/** Where the rules are kept for the page's next load, read at once: its first requests go out before Capybara answers. */
export interface MockStore {
  read(): string | null;
  write(text: string | null): void;
}

export interface MockOptions {
  /** What answers the requests; a promise where it is loaded only once there are rules. */
  answers: () => MockAnswers | Promise<MockAnswers>;
  store?: MockStore;
  /** Rules Capybara has not confirmed for this long are dropped: it stopped, and nobody would see they still apply. */
  confirmWithin?: number;
}

export interface FetchCall {
  /** Absolute. */
  url: string;
  method: string;
  signal: AbortSignal | undefined;
  /** Runs the real one. */
  send(): Promise<Response>;
  /** Throws what fetch rejects with when its arguments are wrong, and uses a Request's body up as fetch does. */
  check(): void;
}

export interface XhrCall {
  url: string;
  method: string;
  hasBody: boolean;
  /** The real ones. */
  send(): void;
  abort(): void;
  /** The rule did not apply, with why; the real answer goes to the app. */
  skip(why: string): void;
}

/** An XHR a rule holds, answered or changes, until it is opened again. */
export interface MockedXhr {
  /** In place of the real one's, which knows of no request; missing when the browser sent it. */
  abort?(): void;
  /** It is opened again: what the rule put on it goes, and nothing of the last request follows. True when the browser,
   * which never sent it, takes it for opened still and will not say it is. */
  release(): boolean;
}

/** How a platform answers requests as rules say. */
export interface MockAnswers {
  /** `skip` is told why when the rule cannot apply, and the real answer goes to the app. */
  fetch(rule: MockRule, call: FetchCall, mocks: Mocks, skip: (why: string) => void): Promise<Response>;
  /** `keep` is given what stands for the request before its first event, as a handler may already abort it. */
  xhr(rule: MockRule, xhr: XMLHttpRequest, call: XhrCall, mocks: Mocks, keep: (one: MockedXhr | undefined) => void): void;
}

/** A page's mock rules, for the patches of fetch and XHR. */
export interface Mocks {
  /** The rule for a request being made now. */
  take(request: { url: string; method: string }): MockRule | undefined;
  /** Waits as the rule says, and no longer once it is turned off; `signal` ends the wait with its reason. */
  wait(rule: MockRule, signal?: AbortSignal): Promise<void>;
  /** Whether the rule still applies, asked after a wait. */
  holds(rule: MockRule): boolean;
  /** What answers requests, once it is loaded. */
  answers(): MockAnswers | Promise<MockAnswers>;
  /** Tells viewers what became of a request. */
  mark(ctx: PluginContext, id: string, rule: MockRule, skipped?: string): void;
}

export const CONFIRM_MOCKS_MS = 5_000;
/** A rule with a longer body is not kept for the next load: it comes from Capybara again, a moment later. */
const MAX_KEPT_BODY = 16 * 1024;

/** What keeps the rules; `plugin` is how they reach it, and its name how Capybara knows the app takes them. */
export function createMocks(options: MockOptions): { mocks: Mocks; plugin: Plugin } {
  const { store, confirmWithin = CONFIRM_MOCKS_MS } = options;
  const rules = mockRules();
  const waiting = new Set<{ rule: MockRule; stop: () => void }>();
  let warn: ((text: string) => void) | undefined;
  /** When rules nobody confirmed are dropped. Checked too when a request is made: a hidden page's timers run late. */
  let deadline: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let told = false;

  const holds = (rule: MockRule) => {
    const { rules: list, off } = rules.book();
    const now = list.find((one) => one.id === rule.id);
    // One used up, as it may be by this very request, still holds for the requests it took.
    return !off && now !== undefined && now.at === rule.at && (now.enabled || (now.times !== undefined && (now.used ?? 0) >= now.times));
  };
  const set = (book: MockBook) => {
    rules.set(book);
    for (const one of [...waiting]) if (!holds(one.rule)) one.stop();
  };
  const save = () => {
    try {
      const { rules: list, off } = rules.book();
      const kept = off ? [] : list.filter((rule) => rule.enabled && (rule.body?.length ?? 0) <= MAX_KEPT_BODY);
      store?.write(kept.length > 0 ? JSON.stringify({ rules: kept }) : null);
    } catch {
      // Storage that is full or blocked: the rules last as long as the page.
    }
  };
  const confirmed = () => {
    deadline = undefined;
    clearTimeout(timer);
  };
  const drop = () => {
    const count = rules.book().rules.length;
    const applied = rules.active();
    confirmed();
    set({ rules: [] });
    save();
    if (applied) warn?.(`[capybara] Capybara is not running any more, so its ${count === 1 ? 'mock rule no longer applies' : `${count} mock rules no longer apply`} to this page.`);
  };
  const expect = () => {
    if (deadline !== undefined || rules.book().rules.length === 0) return;
    deadline = Date.now() + confirmWithin;
    timer = setTimeout(drop, confirmWithin);
  };

  let answers: MockAnswers | Promise<MockAnswers> | undefined;
  const load = () => {
    if (answers) return answers;
    answers = options.answers();
    if (isPromise(answers)) {
      answers.then(
        (loaded) => (answers = loaded),
        // Tried again for the next request.
        () => (answers = undefined),
      );
    }
    return answers;
  };

  const mocks: Mocks = {
    holds,
    answers: load,
    take(request) {
      if (!rules.active()) return undefined;
      if (deadline !== undefined && Date.now() >= deadline) {
        drop();
        return undefined;
      }
      const rule = rules.take(request);
      // Reloaded before Capybara has counted this use, the page would take the rule once more.
      if (rule?.times !== undefined) save();
      return rule;
    },
    wait(rule, signal) {
      return new Promise((resolve, reject) => {
        const end = () => {
          clearTimeout(wake);
          signal?.removeEventListener('abort', abort);
          waiting.delete(one);
        };
        const abort = () => {
          end();
          reject(isSafari() ? namedError('AbortError', 'Fetch is aborted') : abortReason(signal!));
        };
        const one = {
          rule,
          stop: () => {
            end();
            resolve();
          },
        };
        const wake = setTimeout(one.stop, rule.delayMs);
        signal?.addEventListener('abort', abort);
        waiting.add(one);
      });
    },
    mark(ctx, id, rule, why) {
      ctx.emit('network.mock', { id, rule: rule.id, action: why === undefined ? rule.action : 'skipped', label: ruleSummary(rule), ...(why !== undefined && { why }) });
    },
  };

  const plugin: Plugin = {
    name: 'mock',
    setup(ctx) {
      warn = (text) => ctx.console.warn(text);
      try {
        const kept = store?.read();
        const book = kept ? (JSON.parse(kept) as MockBook) : undefined;
        if (Array.isArray(book?.rules)) {
          rules.set(book);
          load();
          expect();
        }
      } catch {
        // unreadable: Capybara sends them again
      }
      return () => {
        warn = undefined;
        confirmed();
        set({ rules: [] });
        save();
      };
    },
    mocks(book) {
      if (!book) return expect();
      confirmed();
      set({ rules: book.rules, ...(book.off && { off: true }) });
      save();
      if (!rules.active()) return;
      load();
      if (told) return;
      told = true;
      const count = book.rules.filter((rule) => rule.enabled).length;
      warn?.(`[capybara] ${count === 1 ? 'A mock rule changes' : `${count} mock rules change`} what this page gets for its requests. Capybara's Network tab lists ${count === 1 ? 'it' : 'them'}.`);
    },
    commands: { status: () => ({ ...rules.book(), unconfirmed: deadline !== undefined }) },
  };
  return { mocks, plugin };
}

/** Not by its class: a library may have put its own Promise in place of the one `import()` gives, as Angular's zone.js does. */
export function isPromise<T extends object>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown }).then === 'function';
}

/** Safari rejects a fetch on its way with an error of its own, whatever reason its signal has. */
export function isSafari(): boolean {
  const agent = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? '';
  return /AppleWebKit\//.test(agent) && !/Chrom(?:e|ium)\//.test(agent);
}

/** What fetch rejects with once its signal is aborted. */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? namedError('AbortError', 'The operation was aborted.');
}

export function namedError(name: string, message: string): Error {
  const Native = (globalThis as { DOMException?: typeof DOMException }).DOMException;
  return Native ? new Native(message, name) : Object.assign(new Error(message), { name });
}
