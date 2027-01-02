import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { CapybaraEvent, PerfAction } from '@capybara-devtools/protocol';
import { browserName, startChromeBridge, type ChromeBridgeOptions } from '../src/chrome.js';
import { createServer, type JoinOptions } from '../src/server.js';
import { FakeChrome } from './fake-chrome.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(check: () => T | undefined | false | null, timeout = 3_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out');
    await delay(10);
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

async function setup({ running = true, options = {} }: { running?: boolean; options?: Partial<ChromeBridgeOptions> } = {}) {
  const fake = await new FakeChrome().start();
  const dataDir = mkdtempSync(join(tmpdir(), 'capybara-chrome-'));
  mkdirSync(join(dataDir, 'Chrome'), { recursive: true });
  // Capybara's Chrome from an earlier run, still open: found again through the file it wrote.
  if (running) writeFileSync(join(dataDir, 'Chrome', 'DevToolsActivePort'), `${fake.port}\n${fake.path}`);
  const server = createServer({ port: 0, host: '127.0.0.1', version: '0.0.0-test' });
  const { port } = await server.start();
  const hints: string[] = [];
  const logs: string[] = [];
  const joined: Array<{ id: string; options?: JoinOptions }> = [];
  const bridge = startChromeBridge({
    port,
    version: '0.0.0-test',
    join: (id, joinOptions) => {
      joined.push({ id, options: joinOptions });
      return server.join(id, joinOptions);
    },
    dataDir,
    onHint: (hint) => hints.push(hint),
    onLog: (line) => logs.push(line),
    setPerfControl: (id, control) => server.setPerfControl(id, control),
    setMockControl: (id, apply) => server.setMockControl(id, apply),
    browsers: () => [],
    // No adb of this computer's: the devices on it are not the test's.
    adb: join(dataDir, 'no-adb'),
    ...options,
  });
  cleanup.push(async () => {
    await bridge.stop();
    await server.close();
    await fake.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  if (running) await until(() => bridge.status().state === 'open');
  const sessions = () => server.recorded().filter((recorded) => recorded.info.sdk.name === 'chrome');
  const kinds = (index = 0) => (sessions()[index]?.events ?? []).map((event) => event.kind);
  return { fake, server, port, bridge, dataDir, hints, logs, joined, sessions, kinds };
}

/** A viewer on this computer, asking for `t: 'perf'` actions. */
async function perfViewer(port: number) {
  const ui = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
  cleanup.push(() => ui.close());
  const answers = new Map<string, (message: { ok: boolean; result?: unknown; error?: string }) => void>();
  ui.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.t === 'result') answers.get(message.id)?.(message);
  });
  await new Promise((resolve) => ui.once('open', resolve));
  let asked = 0;
  return <T = unknown>(sessionId: string, action: PerfAction) =>
    new Promise<T>((resolve, reject) => {
      const id = `p${++asked}`;
      answers.set(id, (message) => (message.ok ? resolve(message.result as T) : reject(new Error(message.error))));
      ui.send(JSON.stringify({ t: 'perf', id, sessionId, action }));
    });
}

const latestEnv = (events: CapybaraEvent[]) => events.filter((event) => event.kind === 'perf.env').at(-1)?.payload as Record<string, unknown> | undefined;

/** A tab Capybara opened and that loaded `url`, with its session open. */
async function loadedTab(fake: FakeChrome, sessions: () => unknown[], url = 'http://localhost:5173/', loaderId = 'L1') {
  const { sessionId, targetId } = fake.attachPage('about:blank');
  await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
  const before = sessions().length;
  fake.navigate(sessionId, url, loaderId);
  fake.domContent(sessionId);
  await until(() => sessions().length > before);
  return { sessionId, targetId };
}

