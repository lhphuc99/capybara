import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/** A Chromium browser installed on this computer. */
export interface Browser {
  /** As people call it: `Chrome`, `Edge`, `Brave`, `Chromium`. */
  name: string;
  executable: string;
}

/** A running browser's DevTools socket. */
export interface DevToolsEndpoint {
  port: number;
  /** `ws://127.0.0.1:<port>/devtools/browser/<id>` */
  browserUrl: string;
}

const MAC_APPS: Array<[name: string, app: string]> = [
  ['Chrome', 'Google Chrome'],
  ['Chrome', 'Google Chrome Beta'],
  ['Chrome', 'Google Chrome Dev'],
  ['Chrome', 'Google Chrome Canary'],
  ['Edge', 'Microsoft Edge'],
  ['Brave', 'Brave Browser'],
  ['Chromium', 'Chromium'],
];
const LINUX_COMMANDS: Array<[name: string, command: string]> = [
  ['Chrome', 'google-chrome-stable'],
  ['Chrome', 'google-chrome'],
  ['Chromium', 'chromium'],
  ['Chromium', 'chromium-browser'],
  ['Edge', 'microsoft-edge'],
  ['Brave', 'brave-browser'],
];
const WINDOWS_PATHS: Array<[name: string, path: string]> = [
  ['Chrome', 'Google\\Chrome\\Application\\chrome.exe'],
  ['Edge', 'Microsoft\\Edge\\Application\\msedge.exe'],
  ['Brave', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
];

/** The Chromium browsers installed here, the one to use first; `CAPYBARA_CHROME` names one instead. */
export function findBrowsers(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists = existsSync): Browser[] {
  if (env.CAPYBARA_CHROME) return [{ name: nameOf(env.CAPYBARA_CHROME), executable: env.CAPYBARA_CHROME }];
  const found: Browser[] = [];
  if (platform === 'darwin') {
    for (const dir of ['/Applications', join(homedir(), 'Applications')]) {
      for (const [name, app] of MAC_APPS) {
        const executable = join(dir, `${app}.app`, 'Contents', 'MacOS', app);
        if (exists(executable)) found.push({ name, executable });
      }
    }
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
    for (const [name, path] of WINDOWS_PATHS) {
      for (const root of roots) {
        const executable = `${root}\\${path}`;
        if (exists(executable)) found.push({ name, executable });
      }
    }
  } else {
    const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
    for (const [name, command] of LINUX_COMMANDS) {
      const dir = dirs.find((one) => exists(join(one, command)));
      if (dir) found.push({ name, executable: join(dir, command) });
    }
  }
  return found;
}

function nameOf(executable: string): string {
  if (/edge/i.test(executable)) return 'Edge';
  if (/brave/i.test(executable)) return 'Brave';
  if (/chromium/i.test(executable)) return 'Chromium';
  return 'Chrome';
}

/** What a browser wrote when it opened its DevTools port: the port, then the socket's path. It stays after the browser quits. */
export function readActivePort(profileDir: string): { port: number; path: string } | undefined {
  try {
    const [first, second] = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n');
    const port = Number(first);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535 || !second?.startsWith('/devtools/browser/')) return undefined;
    return { port, path: second.trim() };
  } catch {
    return undefined;
  }
}

/**
 * The browser this profile was opened with before, if it still runs: the file outlives it, and another program may
 * have the port since, so its socket must answer with the same path.
 */
export async function reuseBrowser(profileDir: string): Promise<DevToolsEndpoint | undefined> {
  const file = readActivePort(profileDir);
  if (!file) return undefined;
  const socketUrl = await fetch(`http://127.0.0.1:${file.port}/json/version`, { signal: AbortSignal.timeout(1_000) })
    .then((response) => (response.ok ? (response.json() as Promise<{ webSocketDebuggerUrl?: unknown }>) : undefined))
    .then((version) => version?.webSocketDebuggerUrl)
    .catch(() => undefined);
  if (typeof socketUrl !== 'string' || !socketUrl.endsWith(file.path)) return undefined;
  return { port: file.port, browserUrl: `ws://127.0.0.1:${file.port}${file.path}` };
}

export interface LaunchOptions {
  headless?: boolean;
  /** Milliseconds to wait for the browser's port. */
  timeout?: number;
  args?: string[];
  /** Given the browser's process as it starts, by whoever ends it too. */
  onSpawn?(browser: ChildProcess): void;
}

/**
 * Opens the browser with this profile and a DevTools port of its choosing. It runs on its own, so it outlives the
 * process that opened it, and is found again with `reuseBrowser`. Not `--enable-automation`: that shows a banner, and
 * the port alone already tells pages they are driven (`navigator.webdriver`).
 */
export async function launchBrowser(browser: Browser, profileDir: string, { headless = false, timeout = 20_000, args: more = [], onSpawn }: LaunchOptions = {}): Promise<DevToolsEndpoint> {
  // The file of the last run would otherwise be read before this browser writes its own.
  rmSync(join(profileDir, 'DevToolsActivePort'), { force: true });
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Edge asks to sign in and sync in a window that takes the focus the first time a profile opens.
    ...(browser.name === 'Edge' ? ['--disable-sync'] : []),
    ...(headless ? ['--headless=new'] : []),
    ...more,
    'about:blank',
  ];
  const child = spawn(browser.executable, args, { detached: true, stdio: 'ignore' });
  onSpawn?.(child);
  let exited: number | null | undefined;
  let failed: Error | undefined;
  child.once('exit', (code) => (exited = code));
  child.once('error', (error) => (failed = error));
  child.unref();
  const end = Date.now() + timeout;
  for (;;) {
    if (failed) throw new Error(`Could not start ${browser.name}: ${failed.message}`);
    const endpoint = await reuseBrowser(profileDir);
    if (endpoint) return endpoint;
    // Another window of this profile is open and took the request, which leaves no port: it was opened without one.
    if (exited !== undefined) throw new Error(`${browser.name} closed at once${exited ? ` (exit code ${exited})` : ''}: is this profile open in another ${browser.name} window?`);
    if (Date.now() > end) throw new Error(`${browser.name} did not open its DevTools port within ${Math.round(timeout / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
