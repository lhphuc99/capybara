import { VIEWER_PATH, type ServerInfo, type ServerToViewer, type ViewerToServer } from '@capybara-devtools/protocol';
import { WebSocket } from 'ws';

const TIMEOUT_MS = 30_000;

/**
 * Asks the Capybara server already running on `port` to open `url` in its Chrome, as `--chrome <url>` does when this
 * one cannot start there. Resolves to what to tell the user; rejects with why it did not open.
 */
export function openInRunningChrome(port: number, url: string, host = 'localhost', timeout = TIMEOUT_MS): Promise<string> {
  const address = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  return new Promise((resolve, reject) => {
    // The server only lets its own origin in, the way a browser tab on it would.
    const ws = new WebSocket(`ws://${address}${VIEWER_PATH}`, { origin: `http://${address}` });
    let server: ServerInfo | undefined;
    const finish = (outcome: string | Error) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on('error', () => {});
      ws.terminate();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const timer = setTimeout(() => finish(new Error(`Capybara on ${address} did not open ${url} in time.`)), timeout);
    ws.on('error', (error) => finish(new Error(`Could not reach Capybara on ${address}: ${error.message}`)));
    ws.on('unexpected-response', (request) => {
      request.destroy();
      finish(new Error(`Capybara on ${address} refused the connection.`));
    });
    ws.on('message', (data) => {
      let message: ServerToViewer;
      try {
        message = JSON.parse(data.toString()) as ServerToViewer;
      } catch {
        return;
      }
      if (!server) {
        if (message.t !== 'init') return;
        server = message.server;
        if (!server.chrome) {
          return finish(
            new Error(`Capybara ${server.version} on ${address} does not read pages through Chrome: it is older, or runs with --no-chrome. Stop it first to start this one.`),
          );
        }
        ws.send(JSON.stringify({ t: 'chrome', id: 'open', action: { kind: 'open', url } } satisfies ViewerToServer));
      } else if (message.t === 'result' && message.id === 'open') {
        finish(message.ok ? `Opened ${url} in the Chrome of the Capybara running at http://${address}.` : new Error(`${message.error}.`));
      }
    });
  });
}