describe('Chrome bridge', () => {
  it('finds Capybara’s Chrome from before, connects without an Origin and auto-attaches flattened tabs', async () => {
    const { fake } = await setup();
    expect(fake.origins).toEqual([undefined]);
    expect(fake.callsOf('Target.setDiscoverTargets')[0]?.params).toEqual({ discover: true });
    expect(fake.callsOf('Target.setAutoAttach')[0]?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    // Chrome refuses any other key, and its error then names no call.
    for (const call of fake.calls) expect(call.keys.every((key) => ['id', 'method', 'sessionId', 'params'].includes(key))).toBe(true);
  });

  it('lets a new tab run on only once its domains are on and answered', async () => {
    const { fake } = await setup();
    let enabledAt = 0;
    fake.handlers['Page.enable'] = async () => {
      await delay(80);
      enabledAt = Date.now();
      return {};
    };
    const { sessionId } = fake.attachPage('about:blank');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
    const methods = fake.calls.filter((call) => call.sessionId === sessionId).map((call) => call.method);
    // The collector and the flag, then the tab runs on; after, it is asked what it shows.
    expect(methods.slice(0, 9).sort()).toEqual(
      [
        'Audits.enable',
        'Log.enable',
        'Network.enable',
        'Page.addScriptToEvaluateOnNewDocument',
        'Page.addScriptToEvaluateOnNewDocument',
        'Page.enable',
        'Runtime.addBinding',
        'Runtime.enable',
        'Target.setAutoAttach',
      ].sort(),
    );
    expect(methods[9]).toBe('Runtime.runIfWaitingForDebugger');
    expect(enabledAt).toBeGreaterThan(0);
    expect(fake.callsOf('Network.enable', sessionId)[0]!.params).toEqual({ maxPostDataSize: 128 * 1024 });
    expect(fake.callsOf('Runtime.addBinding', sessionId)[0]!.params).toEqual({ name: '__capybaraPerf' });
    expect(fake.callsOf('Page.addScriptToEvaluateOnNewDocument', sessionId)[0]!.params.source).toContain('webVitals');
  });

  it('reads a tab whose page another client opened at its address, which was shown before the tab ran on', async () => {
    const { fake, sessions } = await setup();
    // Committed before the domains were on: no frameNavigated comes for it.
    fake.handlers['Page.getFrameTree'] = (_params, sessionId) => ({ frameTree: { frame: { id: fake.targetOf.get(sessionId ?? ''), url: 'http://localhost:5173/cart', loaderId: 'L7' } } });
    fake.attachPage('http://localhost:5173/cart');
    await until(() => sessions().length > 0);
    expect(sessions()[0]!.info).toMatchObject({ url: 'http://localhost:5173/cart', attachedLate: true });
  });

  it('waits for the SDK of a page it came to while that was still loading, rather than read it as one without', async () => {
    const { fake, sessions, joined } = await setup();
    fake.handlers['Page.getFrameTree'] = (_params, sessionId) => ({ frameTree: { frame: { id: fake.targetOf.get(sessionId ?? ''), url: 'http://localhost:5173/cart', loaderId: 'L7' } } });
    fake.probes.set('T1', { loading: true });
    const { sessionId } = fake.attachPage('http://localhost:5173/cart');
    await until(() => fake.callsOf('Runtime.evaluate', sessionId).some((call) => String(call.params.expression).includes('entryTypes')));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sessions()).toHaveLength(0);
    fake.probes.set('T1', { sdk: 'sdk-1' });
    fake.emit('Page.loadEventFired', { timestamp: 9 }, sessionId);
    await until(() => joined.length > 0);
    expect(joined[0]!.id).toBe('sdk-1');
    expect(sessions()).toHaveLength(0);
  });

  it('looks again at a page that loaded while it was being asked, whose SDK started meanwhile', async () => {
    const { fake, sessions, joined } = await setup();
    fake.handlers['Page.getFrameTree'] = (_params, sessionId) => ({ frameTree: { frame: { id: fake.targetOf.get(sessionId ?? ''), url: 'http://localhost:5173/cart', loaderId: 'L7' } } });
    fake.probes.set('T1', { loading: true });
    // What the browser can do is asked once, and takes longer than the page does to load.
    fake.handlers['Performance.getMetrics'] = async (_params, sessionId) => {
      fake.probes.set('T1', { sdk: 'sdk-1' });
      fake.emit('Page.loadEventFired', { timestamp: 9 }, sessionId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { metrics: [] };
    };
    fake.attachPage('http://localhost:5173/cart');
    await until(() => joined.length > 0);
    expect(joined[0]!.id).toBe('sdk-1');
    expect(sessions()).toHaveLength(0);
  });

  it('opens a page in the blank tab a new window starts with, then in new tabs, navigating once the tab is set up', async () => {
    const { fake, bridge } = await setup();
    const blank = fake.attachPage('about:blank', { waiting: false });
    await until(() => fake.callsOf('Page.addScriptToEvaluateOnNewDocument', blank.sessionId).length > 0);
    await bridge.act({ kind: 'open', url: 'http://localhost:5173/' });
    expect(fake.callsOf('Target.createTarget')).toHaveLength(0);
    expect(fake.callsOf('Page.navigate', blank.sessionId)[0]!.params).toEqual({ url: 'http://localhost:5173/' });

    await bridge.act({ kind: 'open', url: 'http://localhost:3000/about' });
    expect(fake.callsOf('Target.createTarget')[0]!.params).toEqual({ url: 'about:blank' });
    const second = fake.sessionOf.get('T2')!;
    const sent = fake.calls.filter((call) => call.sessionId === second).map((call) => call.method);
    // The page is asked for only after the batch: navigating sooner lost a new window's first requests (spike 15).
    expect(sent.indexOf('Page.navigate')).toBeGreaterThan(sent.indexOf('Page.addScriptToEvaluateOnNewDocument'));
    expect(fake.callsOf('Target.activateTarget').map((call) => call.params.targetId)).toEqual(['T1', 'T2']);
  });

  it('gives two pages asked for at once a tab each', async () => {
    const { fake, bridge } = await setup();
    const blank = fake.attachPage('about:blank', { waiting: false });
    await until(() => fake.callsOf('Page.addScriptToEvaluateOnNewDocument', blank.sessionId).length > 0);
    await Promise.all([bridge.act({ kind: 'open', url: 'http://localhost:5173/' }), bridge.act({ kind: 'open', url: 'http://localhost:3000/' })]);
    expect(fake.callsOf('Target.createTarget')).toHaveLength(1);
    const navigated = fake.callsOf('Page.navigate').map((call) => [call.sessionId, call.params.url]);
    expect(new Set(navigated.map(([sessionId]) => sessionId)).size).toBe(2);
    expect(navigated.map(([, url]) => url).sort()).toEqual(['http://localhost:3000/', 'http://localhost:5173/']);
  });

  it('refuses addresses that are not http or https', async () => {
    const { bridge } = await setup();
    await expect(bridge.act({ kind: 'open', url: 'file:///etc/hosts' })).rejects.toThrow(/http or https/);
  });

  it('makes each page load a session of its own, its document request included', async () => {
    const { fake, sessions, kinds } = await setup();
    fake.probes.set('T1', { title: 'Yuzu Market', userAgent: 'Mozilla/5.0 (Macintosh) Chrome/158.0.0.0' });
    const { sessionId } = await loadedTab(fake, sessions);
    const [first] = sessions();
    expect(first!.info).toMatchObject({
      appName: 'Yuzu Market',
      platform: 'web',
      sdk: { name: 'chrome', version: '0.0.0-test' },
      url: 'http://localhost:5173/',
      runtime: 'Chrome 158 · no SDK',
      userAgent: 'Mozilla/5.0 (Macintosh) Chrome/158.0.0.0',
      plugins: ['console', 'errors', 'network', 'mock', 'resend', 'performance', 'storage', 'app'],
    });
    expect(first!.info.attachedLate).toBeUndefined();
    await until(() => kinds().includes('network.response'));
    expect(first!.events.find((event) => event.kind === 'perf.env')?.payload).toEqual({
      source: 'chrome',
      timeOrigin: 1_000,
      entryTypes: ['navigation'],
      controls: ['cpu', 'network', 'cache', 'overlays', 'monitor'],
    });
    expect(sessions()[0]!.events.find((event) => event.kind === 'network.request')?.payload).toMatchObject({ id: 'L1', url: 'http://localhost:5173/' });

    fake.navigate(sessionId, 'http://localhost:5173/cart', 'L2');
    fake.domContent(sessionId);
    await until(() => sessions().length === 2);
    await until(() => sessions()[1]!.events.some((event) => event.kind === 'network.request'));
    expect(sessions()[1]!.info.url).toBe('http://localhost:5173/cart');
    expect(sessions()[1]!.events.find((event) => event.kind === 'network.request')?.payload).toMatchObject({ id: 'L2' });
    expect(sessions()[0]!.events.filter((event) => event.kind === 'network.request')).toHaveLength(1);
  });

  it('leaves pages of other hosts alone until asked, then reads them as joined late', async () => {
    const { fake, bridge, sessions } = await setup();
    const { targetId } = fake.attachPage('https://example.com/', { waiting: false, title: 'Example' });
    await until(() => fake.callsOf('Page.getFrameTree').length > 0);
    await delay(50);
    expect(sessions()).toHaveLength(0);
    const tabs = (await bridge.act({ kind: 'tabs' })) as Array<{ targetId: string; watched: boolean; browser: string }>;
    expect(tabs).toEqual([{ browser: 'b1', targetId, url: 'https://example.com/', title: 'Example', watched: false }]);
    await bridge.act({ kind: 'watch', browser: 'b1', targetId });
    await until(() => sessions().length === 1);
    expect(sessions()[0]!.info).toMatchObject({ url: 'https://example.com/', attachedLate: true });
    // The collector the page did not get at its start runs now, on what the browser still buffers.
    await until(() => fake.callsOf('Runtime.evaluate').some((call) => String(call.params.expression).includes('webVitals')));
  });

  it('reads the pages of this computer’s network addresses too', async () => {
    const { fake, sessions } = await setup({ options: { addresses: () => ['192.168.1.20'] } });
    await loadedTab(fake, sessions, 'http://192.168.1.20:5173/');
    expect(sessions()[0]!.info.url).toBe('http://192.168.1.20:5173/');
  });

  it('adds to the session of a page that runs the SDK instead of opening another', async () => {
    const { fake, joined, sessions } = await setup();
    fake.probes.set('T1', { sdk: 'sdk-session-1' });
    const { sessionId } = fake.attachPage('about:blank');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
    fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
    fake.domContent(sessionId);
    await until(() => joined.length > 0);
    expect(joined[0]!.id).toBe('sdk-session-1');
    await delay(50);
    expect(sessions()).toHaveLength(0);
  });

  it('decides that a page has no SDK only once it has loaded, as an SDK in async scripts starts after the DOM', { timeout: 15_000 }, async () => {
    const { fake, joined, sessions } = await setup();
    const { sessionId } = fake.attachPage('about:blank');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
    fake.probes.set('T1', { loading: true });
    fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
    fake.domOnly(sessionId);
    const probes = () => fake.callsOf('Runtime.evaluate', sessionId).filter((call) => String(call.params.expression).includes('entryTypes')).length;
    await until(() => probes() > 0);
    // Past the 5 s a page gets: still loading, it is looked at again rather than decided.
    await until(() => probes() > 1, 7_000);
    expect(sessions()).toHaveLength(0);
    // Next.js runs its async chunks, the SDK with them, before the load event.
    fake.probes.set('T1', { sdk: 'sdk-late' });
    fake.emit('Page.loadEventFired', { timestamp: 9 }, sessionId);
    await until(() => joined.length > 0);
    expect(joined[0]!.id).toBe('sdk-late');
    expect(sessions()).toHaveLength(0);
  });

  describe('a page that runs the SDK', () => {
    const NETWORK = { version: 1, ignoreUrls: ['/skip', { source: 'metrics$', flags: 'i' }], redactHeaders: ['X-Token'], maxBodySize: 5 };

    /** The page's SDK, connected as the web SDK connects. */
    async function sdkSession(port: number, id: string) {
      const app = new WebSocket(`ws://127.0.0.1:${port}/client`);
      cleanup.push(() => app.close());
      await new Promise((resolve) => app.once('open', resolve));
      const welcome = new Promise((resolve) => app.once('message', resolve));
      app.send(
        JSON.stringify({
          t: 'hello',
          protocol: 1,
          session: { id, appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.11.0' }, startedAt: 1, url: 'http://localhost:5173/', plugins: ['console', 'network', 'storage'] },
        }),
      );
      await welcome;
      return app;
    }

    const fetchRequest = (requestId: string, url: string, timestamp = 3, wallTime = Date.now() / 1000) => ({
      requestId,
      type: 'Fetch',
      timestamp,
      wallTime,
      request: { url, method: 'GET', headers: { 'X-Token': 'secret', Accept: '*/*' } },
      initiator: { type: 'script', stack: { callFrames: [{ functionName: 'fetch', url: 'http://localhost:5173/node_modules/.vite/deps/@capybara-devtools_web.js', lineNumber: 1, columnNumber: 1 }, { functionName: 'load', url: 'http://localhost:5173/src/api.ts', lineNumber: 4, columnNumber: 2 }] } },
    });
    const answer = (fake: FakeChrome, sessionId: string, requestId: string, body = '{"items":[1,2,3]}') => {
      fake.handlers['Network.getResponseBody'] = () => ({ body, base64Encoded: false });
      fake.emit('Network.responseReceived', { requestId, type: 'Fetch', timestamp: 3.1, response: { status: 200, headers: { 'content-type': 'application/json', 'x-token': 'echo' }, mimeType: 'application/json' } }, sessionId);
      fake.emit('Network.loadingFinished', { requestId, timestamp: 3.2, encodedDataLength: 40 }, sessionId);
    };

    it('has the page send a request again, with the header its app hides', async () => {
      const { fake, server, port, joined } = await setup();
      await sdkSession(port, 'sdk-1');
      fake.probes.set('T1', { sdk: 'sdk-1', network: NETWORK, flagged: true });
      const { sessionId } = fake.attachPage('about:blank');
      await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
      fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
      fake.emit('Network.requestWillBeSent', fetchRequest('F1', 'http://localhost:5173/api/cart'), sessionId);
      fake.domContent(sessionId);
      await until(() => joined.length > 0);
      const recorded = () => server.recorded().find((one) => one.info.id === 'sdk-1')?.events.filter((event) => event.kind === 'network.request').map((event) => event.payload as Record<string, any>) ?? [];
      await until(() => recorded().some((request) => request.id === 'F1'));
      const evaluate = fake.handlers['Runtime.evaluate']!;
      let sent = '';
      fake.handlers['Runtime.evaluate'] = (params, session) => {
        if (!String(params.expression).includes('noStore')) return evaluate(params, session);
        sent = params.expression as string;
        setTimeout(() => fake.emit('Network.requestWillBeSent', fetchRequest('F2', 'http://localhost:5173/api/cart?n=2'), sessionId), 5);
        return { result: {} };
      };
      const viewer = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
      cleanup.push(() => viewer.close());
      await new Promise((resolve) => viewer.once('open', resolve));
      const result = new Promise<any>((resolve) => viewer.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.t === 'result') resolve(message);
      }));
      viewer.send(JSON.stringify({ t: 'command', id: 'v1', sessionId: 'sdk-1', plugin: 'resend', method: 'send', params: { url: '/api/cart?n=2', headers: { 'X-Token': '[redacted]' }, of: 'F1' } }));
      expect(await result).toMatchObject({ ok: true, result: { id: 'F2' } });
      expect(sent).toContain('"X-Token":"secret"');
      expect(sent).toContain('"url":"http://localhost:5173/api/cart?n=2"');
      await until(() => recorded().some((request) => request.id === 'F2'));
      const again = recorded().find((request) => request.id === 'F2')!;
      expect(again).toMatchObject({ resent: { of: 'F1' }, headers: { 'X-Token': '[redacted]' } });
      expect(again.site).toBeUndefined();
    });

    it('records the fetch and XHR a recent SDK leaves to it from the page’s start, as the app’s settings say', async () => {
      const { fake, server, port, joined } = await setup();
      await sdkSession(port, 'sdk-1');
      fake.probes.set('T1', { sdk: 'sdk-1', network: NETWORK, flagged: true });
      const { sessionId } = fake.attachPage('about:blank');
      await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
      // The flag is set before the page's own scripts run, in the pages this tab reads.
      const flag = fake.callsOf('Page.addScriptToEvaluateOnNewDocument', sessionId).find((call) => call.params.source.includes('__CAPYBARA_BRIDGE__'));
      const flagged = (hostname: string, protocol = 'http:') => {
        const page = createContext({ location: { hostname, protocol } });
        page.top = runInContext('globalThis', page);
        runInContext(flag!.params.source, page);
        return (page.__CAPYBARA_BRIDGE__ as { network?: boolean; until?: number } | undefined)?.network === true;
      };
      expect(['localhost', '127.0.0.1', 'shop.localhost'].map((host) => flagged(host))).toEqual([true, true, true]);
      expect(['xlocalhost', 'example.com'].map((host) => flagged(host))).toEqual([false, false]);
      expect(flagged('localhost', 'file:')).toBe(false);
      fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
      fake.emit('Network.requestWillBeSent', fetchRequest('F1', 'http://localhost:5173/api/cart'), sessionId);
      fake.emit('Network.requestWillBeSent', fetchRequest('F2', 'http://localhost:5173/skip/this'), sessionId);
      fake.emit('Network.requestWillBeSent', fetchRequest('F3', 'http://localhost:5173/Metrics'), sessionId);
      // Started once the lease had run out, as while this process was held up: the SDK recorded it.
      fake.emit('Network.requestWillBeSent', fetchRequest('F4', 'http://localhost:5173/api/late', 3, Date.now() / 1000 + 20), sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'I1', type: 'Image', timestamp: 3, request: { url: 'http://localhost:5173/logo.png', method: 'GET', headers: {} } }, sessionId);
      fake.emit('Network.webSocketCreated', { requestId: 'W1', url: 'ws://localhost:5173/live' }, sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'E1', type: 'EventSource', timestamp: 3, request: { url: 'http://localhost:5173/api/updates', method: 'GET', headers: {} } }, sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'P1', type: 'Ping', timestamp: 3, request: { url: 'http://localhost:5173/api/beacon', method: 'POST', headers: {} } }, sessionId);
      fake.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'the SDK logs this' }], executionContextId: 1, timestamp: Date.now() }, sessionId);
      fake.domContent(sessionId);
      await until(() => joined.length > 0);
      answer(fake, sessionId, 'F1');
      fake.emit('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource', timestamp: Date.now(), url: 'http://localhost:5173/logo.png', networkRequestId: 'I1' } }, sessionId);
      const recorded = () => server.recorded().find((one) => one.info.id === 'sdk-1')?.events ?? [];
      const isAnswer = (event: { kind: string; payload: unknown }) => event.kind === 'network.response' && (event.payload as { id: string }).id === 'F1';
      await until(() => recorded().some(isAnswer) && recorded().some((event) => event.kind === 'log'));
      const requests = recorded().filter((event) => event.kind === 'network.request').map((event) => event.payload as { id: string; headers: Record<string, string>; site?: number });
      expect(requests.map((request) => request.id)).toEqual(['L1', 'F1', 'I1']);
      expect(requests[1]!.headers).toEqual({ 'X-Token': '[redacted]', Accept: '*/*' });
      // A site of the bridge's, far from the SDK's own ids, without the SDK's frame.
      expect(requests[1]!.site).toBeGreaterThan(1_000_000);
      const site = recorded().find((event) => event.kind === 'code.site')?.payload as { stack: string };
      expect(site.stack).not.toContain('@capybara-devtools');
      const response = recorded().find(isAnswer)!.payload as { headers: Record<string, string>; body: { text: string; truncated: boolean } };
      expect(response.headers['x-token']).toBe('[redacted]');
      expect(response.body).toMatchObject({ text: '{"ite', truncated: true });
      // The SDK records logs, sockets, EventSources and beacons itself.
      expect(recorded().filter((event) => event.kind === 'log').map((event) => (event.payload as { source: string }).source)).toEqual(['browser']);
      expect(recorded().some((event) => event.kind === 'ws.connect' || event.kind === 'sse.connect')).toBe(false);
      expect(joined[0]!.options?.note).toBeUndefined();
    });

    it('leaves what the SDK started before the page got the flag to the SDK, and records what starts after', async () => {
      const { fake, server, port } = await setup();
      await sdkSession(port, 'sdk-2');
      fake.probes.set('T1', { sdk: 'sdk-2', network: NETWORK, flagged: false });
      fake.handlers['Runtime.evaluate'] = (params, sessionId) => {
        if (String(params.expression).includes('entryTypes')) {
          return {
            result: {
              value: JSON.stringify({ sdk: 'sdk-2', title: 'Shop', userAgent: 'Chrome', timeOrigin: 1, entryTypes: [], hidden: false, network: NETWORK, flagged: false }),
            },
          };
        }
        if (String(params.expression).includes('flag.until = Date.now() +')) {
          // Started before the answer: the SDK had recorded it.
          fake.emit('Network.requestWillBeSent', fetchRequest('before', 'http://localhost:5173/api/before'), sessionId);
          setTimeout(() => fake.emit('Network.requestWillBeSent', fetchRequest('after', 'http://localhost:5173/api/after', 4), sessionId), 0);
          return { result: { value: Date.now() + 15_000 } };
        }
        return { result: { value: true } };
      };
      // A tab that showed the page before Capybara came.
      fake.attachPage('http://localhost:5173/', { waiting: false });
      const recorded = () => server.recorded().find((one) => one.info.id === 'sdk-2')?.events ?? [];
      await until(() => recorded().some((event) => event.kind === 'network.request'));
      await delay(100);
      expect(recorded().filter((event) => event.kind === 'network.request').map((event) => (event.payload as { id: string }).id)).toEqual(['after']);
    });

    it('records what starts between the page getting the flag and its answer being heard', async () => {
      const { fake, server, port } = await setup();
      await sdkSession(port, 'sdk-5');
      fake.probes.set('T1', { sdk: 'sdk-5', network: NETWORK, flagged: false });
      const probe = JSON.stringify({ sdk: 'sdk-5', title: 'Shop', userAgent: 'Chrome', timeOrigin: 1, entryTypes: [], hidden: false, network: NETWORK, flagged: false });
      fake.handlers['Runtime.evaluate'] = (params, sessionId) => {
        if (String(params.expression).includes('entryTypes')) return { result: { value: probe } };
        if (!String(params.expression).includes('flag.until = Date.now() +')) return { result: { value: true } };
        // The page got it 40 ms before this answer is heard, and its SDK left the request 20 ms later.
        const got = Date.now() - 40;
        setTimeout(() => fake.emit('Network.requestWillBeSent', fetchRequest('between', 'http://localhost:5173/api/between', 4, (got + 20) / 1000), sessionId), 0);
        return { result: { value: got + 15_000 } };
      };
      fake.attachPage('http://localhost:5173/', { waiting: false });
      const recorded = () => server.recorded().find((one) => one.info.id === 'sdk-5')?.events ?? [];
      await until(() => recorded().some((event) => event.kind === 'network.request' && (event.payload as { id: string }).id === 'between'));
    });

    it('records only what an older SDK does not, and says so with the session', async () => {
      const { fake, server, port, joined } = await setup();
      await sdkSession(port, 'sdk-3');
      // SDK 0.9 records WebSockets, but neither EventSources nor beacons.
      fake.probes.set('T1', { sdk: 'sdk-3', version: '0.9.0' });
      const { sessionId } = fake.attachPage('about:blank');
      await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
      fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
      fake.emit('Network.requestWillBeSent', fetchRequest('F1', 'http://localhost:5173/api/cart'), sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'I1', type: 'Image', timestamp: 3, request: { url: 'http://localhost:5173/logo.png', method: 'GET', headers: {} } }, sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'E1', type: 'EventSource', timestamp: 3, request: { url: 'http://localhost:5173/api/updates', method: 'GET', headers: {} } }, sessionId);
      fake.emit('Network.requestWillBeSent', { requestId: 'P1', type: 'Ping', timestamp: 3, request: { url: 'http://localhost:5173/api/beacon', method: 'POST', headers: {} } }, sessionId);
      fake.emit('Network.webSocketCreated', { requestId: 'W1', url: 'ws://localhost:5173/live' }, sessionId);
      fake.domContent(sessionId);
      const recorded = () => server.recorded().find((one) => one.info.id === 'sdk-3')?.events ?? [];
      await until(() => recorded().some((event) => event.kind === 'network.request' && (event.payload as { id: string }).id === 'P1'));
      await delay(50);
      expect(recorded().filter((event) => event.kind === 'network.request').map((event) => (event.payload as { id: string }).id)).toEqual(['L1', 'I1', 'P1']);
      expect(recorded().filter((event) => event.kind === 'sse.connect').map((event) => (event.payload as { id: string }).id)).toEqual(['E1']);
      expect(recorded().some((event) => event.kind === 'ws.connect')).toBe(false);
      expect(joined[0]!.options?.note).toContain('A newer @capybara-devtools/web');
    });

    it('gives the requests back to the SDK at once when it stops reading the page', async () => {
      const { fake, bridge, port, joined } = await setup();
      await sdkSession(port, 'sdk-4');
      fake.probes.set('T1', { sdk: 'sdk-4', network: NETWORK, flagged: true });
      const { sessionId } = fake.attachPage('about:blank');
      await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
      fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
      fake.domContent(sessionId);
      await until(() => joined.length > 0);
      await delay(50);
      await bridge.stop({ closeBrowser: false });
      await until(() => fake.callsOf('Runtime.evaluate', sessionId).some((call) => String(call.params.expression).includes('flag.until = 0')));
    });
  });

  it('reads logged values in the page, through the session that logged them', async () => {
    const { fake, sessions, kinds } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    fake.handlers['Runtime.callFunctionOn'] = () => ({ result: { value: JSON.stringify([{ items: 3 }]) } });
    fake.emit(
      'Runtime.consoleAPICalled',
      {
        type: 'log',
        args: [{ type: 'string', value: 'cart' }, { type: 'object', objectId: 'obj-1', description: 'Object' }],
        executionContextId: 1,
        timestamp: Date.now(),
        stackTrace: { callFrames: [{ functionName: 'addToCart', url: 'http://localhost:5173/src/cart.ts', lineNumber: 11, columnNumber: 4 }] },
      },
      sessionId,
    );
    await until(() => kinds().includes('log'));
    const log = sessions()[0]!.events.find((event) => event.kind === 'log')!;
    expect(log.payload).toMatchObject({ level: 'log', source: 'console', args: ['cart', { items: 3 }] });
    expect(fake.callsOf('Runtime.callFunctionOn')[0]!.sessionId).toBe(sessionId);
    await until(() => fake.callsOf('Runtime.releaseObject').length > 0);
    expect(fake.callsOf('Runtime.releaseObject')[0]).toMatchObject({ sessionId, params: { objectId: 'obj-1' } });
  });

  it('keeps what the collector measured and drops anything else the page sends through its binding', async () => {
    const { fake, sessions, kinds } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const send = (payload: string) => fake.emit('Runtime.bindingCalled', { name: '__capybaraPerf', payload, executionContextId: 1 }, sessionId);
    send(JSON.stringify({ kind: 'log', payload: { level: 'log' } }));
    send(JSON.stringify({ kind: 'perf.metric', payload: [] }));
    send('not json');
    send(JSON.stringify({ kind: 'perf.metric', payload: { name: 'X', padding: 'x'.repeat(600 * 1024) } }));
    send(JSON.stringify({ kind: 'perf.metric', payload: { name: 'LCP', value: 1_200 }, ts: 1_700_000_005_000, mono: 5_000.4 }));
    await until(() => kinds().includes('perf.metric'));
    const metrics = sessions()[0]!.events.filter((event) => event.kind === 'perf.metric');
    expect(metrics.map((event) => event.payload)).toEqual([{ name: 'LCP', value: 1_200 }]);
    // Dated by the page's clocks, which may be a phone's.
    expect(metrics[0]).toMatchObject({ ts: 1_700_000_005_000, mono: 5_000.4 });
    expect(kinds().filter((kind) => kind === 'log')).toHaveLength(0);
  });

  it('reloads the tab for app.reload, as reload_app asks', async () => {
    const { fake, port, sessions } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const ui = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
    cleanup.push(() => ui.close());
    await new Promise((resolve) => ui.once('open', resolve));
    const answer = new Promise<any>((resolve) =>
      ui.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.t === 'result' && message.id === 'r1') resolve(message);
      }),
    );
    ui.send(JSON.stringify({ t: 'command', id: 'r1', sessionId: sessions()[0]!.info.id, plugin: 'app', method: 'reload' }));
    expect(await answer).toMatchObject({ ok: true, result: { reloading: true } });
    await until(() => fake.callsOf('Page.reload', sessionId).length > 0);
  });

  it('reads a script’s body when a viewer asks, and logs what the browser reported with the request it is about', async () => {
    const { fake, port, sessions, kinds } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    fake.handlers['Network.getResponseBody'] = async () => ({ body: 'export const a = 1;', base64Encoded: false });
    fake.emit('Network.requestWillBeSent', { requestId: '9.1', type: 'Script', timestamp: 3, request: { url: 'http://localhost:5173/src/a.ts', method: 'GET', headers: {} } }, sessionId);
    fake.emit('Network.responseReceived', { requestId: '9.1', type: 'Script', timestamp: 3.1, response: { status: 404, statusText: 'Not Found', headers: { 'content-type': 'text/javascript' } } }, sessionId);
    fake.emit('Network.loadingFinished', { requestId: '9.1', timestamp: 3.2, encodedDataLength: 40 }, sessionId);
    fake.emit(
      'Log.entryAdded',
      { entry: { source: 'network', level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', timestamp: Date.now(), url: 'http://localhost:5173/src/a.ts', networkRequestId: '9.1' } },
      sessionId,
    );
    await until(() => kinds().includes('network.response') && kinds().includes('log'));
    // The script's body was left in the browser.
    expect(fake.callsOf('Network.getResponseBody')).toHaveLength(0);
    const log = sessions()[0]!.events.find((event) => event.kind === 'log')!.payload;
    expect(log).toMatchObject({ level: 'error', source: 'browser', request: '9.1', args: ['Failed to load resource: the server responded with a status of 404 (Not Found)', 'http://localhost:5173/src/a.ts'] });

    const ui = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
    cleanup.push(() => ui.close());
    await new Promise((resolve) => ui.once('open', resolve));
    const answers = new Map<string, any>();
    ui.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t === 'result') answers.set(message.id, message);
    });
    const ask = (id: string, requestId: string) =>
      ui.send(JSON.stringify({ t: 'command', id, sessionId: sessions()[0]!.info.id, plugin: 'network', method: 'body', params: { id: requestId } }));
    ask('b1', '9.1');
    ask('b2', 'nope');
    await until(() => answers.size === 2);
    expect(answers.get('b1')).toMatchObject({ ok: true, result: { kind: 'text', text: 'export const a = 1;' } });
    expect(answers.get('b2')).toMatchObject({ ok: false });
    expect(fake.callsOf('Network.getResponseBody', sessionId)[0]!.params).toEqual({ requestId: '9.1' });
  });

  it('sets up frames and workers under a tab, reads their logs as part of its page, measures only the page, and leaves service workers out', async () => {
    const { fake, sessions, kinds } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const frame = fake.attachChild(sessionId, 'iframe', 'https://widgets.example/embed');
    const worker = fake.attachChild(sessionId, 'worker', 'http://localhost:5173/worker.js');
    const serviceWorker = fake.attachChild(sessionId, 'service_worker', 'http://localhost:5173/sw.js');
    await until(() => [frame, worker, serviceWorker].every((one) => fake.callsOf('Runtime.runIfWaitingForDebugger', one).length > 0));
    expect(fake.calls.filter((call) => call.sessionId === frame).map((call) => call.method)).toEqual([
      'Target.setAutoAttach',
      'Network.enable',
      'Page.enable',
      'Runtime.enable',
      'Log.enable',
      'Audits.enable',
      'Runtime.runIfWaitingForDebugger',
    ]);
    expect(fake.calls.filter((call) => call.sessionId === worker).map((call) => call.method)).toEqual([
      'Network.enable',
      'Runtime.enable',
      'Log.enable',
      'Runtime.runIfWaitingForDebugger',
    ]);
    expect(fake.calls.filter((call) => call.sessionId === serviceWorker).map((call) => call.method)).toEqual(['Runtime.runIfWaitingForDebugger']);
    const log = (text: string, from: string) =>
      fake.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: text }], executionContextId: 7, timestamp: Date.now() }, from);
    log('from the sw', serviceWorker);
    log('from the frame', frame);
    log('from the worker', worker);
    await until(() => kinds().filter((kind) => kind === 'log').length === 2);
    await delay(50);
    const logs = sessions()[0]!.events.filter((event) => event.kind === 'log').map((event) => (event.payload as { args: string[] }).args[0]);
    expect(logs).toEqual(['from the frame', 'from the worker']);
  });

  it('lets go of targets that are not tabs, such as extensions’ service workers', async () => {
    const { fake } = await setup();
    const sessionId = fake.attachOther('service_worker', 'chrome-extension://abc/background.js');
    await until(() => fake.callsOf('Target.detachFromTarget').length > 0);
    expect(fake.calls.filter((call) => call.sessionId === sessionId).map((call) => call.method)).toEqual(['Runtime.runIfWaitingForDebugger']);
    expect(fake.callsOf('Target.detachFromTarget')[0]!.params).toEqual({ sessionId });
  });

  it('shows no row for a preflight of its own', async () => {
    const { fake, sessions } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    fake.emit(
      'Network.requestWillBeSent',
      { requestId: 'pf-1', type: 'Other', timestamp: 3, request: { url: 'http://api.localhost/cart', method: 'OPTIONS', headers: {} }, initiator: { type: 'preflight', requestId: '42.1' } },
      sessionId,
    );
    fake.emit('Network.requestWillBeSent', { requestId: '42.1', type: 'Fetch', timestamp: 3, request: { url: 'http://api.localhost/cart', method: 'PUT', headers: {} }, initiator: { type: 'script' } }, sessionId);
    await until(() => sessions()[0]!.events.filter((event) => event.kind === 'network.request').length === 2);
    await delay(50);
    const requests = sessions()[0]!.events.filter((event) => event.kind === 'network.request').map((event) => (event.payload as { method: string }).method);
    expect(requests).toEqual(['GET', 'PUT']);
  });

  it('tells its state: open with the tabs it reads, idle once the browser is gone', async () => {
    const { fake, bridge, sessions } = await setup();
    let changes = 0;
    bridge.subscribe(() => changes++);
    await loadedTab(fake, sessions);
    expect(bridge.status()).toEqual({ state: 'open', browsers: [{ id: 'b1', kind: 'own', name: 'Chrome 158', tabs: 1 }] });
    expect(changes).toBeGreaterThan(0);
    fake.disconnect();
    await until(() => bridge.status().state === 'idle');
    expect(bridge.status().browsers).toEqual([]);
  });

  it('closes Capybara’s Chrome when asked, and when it stops only if told to', async () => {
    const first = await setup();
    await first.bridge.act({ kind: 'close' });
    expect(first.fake.callsOf('Browser.close')).toHaveLength(1);

    const second = await setup();
    await second.bridge.stop({ closeBrowser: false });
    expect(second.fake.callsOf('Browser.close')).toHaveLength(0);
    const third = await setup();
    await third.bridge.stop({ closeBrowser: true });
    expect(third.fake.callsOf('Browser.close')).toHaveLength(1);
  });

  it('closes Capybara’s Chrome that was still starting as Capybara quits', async () => {
    const fake = await new FakeChrome().start();
    const dataDir = mkdtempSync(join(tmpdir(), 'capybara-chrome-'));
    mkdirSync(join(dataDir, 'Chrome'), { recursive: true });
    writeFileSync(join(dataDir, 'Chrome', 'DevToolsActivePort'), `${fake.port}\n${fake.path}`);
    let answer: () => void = () => {};
    fake.handlers['Target.setAutoAttach'] = () => new Promise<object>((resolve) => (answer = () => resolve({})));
    const bridge = startChromeBridge({ port: 1, version: '0.0.0-test', join: () => undefined, setPerfControl: () => {}, setMockControl: () => {}, dataDir, browsers: () => [], adb: join(dataDir, 'no-adb') });
    cleanup.push(async () => {
      await fake.close();
      rmSync(dataDir, { recursive: true, force: true });
    });
    await until(() => fake.callsOf('Target.setAutoAttach').length > 0);
    const stopped = bridge.stop({ closeBrowser: true });
    // It answers once Capybara is already stopping.
    answer();
    await stopped;
    expect(fake.callsOf('Browser.close')).toHaveLength(1);
  });

  it('says what to do when no browser is installed', async () => {
    const { bridge } = await setup({ running: false });
    await expect(bridge.act({ kind: 'open', url: 'http://localhost:5173/' })).rejects.toThrow(/No Chrome, Edge, Brave or Chromium/);
    expect(bridge.status().state).toBe('idle');
  });

  it('reads a browser given by its address on this computer, and refuses one elsewhere', async () => {
    const fake = await new FakeChrome().start();
    cleanup.push(() => fake.close());
    const { bridge } = await setup({ running: false, options: { endpoint: `http://127.0.0.1:${fake.port}` } });
    await until(() => bridge.status().browsers.length === 1);
    expect(bridge.status().browsers[0]).toMatchObject({ kind: 'endpoint', name: 'Chrome 158' });
    expect(fake.origins).toEqual([undefined]);

    const { hints } = await setup({ running: false, options: { endpoint: 'http://192.168.1.5:9222' } });
    await until(() => hints.length > 0);
    expect(hints[0]).toMatch(/Only a browser on this computer/);
  });

  it('names browsers as people call them', () => {
    expect(browserName('Chrome/158.0.8127.108')).toBe('Chrome 158');
    expect(browserName('HeadlessChrome/158.0.8127.108')).toBe('Chrome 158');
    expect(browserName('Edg/158.0.3000.1')).toBe('Edge 158');
    expect(browserName(undefined)).toBe('Chrome');
  });
});

