import type { PerfTaskPayload } from '@capybara-devtools/protocol';
import { now } from '../../utils.js';

/** As browsers count a long task on a page, which they do not report for workers. */
const LONG_MS = 50;

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Times what a worker runs in one go: its message handlers and timers. Each is called as it was, with its own `this`
 * and arguments, and what it returns or throws goes on.
 */
export function timeTasks(scope: typeof globalThis, report: (task: PerfTaskPayload) => void): () => void {
  const target = scope as unknown as Record<string, AnyFunction> & { onmessage?: unknown };
  const undo: Array<() => void> = [];
  let active = true;
  const timed = (fn: AnyFunction, cause: PerfTaskPayload['cause']): AnyFunction =>
    function (this: unknown, ...args) {
      if (!active) return fn.apply(this, args);
      const start = now();
      try {
        return fn.apply(this, args);
      } finally {
        const duration = now() - start;
        if (duration >= LONG_MS) report({ start: Math.round(start * 10) / 10, duration: Math.round(duration * 10) / 10, cause, ...(fn.name && { handler: fn.name.slice(0, 80) }) });
      }
    };
  const replace = (name: string, make: (original: AnyFunction) => AnyFunction) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const patched = make(original);
    target[name] = patched;
    undo.push(() => {
      if (target[name] === patched) target[name] = original;
    });
  };

  // The same listener is the same one to remove, however often it was added.
  const wrapped = new WeakMap<object, AnyFunction>();
  const listenerOf = (listener: unknown, added: boolean) => {
    if (typeof listener !== 'function') return listener;
    const known = wrapped.get(listener);
    // One added before this began was added as it is.
    if (known || !added) return known ?? listener;
    const made = timed(listener as AnyFunction, 'message');
    wrapped.set(listener, made);
    return made;
  };
  for (const name of ['addEventListener', 'removeEventListener']) {
    replace(
      name,
      (original) =>
        function (this: unknown, type, listener, ...rest) {
          // Called without an object, it is the worker's own.
          const on = this ?? scope;
          return original.call(on, type, on === scope && type === 'message' ? listenerOf(listener, name === 'addEventListener') : listener, ...rest);
        },
    );
  }
  for (const name of ['setTimeout', 'setInterval']) {
    replace(name, (original) => (callback, ...rest) => original.call(scope, typeof callback === 'function' ? timed(callback as AnyFunction, 'timer') : callback, ...rest));
  }

  const holder = [scope, Object.getPrototypeOf(scope)].find((one) => one && Object.getOwnPropertyDescriptor(one, 'onmessage')?.set);
  const own = holder && Object.getOwnPropertyDescriptor(holder, 'onmessage');
  if (own?.set && own.get && own.configurable) {
    let given: unknown = own.get.call(scope);
    Object.defineProperty(scope, 'onmessage', {
      configurable: true,
      enumerable: true,
      get: () => given,
      set(handler: unknown) {
        given = handler;
        own.set!.call(scope, typeof handler === 'function' ? timed(handler as AnyFunction, 'message') : handler);
      },
    });
    undo.push(() => {
      if (holder === scope) Object.defineProperty(scope, 'onmessage', own);
      else delete target.onmessage;
      own.set!.call(scope, given);
    });
  }
  return () => {
    active = false;
    for (const one of undo) one();
  };
}
