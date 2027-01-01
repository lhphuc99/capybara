import { subscribe, unsubscribe } from 'node:diagnostics_channel';

/** Listens to Node's own account of what it does; a listener of ours that fails is never the app's to notice. */
export function listen<T>(channel: string, listener: (message: T) => void): () => void {
  const safely = (message: unknown) => {
    try {
      listener(message as T);
    } catch {
      // never surface SDK failures to the app
    }
  };
  subscribe(channel, safely);
  return () => void unsubscribe(channel, safely);
}
