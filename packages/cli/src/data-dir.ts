import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Where Capybara keeps what outlives a run, the same for the CLI and the desktop app. `CAPYBARA_DATA_DIR` moves it,
 * e.g. for a test that must not touch the real one.
 */
export function capybaraDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env.CAPYBARA_DATA_DIR) return env.CAPYBARA_DATA_DIR;
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Capybara');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Capybara');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Capybara');
}

/** The profile of the Chrome Capybara opens. It holds the cookies of the sites opened in it, so only its owner may read it. */
export function chromeProfileDir(dataDir = capybaraDataDir()): string {
  const dir = join(dataDir, 'Chrome');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
