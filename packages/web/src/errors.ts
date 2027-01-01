import type { Plugin } from '@capybara-devtools/core';

/** Of a page, or of a worker. `elsewhere`: an error another thread records, which surfaces here without its stack. */
export function windowErrorsPlugin(elsewhere: (event: ErrorEvent) => boolean = () => false): Plugin {
  return {
    name: 'errors',
    setup(ctx) {
      // Bubbling listener only: resource load failures (broken <img>) don't bubble and stay out.
      const onError = (event: ErrorEvent) => {
        if (elsewhere(event)) return;
        const args =
          event.error !== undefined && event.error !== null
            ? [event.error]
            : [event.message, `at ${event.filename}:${event.lineno}:${event.colno}`];
        ctx.emit('log', { level: 'error', source: 'uncaught', args: args.map((arg) => ctx.serialize(arg)) });
      };
      const onRejection = (event: PromiseRejectionEvent) => {
        ctx.emit('log', { level: 'error', source: 'unhandledrejection', args: [ctx.serialize(event.reason)] });
      };
      const scope = globalThis as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>;
      scope.addEventListener('error', onError);
      scope.addEventListener('unhandledrejection', onRejection);
      return () => {
        scope.removeEventListener('error', onError);
        scope.removeEventListener('unhandledrejection', onRejection);
      };
    },
  };
}
