import { isUnhandledRejection, type LogLevel, type LogPayload, type SerializedValue } from '@capybara-devtools/protocol';
import { NO_SITE, type SiteRef } from '../call-sites.js';
import type { Plugin } from '../client.js';

const LEVELS: LogLevel[] = ['debug', 'log', 'info', 'warn', 'error'];
const METHODS = ['table', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeLog', 'timeEnd', 'count', 'countReset', 'assert', 'trace'];
/** Methods that record a line each call; the others keep a count or a timer, or log only now and then. */
const LOGGING = new Set<string>([...LEVELS, 'table', 'group', 'groupCollapsed', 'timeLog', 'timeEnd', 'count', 'trace']);

export interface ConsolePluginOptions {
  /** Calls whose first argument is a string matching one of these, or that one of them says to, are not recorded; they still print. */
  ignore?: Array<RegExp | ((args: unknown[]) => boolean)>;
  /** Tell where in the app's code each line was logged. Default true. */
  callSites?: boolean;
}

type ConsoleMethod = (...args: unknown[]) => unknown;

export function consolePlugin(options: ConsolePluginOptions = {}): Plugin {
  const ignore = options.ignore ?? [];
  const ignored = (args: unknown[]) => ignore.some((one) => (typeof one === 'function' ? one(args) : typeof args[0] === 'string' && one.test(args[0])));
  return {
    name: 'console',
    setup(ctx) {
      const sites = options.callSites === false ? undefined : ctx.callSites;
      const target = console as unknown as Record<string, ConsoleMethod | undefined>;
      const patches = new Map<string, { original: ConsoleMethod; patched: ConsoleMethod }>();
      // A getter or toJSON hit during serialization may log; recording that would recurse.
      let capturing = false;
      let active = true;
      // What browsers keep per page between calls: open groups, timers and counters.
      let depth = 0;
      const timers = new Map<string, number>();
      const counts = new Map<string, number>();
      // The call site of the call being recorded, for each line it logs.
      let where: SiteRef = NO_SITE;
      // The server's environment whose log React repeats here, for the call being recorded.
      let env: string | undefined;

      const serialize = (args: unknown[]) => args.map((arg) => ctx.serialize(arg));
      const emit = (level: LogLevel, args: SerializedValue[], method?: LogPayload['method']) => {
        const source = level === 'error' && isUnhandledRejection(args) ? 'unhandledrejection' : 'console';
        // Fields set one by one: spreading them is a measurable part of a log's cost in a busy loop.
        const payload: LogPayload = { level, source, args };
        if (depth > 0) payload.depth = depth;
        if (method) payload.method = method;
        if (where.site !== undefined) payload.site = where.site;
        else if (where.siteSkipped) payload.siteSkipped = true;
        if (env !== undefined) payload.env = env;
        ctx.emit('log', payload);
      };
      const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
      const labelOf = (label: unknown) => (label === undefined ? 'default' : String(label));
      const elapsed = (label: string, data: unknown[], end: boolean) => {
        const start = timers.get(label);
        if (start === undefined) {
          emit('warn', [`Timer '${label}' does not exist`]);
          return;
        }
        if (end) timers.delete(label);
        emit('log', [`${label}: ${(now() - start).toFixed(3)} ms`, ...serialize(data)]);
      };

      /** Records a call of `name`; `caller` was created in the patch, so its stack starts at the app's call. */
      const record = (name: string, args: unknown[], caller: Error | undefined) => {
        switch (name) {
          case 'table':
            emit('log', serialize(args.slice(0, 2)), 'table');
            return;
          case 'group':
          case 'groupCollapsed':
            emit('log', args.length > 0 ? serialize(args) : [`console.${name}`], name);
            depth++;
            return;
          case 'groupEnd':
            depth = Math.max(0, depth - 1);
            return;
          case 'time': {
            const label = labelOf(args[0]);
            if (timers.has(label)) emit('warn', [`Timer '${label}' already exists`]);
            else timers.set(label, now());
            return;
          }
          case 'timeLog':
            elapsed(labelOf(args[0]), args.slice(1), false);
            return;
          case 'timeEnd':
            elapsed(labelOf(args[0]), [], true);
            return;
          case 'count': {
            const label = labelOf(args[0]);
            const n = (counts.get(label) ?? 0) + 1;
            counts.set(label, n);
            emit('log', [`${label}: ${n}`]);
            return;
          }
          case 'countReset': {
            const label = labelOf(args[0]);
            if (counts.has(label)) counts.set(label, 0);
            else emit('warn', [`Count for '${label}' does not exist`]);
            return;
          }
          case 'assert': {
            if (args[0]) return;
            const data = serialize(args.slice(1));
            const [first] = data;
            emit('error', typeof first === 'string' ? [`Assertion failed: ${first}`, ...data.slice(1)] : ['Assertion failed', ...data]);
            return;
          }
          case 'trace':
            emit('log', [...(args.length > 0 ? serialize(args) : ['console.trace']), ctx.serialize(traceOf(caller))], 'trace');
            return;
          default:
            emit(name as LogLevel, serialize(args));
        }
      };

      for (const name of [...LEVELS, ...METHODS]) {
        const original = target[name];
        if (typeof original !== 'function') continue;
        const patched = function (this: unknown, ...args: unknown[]) {
          if (active && !capturing && !ignored(args)) {
            capturing = true;
            try {
              // Taken here, where the app's call is one frame up: this patch.
              const replayed = replayedLog(args);
              env = replayed?.env;
              if (!replayed && sites && (LOGGING.has(name) || (name === 'assert' && !args[0]))) where = sites.take('console', 1);
              record(name, replayed?.args ?? args, name === 'trace' ? new Error() : undefined);
            } catch {
              // logging must keep working even if capture fails
            } finally {
              capturing = false;
              where = NO_SITE;
              env = undefined;
            }
          }
          return original.apply(this, args);
        };
        target[name] = patched;
        patches.set(name, { original, patched });
      }

      return () => {
        // A wrapper installed after ours (LogBox, Sentry) stays; ours, still under it, then only passes calls on.
        active = false;
        for (const [name, { original, patched }] of patches) if (target[name] === patched) target[name] = original;
      };
    },
  };
}

const SERVER_ENVS = new Set(['Server', 'Prerender', 'Prefetch', 'Cache']);

/**
 * What a server component logged, which React's development build repeats in the browser behind a badge that says where
 * it ran: without the badge, as the server logged it. Told the way Next.js tells them, and by the names it uses, so an
 * app's own styled log stays its own.
 */
export function replayedLog(args: unknown[]): { env: string; args: unknown[] } | undefined {
  const [format, style, badge, reset] = args;
  if (typeof format !== 'string' || !format.startsWith('%c%s%c') || typeof style !== 'string' || !style.includes('background:')) return undefined;
  if (typeof badge !== 'string' || reset !== '') return undefined;
  const env = badge.trim();
  if (!SERVER_ENVS.has(env)) return undefined;
  const text = format.slice('%c%s%c'.length);
  // A first argument that is text goes on behind the badge, after one space.
  return { env, args: text === '' ? args.slice(4) : [text.slice(1), ...args.slice(4)] };
}

/** An error named Trace whose stack starts at the caller of the console patch that created `caller`. */
function traceOf(caller: Error | undefined): Error {
  const trace = new Error();
  trace.name = 'Trace';
  const lines = (caller?.stack ?? '').split('\n').filter((line) => line.trim() !== '');
  // V8 and Hermes start with an "Error" line; Safari and Firefox list frames only. The first frame is the patch.
  const frames = lines[0] !== undefined && !lines[0].includes('@') && !/^\s*at /.test(lines[0]) ? lines.slice(2) : lines.slice(1);
  trace.stack = ['Trace', ...frames].join('\n');
  return trace;
}
