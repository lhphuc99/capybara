import type { Plugin } from '@capybara-devtools/core';

// A worker adds to the session of the page that made it, so it has to learn which one. It says hello to whoever made
// it; the page's SDK listens before the app can, as it wraps the constructor, and answers; each side takes the other's
// message before the app sees it. A worker without the SDK says nothing and is sent nothing, and no address changes.

export const WORKER_KEY = '__capybara_worker__';

/** What a page tells its worker. */
export interface WorkerPage {
  sessionId: string;
  /** Where its SDK connects, which the worker then does too. */
  url: string;
  timeOrigin: number;
}

/** An uncaught error of a worker surfaces on the page too, without its stack. */
const surfaced: Array<{ message: string; filename: string; lineno: number; at: number }> = [];
const SURFACE_MS = 200;
export function isWorkerError({ message, filename, lineno }: Pick<ErrorEvent, 'message' | 'filename' | 'lineno'>): boolean {
  const now = Date.now();
  while (surfaced.length > 0 && now - surfaced[0]!.at > SURFACE_MS) surfaced.shift();
  return surfaced.some((one) => one.message === message && one.filename === filename && one.lineno === lineno);
}

/** Answers the workers made from here on. `page` is undefined until it is known, as in a worker with workers of its own. */
export function workersPlugin(page: () => WorkerPage | Promise<WorkerPage | undefined> | undefined): Plugin {
  return {
    name: 'workers',
    setup() {
      const scope = globalThis as { Worker?: typeof Worker };
      const Native = scope.Worker;
      if (typeof Native !== 'function') return undefined;
      const patched = new Proxy(Native, {
        construct(target, args, self) {
          const worker = Reflect.construct(target, args, self) as Worker;
          worker.addEventListener('message', (event) => {
            if (event.data?.[WORKER_KEY] !== 'hello') return;
            event.stopImmediatePropagation();
            worker.addEventListener('error', ({ message, filename, lineno }) => surfaced.push({ message, filename, lineno, at: Date.now() }));
            void Promise.resolve(page()).then((known) => known && worker.postMessage({ [WORKER_KEY]: 'page', ...known }));
          });
          return worker;
        },
      });
      scope.Worker = patched;
      return () => {
        if (scope.Worker === patched) scope.Worker = Native;
      };
    },
  };
}
