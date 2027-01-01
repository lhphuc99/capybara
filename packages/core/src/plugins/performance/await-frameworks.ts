import type { FrameworkHost, FrameworkReader, readFrameworks } from './frameworks.js';

export type FrameworkLoader = () => Promise<{ readFrameworks: typeof readFrameworks }>;

/**
 * Has what reads Vue, Svelte and Angular loaded once the page shows one of them: most pages with the SDK are React's,
 * and need none of it. The returned reader passes on to theirs from then on.
 */
export function awaitFrameworks(load: FrameworkLoader, host: Omit<FrameworkHost, 'vueWaiting'>): { reader: FrameworkReader; stop(): void } {
  const scope = globalThis as any;
  let asked = false;
  let stopped = false;
  let loaded: ReturnType<typeof readFrameworks> | undefined;
  const vueWaiting: NonNullable<FrameworkHost['vueWaiting']> = [];
  const look = () => {
    if (asked || stopped) return;
    if (!(vueWaiting.length > 0 || scope.__VUE__ || scope.__svelte || typeof scope.ng?.getOwningComponent === 'function')) return;
    asked = true;
    load().then(
      ({ readFrameworks }) => {
        if (!stopped) loaded = readFrameworks({ ...host, vueWaiting });
      },
      (error) => host.failed('the page’s framework', error),
    );
  };
  // Vue reports what its components cost only to a hook it finds as it starts, or is given within 3 s: it leaves a
  // function to give one with in this list, if there is no hook yet.
  const LIST = '__VUE_DEVTOOLS_HOOK_REPLAY__';
  if (!scope.__VUE_DEVTOOLS_GLOBAL_HOOK__ && scope[LIST] === undefined) {
    const list: unknown[] = [];
    list.push = (...items) => {
      for (const give of items) if (typeof give === 'function') vueWaiting.push(give as (hook: unknown) => void);
      // Once Vue is done with what it is in the middle of.
      setTimeout(look, 0);
      return Array.prototype.push.apply(list, items);
    };
    scope[LIST] = list;
  }
  const timers = [0, 500, 1_500, 4_000].map((ms) => setTimeout(look, ms));
  return {
    reader: {
      take(element, type) {
        look();
        for (const reader of loaded?.readers ?? []) {
          const taken = reader.take(element, type);
          if (taken !== undefined) return { reader, taken };
        }
        return undefined;
      },
      describe(value) {
        const { reader, taken } = value as { reader: FrameworkReader; taken: unknown };
        return reader.describe(taken);
      },
    },
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      loaded?.stop();
    },
  };
}
