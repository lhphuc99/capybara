import type { AppCommands } from '@capybara-devtools/protocol';
import type { Plugin } from '../client.js';

/** Long enough for the answer to leave before the page or the JS runtime goes away. */
export const RELOAD_DELAY_MS = 100;

/** Commands about the app as a whole, for the platforms that can carry them out. */
export function appPlugin(reload: () => void): Plugin {
  const commands: { [M in keyof AppCommands]: (params: AppCommands[M]['params']) => AppCommands[M]['result'] } = {
    reload: () => {
      setTimeout(() => {
        try {
          reload();
        } catch {
          // the app carries on as it was
        }
      }, RELOAD_DELAY_MS);
      return { reloading: true };
    },
  };
  return { name: 'app', commands };
}
