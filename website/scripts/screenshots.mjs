// Captures the Capybara UI showing made-up apps, for the website. Needs the product built
// (`npm run build`) and Google Chrome. Writes WebP files into src/assets/screenshots/, then
// renders the link preview card (scripts/og.html) into public/og.png.
//   node scripts/screenshots.mjs [scene ...]   scenes: network, stream, why, around, mocks, server, chrome, logs, storage, state, performance,
//   performance-app, performance-interaction, performance-renders, performance-timeline, remote, remote-phone, og
//   (default: all)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { delay, launchChrome, until } from './chrome.mjs';
import { checkout } from './demo-checkout.mjs';
import { apps } from './demo-data.mjs';
import { nativeShop } from './demo-native.mjs';
import { demoRecording } from './demo-recording.mjs';
import { shopPage, shopServer } from './demo-server.mjs';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const serverModule = path('../../packages/cli/dist/server.js');
const protocolModule = path('../../packages/protocol/dist/index.js');
const uiDir = path('../../packages/ui/dist/');
// SHOTS_DIR: somewhere else, as for captures to look at before they go on the website.
const outDir = process.env.SHOTS_DIR ? `${process.env.SHOTS_DIR.replace(/\/$/, '')}/` : path('../src/assets/screenshots/');

for (const required of [serverModule, protocolModule, uiDir]) {
  if (!existsSync(required)) {
    console.error(`[website] ${required} not found. Run \`npm run build\` from the repo root first.`);
    process.exit(1);
  }
}
const { createServer } = await import(serverModule);
const { PROTOCOL_VERSION } = await import(protocolModule);

// The device button only appears when other devices may open the UI. The address it shows is made up, so no
// real one ends up on the website; its QR code encodes the same one.
const REMOTE_UI = `(() => {
  const Native = window.WebSocket;
  const rewrite = (data) => {
    try {
      const message = JSON.parse(data);
      if (message.server) Object.assign(message.server, { addresses: ['192.168.1.42'], port: 7357, remoteUi: true });
      return JSON.stringify(message);
    } catch {
      return data;
    }
  };
  window.WebSocket = class extends Native {
    get onmessage() {
      return super.onmessage;
    }
    set onmessage(handler) {
      super.onmessage = (event) => handler.call(this, new MessageEvent('message', { data: rewrite(event.data) }));
    }
  };
})();`;