/** adb as it answers for an emulator with Chrome and an app's WebView; it forwards every socket to `chromePort`. */
function fakeAdb(dir: string, chromePort: number) {
  const file = join(dir, 'fake-adb.mjs');
  const log = join(dir, 'adb.log');
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'version') console.log('Android Debug Bridge version 1.0.41');
else if (args[0] === 'devices') console.log('List of devices attached\\nemulator-5580          device product:sdk_gphone64_arm64 model:Pixel_Fold transport_id:3\\n');
else if (args[0] === '-s') {
  const [, , command, ...rest] = args;
  if (command === 'shell' && rest[1] === '/proc/net/unix') {
    console.log('Num       RefCount Protocol Flags    Type St Inode Path');
    console.log('0000000000000000: 00000002 00000000 00010000 0001 01 28528 @stetho_com.example.app_devtools_remote');
    console.log('0000000000000000: 00000002 00000000 00010000 0001 01 42198 @webview_devtools_remote_4433');
    console.log('0000000000000000: 00000002 00000000 00010000 0001 01 42199 @chrome_devtools_remote');
  } else if (command === 'shell' && rest[1] === '/proc/4433/cmdline') process.stdout.write('dev.capybara.webviewtest\\0');
  else if (command === 'forward' && rest[0] === 'tcp:0') console.log('${chromePort}');
}
`,
  );
  chmodSync(file, 0o755);
  return { adb: file, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) };
}

describe('Chrome bridge on Android', () => {
  it('lists the browsers of the devices adb sees, the WebView of each app by its package', async () => {
    const fake = await new FakeChrome().start();
    cleanup.push(() => fake.close());
    const dir = mkdtempSync(join(tmpdir(), 'capybara-adb-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const { adb, calls } = fakeAdb(dir, fake.port);
    const { bridge } = await setup({ running: false, options: { adb } });
    await until(() => bridge.status().android === true);
    expect(await bridge.act({ kind: 'devices' })).toEqual([
      { serial: 'emulator-5580', device: 'Pixel Fold', socket: 'webview_devtools_remote_4433', name: 'WebView · dev.capybara.webviewtest' },
      { serial: 'emulator-5580', device: 'Pixel Fold', socket: 'chrome_devtools_remote', name: 'Chrome' },
    ]);
    // Every command but the lookups of adb itself and its devices names the device.
    for (const args of calls()) if (args[0] !== 'version' && args[0] !== 'devices') expect(args.slice(0, 2)).toEqual(['-s', 'emulator-5580']);
  });

  it('reads a WebView through a port adb forwards, never asks it for /json/protocol, and removes the rule after', async () => {
    const fake = await new FakeChrome().start();
    cleanup.push(() => fake.close());
    fake.product = 'Chrome/158.0.8127.46';
    const dir = mkdtempSync(join(tmpdir(), 'capybara-adb-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const { adb, calls } = fakeAdb(dir, fake.port);
    const { bridge } = await setup({ running: false, options: { adb } });
    expect(await bridge.act({ kind: 'android', serial: 'emulator-5580', socket: 'webview_devtools_remote_4433' })).toEqual({ browser: 'b1' });
    expect(bridge.status().browsers).toEqual([{ id: 'b1', kind: 'android', name: 'WebView 158 · dev.capybara.webviewtest', device: 'Pixel Fold', tabs: 0 }]);
    expect(calls()).toContainEqual(['-s', 'emulator-5580', 'forward', 'tcp:0', 'localabstract:webview_devtools_remote_4433']);
    expect(fake.paths).toEqual(['/json/version']);
    // Asked again, the same WebView is not read twice.
    expect(await bridge.act({ kind: 'android', serial: 'emulator-5580', socket: 'webview_devtools_remote_4433' })).toEqual({ browser: 'b1' });
    fake.disconnect();
    await until(() => calls().some((args) => args[2] === 'forward' && args[3] === '--remove'));
    expect(calls()).toContainEqual(['-s', 'emulator-5580', 'forward', '--remove', `tcp:${fake.port}`]);
    expect(bridge.status().browsers).toEqual([]);
  });

  it('reads every browser of the devices given as it starts', async () => {
    const fake = await new FakeChrome().start();
    cleanup.push(() => fake.close());
    const dir = mkdtempSync(join(tmpdir(), 'capybara-adb-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const { adb } = fakeAdb(dir, fake.port);
    const { bridge } = await setup({ running: false, options: { adb, android: ['emulator-5580'] } });
    await until(() => bridge.status().browsers.length === 2);
    expect(bridge.status().browsers.map((browser) => browser.name).sort()).toEqual(['Chrome 158', 'WebView 158 · dev.capybara.webviewtest']);
  });

  it('says so when adb is missing', async () => {
    const { bridge } = await setup({ running: false });
    await expect(bridge.act({ kind: 'devices' })).rejects.toThrow(/adb was not found/);
    expect(bridge.status().android).toBeUndefined();
  });
});

describe('Chrome bridge: slowing a page down', () => {
  it('slows the page, its frames and its workers down for a viewer on this computer, and tells the session', async () => {
    const { fake, port, sessions, logs } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const frame = fake.attachChild(sessionId, 'iframe', 'http://localhost:4000/frame.html');
    const worker = fake.attachChild(sessionId, 'worker', 'http://localhost:5173/worker.js');
    const serviceWorker = fake.attachChild(sessionId, 'service_worker', 'http://localhost:5173/sw.js');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', serviceWorker).length > 0);
    const perf = await perfViewer(port);
    const result = await perf<Record<string, unknown>>(sessions()[0]!.info.id, { kind: 'conditions', cpu: 4, network: 'slow-4g' });
    expect(result).toEqual({ cpu: 4, network: 'slow-4g', since: expect.any(Number) });
    // Not the probes, which ask each command with no parameters.
    const sent = (target: string) =>
      fake.calls
        .filter((call) => call.sessionId === target && /Emulation|NetworkConditions|NetworkState|Network\.(enable|disable)$/.test(call.method) && (call.method === 'Network.enable' || Object.keys(call.params).length > 0))
        .map((call) => call.method);
    expect(sent(sessionId)).toEqual(['Network.enable', 'Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditionsByRule', 'Network.overrideNetworkState']);
    expect(sent(frame)).toEqual(['Network.enable', 'Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditionsByRule', 'Network.overrideNetworkState']);
    expect(sent(worker)).toEqual(['Network.enable', 'Network.emulateNetworkConditionsByRule']);
    expect(sent(serviceWorker)).toEqual(['Network.enable', 'Network.emulateNetworkConditionsByRule']);
    expect(fake.callsOf('Emulation.setCPUThrottlingRate', sessionId).at(-1)!.params).toEqual({ rate: 4 });
    await until(() => latestEnv(sessions()[0]!.events)?.conditions);
    expect(latestEnv(sessions()[0]!.events)).toMatchObject({ source: 'chrome', timeOrigin: 1_000, conditions: result, controls: ['cpu', 'network', 'cache', 'overlays', 'monitor'] });
    expect(logs.at(-1)).toBe('Capybara slows localhost:5173 down in Chrome 158: CPU 4× · Slow 4G, until it is turned off.');
  });

  it('gives a frame that attaches later the conditions in its own batch, before it runs', async () => {
    const { fake, port, sessions } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const perf = await perfViewer(port);
    await perf(sessions()[0]!.info.id, { kind: 'conditions', cpu: 6, cacheDisabled: true });
    const frame = fake.attachChild(sessionId, 'iframe', 'http://localhost:4000/frame.html');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', frame).length > 0);
    const methods = fake.calls.filter((call) => call.sessionId === frame).map((call) => call.method);
    expect(methods.at(-1)).toBe('Runtime.runIfWaitingForDebugger');
    expect(methods).toContain('Network.setCacheDisabled');
    expect(fake.callsOf('Emulation.setCPUThrottlingRate', frame)[0]!.params).toEqual({ rate: 6 });
    expect(methods.indexOf('Network.enable')).toBeLessThan(methods.indexOf('Network.setCacheDisabled'));
  });

  it('keeps them through a reload, and stops where the tab goes to a page Capybara does not read', async () => {
    const { fake, port, sessions, hints } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const perf = await perfViewer(port);
    const set = await perf<{ since: number }>(sessions()[0]!.info.id, { kind: 'conditions', cpu: 4 });
    fake.navigate(sessionId, 'http://localhost:5173/', 'L2');
    fake.domContent(sessionId);
    await until(() => sessions().length === 2);
    await until(() => latestEnv(sessions()[1]!.events));
    // Chrome keeps them through the reload (spike 19): nothing is sent again, and the new page load is told.
    expect(latestEnv(sessions()[1]!.events)?.conditions).toEqual({ cpu: 4, since: set.since });
    const rates = () => fake.callsOf('Emulation.setCPUThrottlingRate', sessionId).filter((call) => call.params.rate !== undefined);
    expect(rates()).toHaveLength(1);
    fake.navigate(sessionId, 'https://example.com/', 'L3');
    await until(() => rates().length === 2);
    expect(rates()[1]!.params).toEqual({ rate: 1 });
    await until(() => hints.length > 0);
    expect(hints.at(-1)).toBe('Capybara stopped slowing down a tab of Chrome 158: it went to example.com, which Capybara does not read.');
  });

  it('runs the page at full speed again on reset, and keeps what came before for what was measured then', async () => {
    const { fake, port, sessions } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const perf = await perfViewer(port);
    const id = sessions()[0]!.info.id;
    await perf(id, { kind: 'conditions', network: '3g', cacheDisabled: true, overlays: ['fps', 'paint'] });
    expect(await perf(id, { kind: 'reset' })).toEqual({ since: expect.any(Number) });
    const undone = (method: string) => fake.callsOf(method, sessionId).at(-1)!.params;
    expect(undone('Network.emulateNetworkConditionsByRule')).toEqual({ emulateOfflineServiceWorker: false, matchedNetworkConditions: [] });
    expect(undone('Network.overrideNetworkState')).toEqual({ offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    expect(undone('Network.setCacheDisabled')).toEqual({ cacheDisabled: false });
    expect(undone('Overlay.setShowFPSCounter')).toEqual({ show: false });
    expect(undone('Overlay.setShowPaintRects')).toEqual({ result: false });
    await until(() => (latestEnv(sessions()[0]!.events)?.earlier as unknown[] | undefined)?.length === 1);
    const env = latestEnv(sessions()[0]!.events)!;
    expect(env.conditions).toEqual({ since: expect.any(Number) });
    expect(env.earlier).toEqual([{ network: '3g', cacheDisabled: true, overlays: ['fps', 'paint'], since: expect.any(Number) }]);
    await expect(perf(id, { kind: 'conditions', cpu: 50 })).rejects.toThrow('CPU slowdown goes from 1 to 20');
    await expect(perf(id, { kind: 'conditions', network: '5g' as never })).rejects.toThrow('No network preset 5g');
  });

  it('leaves out a control the browser lacks, and says why', async () => {
    const { fake, port, sessions } = await setup();
    fake.handlers['Emulation.setCPUThrottlingRate'] = () => {
      throw Object.assign(new Error("'Emulation.setCPUThrottlingRate' wasn't found"), { code: -32601 });
    };
    await loadedTab(fake, sessions);
    await until(() => latestEnv(sessions()[0]!.events));
    expect(latestEnv(sessions()[0]!.events)).toMatchObject({
      controls: ['network', 'cache', 'overlays', 'monitor'],
      notes: ['Chrome 158 cannot slow its CPU down through the DevTools protocol, so Capybara cannot either.'],
    });
    const perf = await perfViewer(port);
    await expect(perf(sessions()[0]!.info.id, { kind: 'conditions', cpu: 4 })).rejects.toThrow('Chrome 158 cannot slow its CPU down');
    expect(await perf(sessions()[0]!.info.id, { kind: 'conditions', network: 'fast-4g' })).toEqual({ network: 'fast-4g', since: expect.any(Number) });
  });

  it('marks the requests its network rule slowed down, and says when another client’s rule wins', async () => {
    const { fake, port, sessions, hints } = await setup();
    let rules = 0;
    fake.handlers['Network.emulateNetworkConditionsByRule'] = (params) => ({ ruleIds: params.matchedNetworkConditions.map(() => `R${++rules}`) });
    const exempt = () => fake.callsOf('Network.emulateNetworkConditionsByRule').find((call) => call.params.matchedNetworkConditions?.length)?.params.matchedNetworkConditions[0];
    const { sessionId } = await loadedTab(fake, sessions);
    const perf = await perfViewer(port);
    await perf(sessions()[0]!.info.id, { kind: 'conditions', network: 'slow-4g' });
    const request = (requestId: string, rule: string) => {
      fake.emit('Network.requestWillBeSent', { requestId, type: 'Fetch', timestamp: 3, request: { url: `http://localhost:5173/api/${requestId}`, method: 'GET', headers: {} }, initiator: { type: 'script' } }, sessionId);
      fake.emit('Network.requestWillBeSentExtraInfo', { requestId, headers: { accept: '*/*' }, associatedCookies: [], appliedNetworkConditionsId: rule }, sessionId);
      fake.emit('Network.responseReceived', { requestId, type: 'Fetch', timestamp: 3.6, hasExtraInfo: true, response: { status: 204, headers: {} } }, sessionId);
      fake.emit('Network.responseReceivedExtraInfo', { requestId, headers: {}, statusCode: 204 }, sessionId);
      fake.emit('Network.loadingFinished', { requestId, timestamp: 3.7, encodedDataLength: 0 }, sessionId);
    };
    // R1 leaves Capybara's own port alone; R2 slows the rest.
    expect(exempt()).toEqual({ urlPattern: `*://*:${port}/*`, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    request('mine', 'R2');
    request('own', 'R1');
    request('theirs', 'DEVTOOLS-1');
    const extra = (id: string) => sessions()[0]!.events.find((event) => event.kind === 'network.extra' && (event.payload as { id: string }).id === id)?.payload;
    await until(() => extra('mine') && extra('own') && extra('theirs'), 4_000);
    expect(extra('mine')).toMatchObject({ throttled: true });
    expect(extra('own')).not.toHaveProperty('throttled');
    expect(extra('theirs')).not.toHaveProperty('throttled');
    expect(hints.at(-1)).toMatch(/^Another DevTools client slows the network of localhost:5173 in Chrome 158.*Capybara's Slow 4G does not apply/);
  });

  it('reads the Performance monitor while a viewer watches, then turns it off', async () => {
    const { fake, port, sessions } = await setup();
    let readings = 0;
    fake.handlers['Performance.getMetrics'] = () => {
      readings++;
      return { metrics: [{ name: 'Timestamp', value: readings }, { name: 'TaskDuration', value: readings * 0.25 }, { name: 'Nodes', value: 321 }, { name: 'JSHeapUsedSize', value: 2_000_000 }] };
    };
    const { sessionId } = await loadedTab(fake, sessions);
    const perf = await perfViewer(port);
    const { until: end } = await perf<{ until: number }>(sessions()[0]!.info.id, { kind: 'monitor', ttl: 2_200 });
    expect(end).toBeGreaterThan(Date.now());
    expect(fake.callsOf('Performance.enable', sessionId)[0]!.params).toEqual({ timeDomain: 'timeTicks' });
    const samples = () => sessions()[0]!.events.filter((event) => event.kind === 'perf.samples').map((event) => event.payload as { source: string; samples: Array<{ values: Record<string, number> }> });
    await until(() => samples().length >= 2, 4_000);
    expect(samples()[0]!.source).toBe('chrome');
    expect(samples()[1]!.samples[0]!.values).toEqual({ domNodes: 321, jsHeap: 2_000_000, cpu: 25 });
    await until(() => fake.callsOf('Performance.disable', sessionId).length > 0, 4_000);
  });

  it('adds its controls to the session of a page that runs the SDK', async () => {
    const { fake, port, server, joined } = await setup();
    const app = new WebSocket(`ws://127.0.0.1:${port}/client`);
    cleanup.push(() => app.close());
    await new Promise((resolve) => app.once('open', resolve));
    const welcome = new Promise((resolve) => app.once('message', resolve));
    app.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'sdk-1', appName: 'Shop', platform: 'web', sdk: { name: '@capybara-devtools/web', version: '0.11.0' }, startedAt: 1, url: 'http://localhost:5173/' } }));
    await welcome;
    fake.probes.set('T1', { sdk: 'sdk-1' });
    const { sessionId } = fake.attachPage('about:blank');
    await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
    fake.navigate(sessionId, 'http://localhost:5173/', 'L1');
    fake.domContent(sessionId);
    await until(() => joined.length > 0);
    const perf = await perfViewer(port);
    expect(await perf('sdk-1', { kind: 'conditions', cpu: 2 })).toEqual({ cpu: 2, since: expect.any(Number) });
    const events = () => server.recorded().find((recorded) => recorded.info.id === 'sdk-1')!.events;
    await until(() => latestEnv(events())?.conditions);
    expect(latestEnv(events())).toMatchObject({ source: 'chrome', conditions: { cpu: 2 }, controls: ['cpu', 'network', 'cache', 'overlays', 'monitor'] });
  });
});

