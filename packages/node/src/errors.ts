import type { Plugin, PluginContext } from '@capybara-devtools/core';

let recorder: PluginContext | undefined;
/** A framework tells of one error more than once: in its own log, to its error hook, and as it ends the process. */
let reported = new WeakSet<object>();

/** Hands Capybara an error the app caught, as a framework's error hook does, with what it knows of it. Once for each. */
export function reportError(error: unknown, about?: Record<string, unknown>): void {
  record(error, 'uncaught', about);
}

function record(error: unknown, source: 'uncaught' | 'unhandledrejection', about?: Record<string, unknown>): void {
  if (!recorder) return;
  if (typeof error === 'object' && error !== null) {
    if (reported.has(error)) return;
    reported.add(error);
  }
  recorder.emit('log', { level: 'error', source, args: (about ? [error, about] : [error]).map((value) => recorder!.serialize(value)) });
}

export function errorsPlugin(): Plugin {
  return {
    name: 'errors',
    setup(ctx) {
      recorder = ctx;
      // Told of an error that will end the process, and changing nothing about that: a listener for the event itself,
      // or for unhandledRejection, would keep it running.
      const onUncaught = (error: unknown, origin: string) => {
        record(error, origin === 'unhandledRejection' ? 'unhandledrejection' : 'uncaught');
        ctx.flush?.();
      };
      process.on('uncaughtExceptionMonitor', onUncaught);
      return () => {
        recorder = undefined;
        reported = new WeakSet();
        process.off('uncaughtExceptionMonitor', onUncaught);
      };
    },
  };
}