// The hero shows the whole window; the rest sit in feature cards, so they are shorter.
const scenes = {
  network: {
    app: apps.web,
    height: 800,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/api/products?');
      await page.click('.subtabs [role=tab]', 'Response');
      await page.click('.tree-branch', '0: {id');
    },
  },
  stream: {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/api/assistant');
      await page.click('.subtabs [role=tab]', 'Events');
      // The list follows the newest event; the start of the answer shows more kinds of events.
      await page.evaluate(`(() => {
        const list = document.querySelector('.ws-list.events');
        list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
        list.scrollTop = 0;
        return true;
      })()`);
      await delay(300);
      await page.click('.events [role=option]', '"Roasted"');
    },
  },
  why: {
    app: apps.web,
    height: 620,
    // The server repeats the failed request, so it needs a real API without CORS headers to talk to.
    needsRewardsApi: true,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/api/rewards');
      await page.click('.subtabs [role=tab]', 'Response');
      await page.click('button', 'Find out why');
      await page.waitFor('.diagnosis');
    },
  },
  // An error, and what the other tabs recorded around it: the press, its actions and the request that was refused.
  around: {
    app: checkout,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Logs');
      await page.click('.log-line.clickable', 'Checkout failed');
      await page.click('.around-toggle');
      await page.waitFor('.around-item');
      await page.evaluate(`document.querySelector('.around-item.anchor').scrollIntoView({ block: 'center' }); true`);
      await delay(300);
    },
  },
  // Mock rules, and the requests they were for: an API that is slow and broken, one answer changed, one failed.
  mocks: {
    app: { ...apps.web, session: { ...apps.web.session, plugins: [...apps.web.session.plugins, 'mock'] } },
    height: 620,
    mocks: [
      { rule: { match: { kind: 'exact', url: '/api/rewards', method: ['GET'] }, action: 'fail', times: 1 }, for: '/api/rewards' },
      { rule: { match: { kind: 'contains', url: '/api/shipping/' }, action: 'modify', body: '[{"service":"express","price":0}]', note: 'Free shipping, for the banner', by: 'mcp' }, for: '/api/shipping/rates' },
      { rule: { match: { kind: 'exact', url: '/api/recommendations', method: ['GET'] }, action: 'respond', status: 500, delayMs: 1_500, body: '{"error":"Model unavailable"}' }, for: '/api/recommendations' },
    ],
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.toolbar .btn', 'Mocks');
      await page.waitFor('.mock-rule');
    },
  },
  // A server action, from the page's request: what the server did meanwhile.
  server: {
    app: shopPage,
    behind: shopServer,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/checkout');
      await page.click('.subtabs [role=tab]', 'Server');
      await page.waitFor('.server-side .around-item');
    },
  },
  // A page without the SDK, read through Capybara's Chrome: every kind of request, and a request's cookies.
  chrome: {
    app: apps.chrome,
    height: 620,
    chrome: true,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/api/account');
      await page.click('.subtabs [role=tab]', 'Cookies');
    },
  },
  logs: {
    app: apps.native,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Logs');
      await page.click('.log-line.clickable', 'TypeError');
    },
  },
  storage: {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Storage');
      await page.click('.adapter', 'products');
      await page.click('.entry-row', 'Yuzu green tea');
      await delay(300);
    },
  },
  state: {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'State');
      await page.click('.entry-row', '09:41:14.280');
      await page.waitFor('.diff-op');
    },
  },
  performance: {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.waitFor('.pf-vitals .pf-card');
    },
  },
  'performance-interaction': {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.click('.pf-subbar [role=tab]', 'Interactions');
      await page.click('.pf-body [role=option]', 'button#save');
      await page.waitFor('.pf-lanes');
    },
  },
  'performance-renders': {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.click('.pf-subbar [role=tab]', 'Renders');
      await page.click('.chip', 'Components');
      await page.click('.pf-body [role=option]', 'ProductRow');
      await page.waitFor('.pf-detail');
    },
  },
  'performance-recording': {
    app: apps.web,
    height: 700,
    recording: demoRecording,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.click('.pf-subbar [role=tab]', 'Recordings');
      await page.click('.pf-rec-open', 'Trace');
      await page.waitFor('.pf-flame canvas');
      await page.click('.pf-rec-task .link-button');
      await delay(400);
    },
  },
  'performance-app': {
    app: nativeShop,
    height: 760,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.waitFor('.pf-fix-row');
      await delay(300);
    },
  },
  'performance-timeline': {
    app: apps.web,
    height: 620,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Performance');
      await page.click('.pf-subbar [role=tab]', 'Timeline');
      await page.waitFor('.pf-tl-box');
    },
  },
  remote: {
    app: apps.web,
    height: 620,
    remoteUi: true,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Network');
      await page.click('.net-row', '/api/products?');
      await page.click('.remote button');
      await page.waitFor('.remote-qr');
    },
  },
  // What the QR code opens: the same UI on a phone, next to the remote scene on the website.
  'remote-phone': {
    app: apps.native,
    width: 390,
    height: 760,
    remoteUi: true,
    async show(page) {
      await page.click('.tabs [role=tab]', 'Logs');
      await page.click('.log-line.clickable', 'TypeError');
    },
  },
};

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !(name in scenes) && name !== 'og');
if (unknown.length) {
  console.error(`Unknown scene: ${unknown.join(', ')}. Scenes: ${Object.keys(scenes).join(', ')}`);
  process.exit(1);
}

/** Connects like an app with the SDK: hello, wait for welcome, send its events, answer commands. */
async function connectApp(port, { session, events, answer }) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/client`);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const welcomed = new Promise((resolve) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.t === 'welcome') resolve();
      if (message.t !== 'command') return;
      try {
        const result = answer ? answer(message.method, message.params, message.plugin) : null;
        socket.send(JSON.stringify({ t: 'result', id: message.id, ok: true, result }));
      } catch (error) {
        socket.send(JSON.stringify({ t: 'result', id: message.id, ok: false, error: error.message }));
      }
    });
  });
  socket.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, session }));
  await welcomed;
  socket.send(JSON.stringify({ t: 'events', events }));
  return socket;
}

/**
 * What the app's call sites map to, added as the server adds it: only the server maps, and the demo's stacks name no
 * dev server it could map them with. Its own (empty) mapping comes first, so these replace it.
 */
async function mapSites(server, { session, sites }) {
  if (!sites?.length) return;
  await delay(300);
  const sink = server.join(session.id);
  for (const payload of sites) sink.emit('code.site.mapped', payload);
  sink.close();
  await delay(100);
}

/** Keeps a made-up recording of the scene's page, as the server keeps one of Chrome's. */
async function record(server, { app: { session }, recording }) {
  const { view, payload } = recording();
  const writer = await server.recordings.store.create(payload.kind);
  await writer.write('{}');
  await writer.finish(session.id, view);
  server.recordings.tell(session.id, { ...payload, id: writer.id, startedAt: session.startedAt + payload.start });
}

/** Sets a scene's mock rules as the UI does, and has the app say which of its requests each was for. */
async function setMocks(port, app, { app: { session, events }, mocks }) {
  const viewer = new WebSocket(`ws://127.0.0.1:${port}/viewer`, { origin: `http://127.0.0.1:${port}` });
  const answers = new Map();
  viewer.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.t === 'result') answers.get(message.id)?.(message.result);
  });
  await new Promise((resolve, reject) => viewer.once('open', resolve).once('error', reject));
  const marks = [];
  for (const [index, mock] of mocks.entries()) {
    const id = `mock-${index}`;
    const kept = new Promise((resolve) => answers.set(id, resolve));
    viewer.send(JSON.stringify({ t: 'mock', id, sessionId: session.id, op: 'set', rule: mock.rule }));
    const rule = await kept;
    const request = events.find((event) => event.kind === 'network.request' && event.payload.url.includes(mock.for));
    marks.push({ ts: request.ts, kind: 'network.mock', payload: { id: request.payload.id, rule: rule.id, action: rule.action, label: mock.for } });
  }
  viewer.close();
  const last = Math.max(...events.map((event) => event.seq));
  app.send(JSON.stringify({ t: 'events', events: marks.map((event, index) => ({ seq: last + 1 + index, ...event })) }));
  await delay(200);
}