describe('Chrome bridge: mock rules', () => {
  const paused = (fake: FakeChrome, sessionId: string, url: string, requestId: string, extra: object = {}) =>
    fake.emit('Fetch.requestPaused', { requestId: `f-${requestId}`, networkId: requestId, resourceType: 'Fetch', request: { url, method: 'GET', headers: {} }, ...extra }, sessionId);
  const sent = (fake: FakeChrome, sessionId: string, url: string, requestId: string) =>
    fake.emit('Network.requestWillBeSent', { requestId, loaderId: 'L', type: 'Fetch', timestamp: 3, wallTime: Date.now() / 1000, request: { url, method: 'GET', headers: {} }, initiator: { type: 'script' } }, sessionId);
  async function mocker(port: number) {
    const ui = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
    cleanup.push(() => ui.close());
    const answers = new Map<string, (message: any) => void>();
    ui.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t === 'result') answers.get(message.id)?.(message);
    });
    await new Promise((resolve) => ui.once('open', resolve));
    let n = 0;
    return (sessionId: string, op: object) =>
      new Promise<any>((resolve, reject) => {
        const id = `m${++n}`;
        answers.set(id, (message) => (message.ok ? resolve(message.result) : reject(new Error(message.error))));
        ui.send(JSON.stringify({ t: 'mock', id, sessionId, ...op }));
      });
  }
  const respond = (url: string) => ({ op: 'set', rule: { match: { kind: 'exact', url }, action: 'respond', status: 500 } });

  it('go on through a reload, mark their requests, and end where the tab goes to another site', async () => {
    const { fake, port, sessions } = await setup();
    const { sessionId } = await loadedTab(fake, sessions);
    const mock = await mocker(port);
    const first = sessions()[0]!.info;
    expect(first.plugins).toContain('mock');
    await mock(first.id, respond('/api/cart'));
    await until(() => fake.callsOf('Fetch.enable', sessionId).length === 1);
    expect(fake.callsOf('Fetch.disable')).toHaveLength(0);
    // Paused before the browser tells of it: the mark waits for the request it is about.
    paused(fake, sessionId, 'http://localhost:5173/api/cart', 'R1');
    await until(() => fake.callsOf('Fetch.fulfillRequest', sessionId).length === 1);
    sent(fake, sessionId, 'http://localhost:5173/api/cart', 'R1');
    const marked = (index: number) => sessions()[index]?.events.filter((event) => event.kind === 'network.mock').map((event) => event.payload);
    await until(() => marked(0)?.length);
    expect(marked(0)).toEqual([{ id: 'R1', rule: expect.any(String), action: 'respond', label: '/api/cart → 500' }]);

    // The reload's first request goes out before the page has a session again.
    fake.navigate(sessionId, 'http://localhost:5173/', 'L2');
    paused(fake, sessionId, 'http://localhost:5173/api/cart', 'R2');
    await until(() => fake.callsOf('Fetch.fulfillRequest', sessionId).length === 2);
    sent(fake, sessionId, 'http://localhost:5173/api/cart', 'R2');
    fake.domContent(sessionId);
    await until(() => marked(1)?.length);
    expect(fake.callsOf('Fetch.disable')).toHaveLength(0);

    // The document of another site is not the app's, though its address has what a rule looks for.
    paused(fake, sessionId, 'http://localhost:9000/api/cart', 'R3', { resourceType: 'Document', frameId: fake.targetOf.get(sessionId) });
    await until(() => fake.callsOf('Fetch.continueRequest', sessionId).length === 1);
    fake.navigate(sessionId, 'http://localhost:9000/api/cart', 'L3');
    await until(() => fake.callsOf('Fetch.disable', sessionId).length === 1);
  });

  it('are the bridge’s to apply for an SDK that leaves its requests to it, and not for an older one', async () => {
    const { fake, port, server } = await setup();
    const app = async (id: string, plugins: string[]) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/client`);
      cleanup.push(() => socket.close());
      await new Promise((resolve) => socket.once('open', resolve));
      socket.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id, appName: id, platform: 'web', url: 'http://localhost:5173/', sdk: { name: '@capybara-devtools/web', version: '0.11.0' }, startedAt: 1, plugins } }));
      await until(() => server.recorded().some((one) => one.info.id === id));
    };
    const load = async (id: string, loaderId: string, network: Record<string, unknown> | null) => {
      const { sessionId, targetId } = fake.attachPage('about:blank');
      await until(() => fake.callsOf('Runtime.runIfWaitingForDebugger', sessionId).length > 0);
      fake.probes.set(targetId, { sdk: id, network, flagged: network !== null });
      fake.navigate(sessionId, 'http://localhost:5173/', loaderId);
      fake.domContent(sessionId);
      return sessionId;
    };
    const mock = await mocker(port);
    await app('new', ['network', 'mock']);
    const sessionId = await load('new', 'L1', { version: 1, ignoreUrls: [], redactHeaders: [], maxBodySize: 1_000 });
    await mock('new', respond('/api/cart'));
    await until(() => fake.callsOf('Fetch.enable', sessionId).length === 1);
    await app('old', ['network']);
    await load('old', 'L2', null);
    await delay(50);
    await expect(mock('old', respond('/api/cart'))).rejects.toThrow('update its Capybara SDK');
  });
});
