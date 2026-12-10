import { execFile } from 'node:child_process';
import type { AndroidTarget } from '@capybara-devtools/protocol';
import { adbCommand } from './adb.js';

/** A device that stopped answering must not hang the UI that asked. */
const ADB_TIMEOUT_MS = 8_000;

function adbRun(adb: string, args: string[]): Promise<string> {
  const [file, argv] = adbCommand(adb, args);
  return new Promise((resolve, reject) =>
    execFile(file, argv, { timeout: ADB_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  );
}

export async function hasAdb(adb: string): Promise<boolean> {
  return adbRun(adb, ['version']).then(
    () => true,
    () => false,
  );
}

/**
 * The DevTools sockets of the Android devices adb sees: Chrome's, other Chromium browsers', and the WebView of each
 * app that lets it be debugged (`WebView.setWebContentsDebuggingEnabled`). Only devices whose serial is in `serials`,
 * when given.
 */
export async function listAndroidTargets(adb: string, serials?: string[]): Promise<AndroidTarget[]> {
  const devices = (await adbRun(adb, ['devices', '-l']))
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([serial, state]) => serial && state === 'device' && (!serials || serials.includes(serial)))
    .map(([serial, , ...details]) => ({ serial: serial!, model: details.find((detail) => detail.startsWith('model:'))?.slice('model:'.length).replace(/_/g, ' ') }));
  const targets: AndroidTarget[] = [];
  for (const device of devices) {
    const unix = await adbRun(adb, ['-s', device.serial, 'shell', 'cat', '/proc/net/unix']).catch(() => '');
    const sockets = new Set<string>();
    for (const line of unix.split('\n')) {
      const socket = /@(\S*devtools_remote\S*)\s*$/.exec(line.trim())?.[1];
      // Stetho's sockets are an app's own inspector, not a browser's.
      if (socket && !socket.startsWith('stetho_')) sockets.add(socket);
    }
    for (const socket of sockets) {
      const pid = /^webview_devtools_remote_(\d+)$/.exec(socket)?.[1];
      let name: string;
      if (pid) {
        const command = await adbRun(adb, ['-s', device.serial, 'shell', 'cat', `/proc/${pid}/cmdline`]).catch(() => '');
        name = `WebView · ${command.split('\0')[0]?.trim() || `process ${pid}`}`;
      } else if (socket === 'chrome_devtools_remote') {
        name = 'Chrome';
      } else {
        // Other Chromium browsers name theirs after their package.
        name = socket.replace(/_devtools_remote$/, '');
      }
      targets.push({ serial: device.serial, device: device.model ?? device.serial, socket, name });
    }
  }
  return targets;
}

/** A free port of this computer forwarded to a socket of the device, and how to remove that rule alone. */
export async function forwardSocket(adb: string, serial: string, socket: string): Promise<{ port: number; remove(): Promise<void> }> {
  const port = Number((await adbRun(adb, ['-s', serial, 'forward', 'tcp:0', `localabstract:${socket}`])).trim());
  if (!Number.isInteger(port) || port <= 0) throw new Error(`adb could not reach ${socket} on ${serial}`);
  return {
    port,
    remove: () =>
      adbRun(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`]).then(
        () => {},
        () => {},
      ),
  };
}