function startRewardsApi() {
  const api = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"points":120}');
  });
  return new Promise((resolve, reject) => {
    api.once('error', (error) =>
      reject(error.code === 'EADDRINUSE' ? new Error('Port 4000 is in use; the "why" scene needs it for its demo API.') : error),
    );
    // `::` takes both IPv4 and IPv6, whichever `localhost` resolves to for the server.
    api.listen(4000, '::', () => resolve(api));
  });
}

mkdirSync(outDir, { recursive: true });
const chrome = await launchChrome();
try {
  for (const [name, scene] of Object.entries(scenes)) {
    if (requested.length && !requested.includes(name)) continue;
    const api = scene.needsRewardsApi ? await startRewardsApi() : undefined;
    try {
      for (const dark of [false, true]) {
        // A fresh server per capture gives a new origin, so no tab or pane width is remembered from the last one.
        const server = createServer({ port: 0, host: '127.0.0.1', uiDir, version: '0.1.0' });
        const { port } = await server.start();
        // The top bar shows Open in Chrome… only while Capybara has a Chrome of its own; this one opens nothing.
        if (scene.chrome) server.setChrome({ status: () => ({ state: 'open', browsers: [{ id: 'b1', kind: 'own', name: 'Chrome 158', tabs: 1 }] }), act: async () => null, subscribe: () => () => {} });
        const behind = scene.behind && (await connectApp(port, scene.behind));
        const app = await connectApp(port, scene.app);
        await mapSites(server, scene.app);
        if (scene.mocks) await setMocks(port, app, scene);
        if (scene.recording) await record(server, scene);
        const page = await chrome.newPage();
        const width = scene.width ?? 1280;
        try {
          if (scene.remoteUi) {
            await page.send('Page.enable');
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: REMOTE_UI });
          }
          await page.emulate({ width, height: scene.height, scale: 2, dark });
          await page.goto(`http://127.0.0.1:${port}/`);
          await page.waitFor('.tabs [role=tab]');
          // EXTRA_CSS: a style to try out on the captures, never on the website's own.
          if (process.env.EXTRA_CSS) await page.evaluate(`(document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(process.env.EXTRA_CSS)} })), true)`);
          await scene.show(page);
          await until(() => page.evaluate('!document.querySelector(".empty")'), 'the panel to load');
          const theme = dark ? 'dark' : 'light';
          writeFileSync(`${outDir}${name}-${theme}@2x.webp`, await page.capture({ quality: 88 }));
          await page.emulate({ width, height: scene.height, scale: 1, dark });
          await delay(200);
          writeFileSync(`${outDir}${name}-${theme}.webp`, await page.capture({ quality: 90 }));
          console.log(`${name} ${theme}`);
        } finally {
          page.close();
          app.close();
          behind?.close();
          await server.close();
        }
      }
    } finally {
      api?.close();
    }
  }
  if (!requested.length || requested.includes('og')) {
    const page = await chrome.newPage();
    await page.emulate({ width: 1200, height: 630 });
    await page.goto(`file://${path('og.html')}`);
    await until(() => page.evaluate('[...document.images].every((image) => image.complete)'), 'the preview card images');
    mkdirSync(path('../public/'), { recursive: true });
    writeFileSync(path('../public/og.png'), await page.capture({ format: 'png' }));
    page.close();
    console.log('og');
  }
} finally {
  await chrome.close();
}
