import { AsyncLocalStorage } from 'node:async_hooks';

/** The incoming request a piece of code runs for. */
export interface Handling {
  id: string;
}

const storage = new AsyncLocalStorage<Handling | undefined>();

/**
 * From here on, this call and everything it starts run for `handling`, until another request begins on its connection.
 * Called where Node tells of a request, just before the server's own handler runs in the same turn.
 */
export const enter = (handling: Handling | undefined) => storage.enterWith(handling);

export const current = () => storage.getStore();
