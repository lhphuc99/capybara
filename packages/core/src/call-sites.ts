import { CALL_SITE_FRAMES, MAX_CALL_SITES, MAX_CALL_SITES_PER_SECOND, type CodeSitePayload } from '@capybara-devtools/protocol';

/** Logs and requests differ in how many frames they keep and in being capped. */
export type SiteKind = 'console' | 'request';

/** What an event carries about where in the app's code it was made. */
export interface SiteRef {
  site?: number;
  siteSkipped?: true;
}

export interface CallSites {
  /**
   * The call site of the app's call that reached the SDK. `own` counts the SDK's frames between this call and the
   * app's code: the patch the app called, and any function between it and this call.
   */
  take(kind: SiteKind, own: number): SiteRef;
  /** Forgets every site, so each is defined again when next used: the server missed definitions the SDK sent. */
  forget(): void;
}

/** How the engine lets a stack be taken: see `take`. */
export type StackEngine = 'v8' | 'hermes' | 'other';

/**
 * Keys the stack of the call by its first `frames` frames without formatting them, for an engine where formatting a
 * stack is dear: Hermes (`hermesKeyer`, which only the React Native SDK bundles). The `skip` frames above the app's
 * are its caller's; its own frame is on top of them.
 */
export type StackKeyer = (skip: number, frames: number) => { key: string; text: () => string } | undefined;

export interface CallSiteOptions {
  engine?: StackEngine;
  /** Keys logs on Hermes; without it they read the whole stack, as requests do. */
  keyer?: StackKeyer;
  max?: number;
  perSecond?: number;
  now?: () => number;
}

export const NO_SITE: SiteRef = {};
const SKIPPED: SiteRef = { siteSkipped: true };

/**
 * Takes the stack of the app's calls into the SDK and gives each distinct one an id, sending its text (`define`) the
 * first time. How the stack is taken depends on the engine, as phase 09 of the web-debugging plan measured:
 * - V8 takes as many frames as `Error.stackTraceLimit` says when the error is made, and pages set it high (Next.js
 *   dev: 50) or leave it at 10: the SDK sets it for the moment it makes its error, to its own frames and the kind's.
 * - JavaScriptCore keeps 100 frames, and writing its limit from code that runs hot stops working: left alone.
 * - Hermes reads no limit, and reading a whole stack costs it about 75 µs a log: a log's site is keyed by its first
 *   frames through `keyer` (`hermesKeyer`), formatted only when new. Requests are rarer, and a library's can be deep
 *   (axios: 29 frames): whole.
 * A key of fewer frames than the stack has is still safe: two calls that share it are sent as the same frames, so
 * the server maps them to the same place.
 */
export function callSites(define: (site: CodeSitePayload) => void, options: CallSiteOptions = {}): CallSites {
  const engine = options.engine ?? stackEngine();
  const { keyer } = options;
  const max = options.max ?? MAX_CALL_SITES;
  const perSecond = options.perSecond ?? MAX_CALL_SITES_PER_SECOND;
  const clock = options.now ?? Date.now;
  // Insertion order is use order: a site is moved to the end each time it is used, so the first is the stalest.
  const table = new Map<string, number>();
  let next = 0;
  let windowStart = -Infinity;
  let inWindow = 0;

  const idOf = (key: string, text: () => string): number => {
    let id = table.get(key);
    if (id !== undefined) {
      table.delete(key);
      table.set(key, id);
      return id;
    }
    id = ++next;
    table.set(key, id);
    if (table.size > max) table.delete(table.keys().next().value!);
    define({ id, stack: text() });
    return id;
  };

  return {
    take(kind, own) {
      try {
        if (kind === 'console') {
          const now = clock();
          if (now - windowStart >= 1_000) {
            windowStart = now;
            inWindow = 0;
          }
          if (++inWindow > perSecond) return SKIPPED;
        }
        const below = CALL_SITE_FRAMES[kind];
        // This function's frame, then the SDK's.
        const skip = own + 1;
        if (engine === 'hermes' && kind === 'console' && keyer) {
          const keyed = keyer(skip, below);
          return keyed ? { site: idOf(keyed.key, keyed.text) } : NO_SITE;
        }
        let stack: string | undefined;
        if (engine === 'v8') {
          const E = Error as { stackTraceLimit?: number };
          const saved = E.stackTraceLimit;
          E.stackTraceLimit = skip + below;
          try {
            stack = new Error().stack;
          } finally {
            E.stackTraceLimit = saved;
          }
        } else {
          stack = new Error().stack;
        }
        const text = framesBelow(stack, skip);
        return text ? { site: idOf(text, () => text) } : NO_SITE;
      } catch {
        return NO_SITE;
      }
    },
    forget() {
      table.clear();
    },
  };
}

/** The engine's way of taking stacks, told by what it has: Hermes its internals, V8 its stack API and format. */
export function stackEngine(): StackEngine {
  try {
    const hermes = (globalThis as { HermesInternal?: unknown }).HermesInternal;
    if (typeof hermes === 'object' && hermes !== null) return 'hermes';
    const E = Error as { captureStackTrace?: unknown; stackTraceLimit?: unknown };
    // JavaScriptCore has gained captureStackTrace too; only V8 writes frames as "    at …".
    if (typeof E.captureStackTrace === 'function' && typeof E.stackTraceLimit === 'number' && /\n\s+at /.test(new Error().stack ?? '')) return 'v8';
  } catch {
    // an engine that throws here is not one whose limit the SDK should touch
  }
  return 'other';
}

/** The frames of `stack` below the first `skip`, as text; V8 and Hermes start with a line naming the error. */
function framesBelow(stack: string | undefined, skip: number): string {
  if (typeof stack !== 'string') return '';
  const lines = stack.split('\n').filter((line) => line.trim() !== '');
  const first = lines[0];
  const header = first !== undefined && !first.includes('@') && !/^\s*at /.test(first) ? 1 : 0;
  return lines.slice(header + skip).join('\n');
}
