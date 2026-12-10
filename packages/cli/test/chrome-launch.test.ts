import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findBrowsers, launchBrowser, readActivePort, reuseBrowser } from '../src/chrome-launch.js';
import { openInRunningChrome } from '../src/chrome-remote.js';
import { createServer } from '../src/server.js';
import { FakeChrome } from './fake-chrome.js';

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'capybara-launch-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A browser that writes its arguments, opens a DevTools port, and quits on its own after a while. */
function fakeBrowserExecutable(dir: string) {
  const file = join(dir, 'fake-browser.mjs');
  writeFileSync(
    file,
    `#!/usr/bin/env node
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const profile = process.argv.find((arg) => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
writeFileSync(join(profile, 'args.json'), JSON.stringify(process.argv.slice(2)));
if (process.env.FAKE_BROWSER_EXIT) process.exit(0);
const server = http.createServer((req, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })));
server.listen(0, '127.0.0.1', () => {
  writeFileSync(join(profile, 'pid'), String(process.pid));
  writeFileSync(join(profile, 'DevToolsActivePort'), server.address().port + '\\n/devtools/browser/fake');
});
setTimeout(() => process.exit(0), 15000);
`,
  );
  chmodSync(file, 0o755);
  return file;
}

describe('finding a browser', () => {
  it('takes the one CAPYBARA_CHROME names', () => {
    expect(findBrowsers({ CAPYBARA_CHROME: '/opt/edge/msedge' }, 'darwin', () => false)).toEqual([{ name: 'Edge', executable: '/opt/edge/msedge' }]);
  });

  it('looks in the applications folders on macOS, Chrome first', () => {
    const installed = new Set(['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']);
    expect(findBrowsers({}, 'darwin', (path) => installed.has(String(path)))).toEqual([
      { name: 'Chrome', executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'Edge', executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    ]);
  });

  it('looks on the PATH on Linux and under Program Files on Windows', () => {
    expect(findBrowsers({ PATH: '/usr/local/bin:/usr/bin' }, 'linux', (path) => path === '/usr/bin/chromium')).toEqual([{ name: 'Chromium', executable: '/usr/bin/chromium' }]);
    expect(findBrowsers({ PROGRAMFILES: 'C:\\Program Files' }, 'win32', (path) => path === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toEqual([
      { name: 'Chrome', executable: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
    ]);
  });
});

describe('a browser of Capybara’s profile', () => {
  it('reads the port file the browser writes', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'DevToolsActivePort'), '53211\n/devtools/browser/0e1f');
    expect(readActivePort(dir)).toEqual({ port: 53211, path: '/devtools/browser/0e1f' });
    writeFileSync(join(dir, 'DevToolsActivePort'), 'junk');
    expect(readActivePort(dir)).toBeUndefined();
  });

  it('is found again only while it runs and still owns its port', async () => {
    const dir = tempDir();
    const fake = await new FakeChrome().start();
    cleanup.push(() => fake.close());
    writeFileSync(join(dir, 'DevToolsActivePort'), `${fake.port}\n${fake.path}`);
    expect(await reuseBrowser(dir)).toEqual({ port: fake.port, browserUrl: fake.browserUrl });
    // Another program took the port: its socket has another path.
    writeFileSync(join(dir, 'DevToolsActivePort'), `${fake.port}\n/devtools/browser/someone-else`);
    expect(await reuseBrowser(dir)).toBeUndefined();
    // The browser quit, leaving its file.
    await fake.close();
    writeFileSync(join(dir, 'DevToolsActivePort'), `${fake.port}\n${fake.path}`);
    expect(await reuseBrowser(dir)).toBeUndefined();
  });

  it('is opened with a port of its choosing, its own profile and no automation banner', async () => {
    const dir = tempDir();
    const executable = fakeBrowserExecutable(dir);
    const profile = join(dir, 'profile');
    await import('node:fs').then((fs) => fs.mkdirSync(profile));
    writeFileSync(join(profile, 'DevToolsActivePort'), '1\n/devtools/browser/stale');
    const endpoint = await launchBrowser({ name: 'Edge', executable }, profile, { timeout: 10_000 });
    cleanup.push(() => {
      const pid = Number(readFileSync(join(profile, 'pid'), 'utf8'));
      try {
        process.kill(pid);
      } catch {}
    });
    expect(endpoint.browserUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/fake$/);
    const args = JSON.parse(readFileSync(join(profile, 'args.json'), 'utf8')) as string[];
    expect(args).toEqual(['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', 'about:blank']);
    expect(args).not.toContain('--enable-automation');
  });

  it('says so when the browser quits at once, as when the profile is open in another window', async () => {
    const dir = tempDir();
    const executable = fakeBrowserExecutable(dir);
    const profile = join(dir, 'profile');
    await import('node:fs').then((fs) => fs.mkdirSync(profile));
    process.env.FAKE_BROWSER_EXIT = '1';
    cleanup.push(() => {
      delete process.env.FAKE_BROWSER_EXIT;
    });
    await expect(launchBrowser({ name: 'Chrome', executable }, profile, { timeout: 5_000 })).rejects.toThrow(/closed at once/);
    expect(existsSync(join(profile, 'DevToolsActivePort'))).toBe(false);
  });
});

describe('--chrome with a Capybara running already', () => {
  it('asks that Capybara to open the page, or says why it cannot', async () => {
    const server = createServer({ port: 0, host: '127.0.0.1', version: '0.12.0' });
    const { port } = await server.start();
    cleanup.push(() => server.close());
    await expect(openInRunningChrome(port, 'http://localhost:5173/', '127.0.0.1')).rejects.toThrow(/does not read pages through Chrome/);
    const opened: unknown[] = [];
    server.setChrome({
      status: () => ({ state: 'open', browsers: [] }),
      act: async (action) => {
        opened.push(action);
        return {};
      },
      subscribe: () => () => {},
    });
    expect(await openInRunningChrome(port, 'http://localhost:5173/', '127.0.0.1')).toBe(
      `Opened http://localhost:5173/ in the Chrome of the Capybara running at http://127.0.0.1:${port}.`,
    );
    expect(opened).toEqual([{ kind: 'open', url: 'http://localhost:5173/' }]);
  });
});
