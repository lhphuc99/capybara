import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { CapybaraEvent } from '@capybara-devtools/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { mapScriptPositions, offsetsOf } from '../src/source-maps.js';
import { localWebOrigin, needsSymbolication, symbolicateEvents } from '../src/symbolicate.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface MetroFrame {
  file: string;
  lineNumber: number;
  column: number;
  methodName?: string;
  collapse?: boolean;
}

/** Answers `/symbolicate` the way Metro does: mapped frames get a source file, the rest come back as sent. */
async function fakeMetro(sources: Record<number, MetroFrame>, options: { delay?: number; status?: number } = {}) {
  const requests: MetroFrame[][] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method !== 'POST' || req.url !== '/symbolicate') return void res.writeHead(404).end();
    const { stack } = JSON.parse(body) as { stack: MetroFrame[] };
    requests.push(stack);
    await new Promise((resolve) => setTimeout(resolve, options.delay ?? 0));
    if (options.status) return void res.writeHead(options.status).end('{"error":"boom"}');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ codeFrame: null, stack: stack.map((frame) => ({ ...frame, ...sources[frame.lineNumber] })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { port: (server.address() as AddressInfo).port, requests };
}

const APP: Record<number, MetroFrame> = {
  86171: { file: '/Users/dev/app/App.tsx', lineNumber: 42, column: 12, methodName: 'onPress' },
  90210: { file: '/Users/dev/app/src/api.ts', lineNumber: 7, column: 0, methodName: 'loadUser' },
};

const bundle = (port: number, host = 'localhost') =>
  `http://${host}:${port}/index.bundle//&platform=ios&dev=true&lazy=true&minify=false&app=dev.capybara.test`;

const error = (stack: string, props?: Record<string, unknown>) => ({ $t: 'error', name: 'Error', message: 'boom', stack, ...(props && { props }) });

const logOf = (seq: number, ...args: unknown[]) =>
  ({ seq, ts: seq, kind: 'log', payload: { level: 'error', source: 'console', args } }) as unknown as CapybaraEvent;

const stackOf = (event: CapybaraEvent, path: (args: any[]) => any = (args) => args[0]) =>
  (path((event.payload as { args: any[] }).args) as { stack: string }).stack;

describe('symbolicateEvents', () => {
  it('maps Hermes frames into a Metro bundle back to source, and leaves the others', async () => {
    const metro = await fakeMetro(APP);
    const url = bundle(metro.port);
    const event = logOf(1, error([
      'Error: boom',
      `    at onPress (${url}:86171:28)`,
      `    at anonymous (${url}:500:3)`,
      '    at apply (native)',
    ].join('\n')));
    expect(needsSymbolication([event])).toBe(true);

    await symbolicateEvents([event]);

    expect(stackOf(event)).toBe([
      'Error: boom',
      '    at onPress (/Users/dev/app/App.tsx:42:13)',
      `    at anonymous (${url}:500:3)`,
      '    at apply (native)',
    ].join('\n'));
    // Metro takes the URL as the app saw it and 0-based columns.
    expect(metro.requests).toEqual([[
      { file: url, lineNumber: 86171, column: 27, methodName: 'onPress' },
      { file: url, lineNumber: 500, column: 2, methodName: 'anonymous' },
    ]]);
  });

  it("drops the console wrappers Metro collapses from the top of console.trace() stacks, as LogBox does", async () => {
    const polyfill = '/Users/dev/app/node_modules/@react-native/js-polyfills/console.js';
    const metro = await fakeMetro({
      ...APP,
      667: { file: polyfill, lineNumber: 667, column: 37, methodName: 'methodName', collapse: true },
      17416: { file: '/Users/dev/app/node_modules/react-devtools-core/dist/backend.js', lineNumber: 17416, column: 30, collapse: true },
    });
    const url = bundle(metro.port);
    const trace = (stack: string[]) => ({ $t: 'error', name: 'Trace', message: '', stack: ['Trace', ...stack].join('\n') });
    const event = logOf(
      1,
      trace([`    at anonymous (${url}:667:38)`, `    at overrideMethod (${url}:17416:31)`, `    at onPress (${url}:86171:28)`]),
      trace([`    at anonymous (${url}:667:38)`]),
      { ...error(`Error: boom\n    at anonymous (${url}:667:38)\n    at onPress (${url}:86171:28)`) },
    );

    await symbolicateEvents([event]);

    expect(stackOf(event)).toBe('Trace\n    at onPress (/Users/dev/app/App.tsx:42:13)');
    // A stack of collapsed frames only, and the stacks of errors, keep every frame.
    expect(stackOf(event, (args) => args[1])).toBe(`Trace\n    at methodName (${polyfill}:667:38)`);
    expect(stackOf(event, (args) => args[2])).toBe(`Error: boom\n    at methodName (${polyfill}:667:38)\n    at onPress (/Users/dev/app/App.tsx:42:13)`);
  });

  it('finds errors anywhere in the arguments and reads V8 and JSC frames, in one request per Metro', async () => {
    const metro = await fakeMetro(APP);
    const url = bundle(metro.port);
    const cause = error(`loadUser@${url}:90210:5`);
    const event = logOf(
      1,
      'Request failed',
      { $t: 'object', name: 'Response', props: { error: error(`Error: boom\n    at ${url}:86171:28`, { cause }) } },
    );

    await symbolicateEvents([event]);

    expect(stackOf(event, (args) => args[1].props.error)).toBe('Error: boom\n    at onPress (/Users/dev/app/App.tsx:42:13)');
    expect(stackOf(event, (args) => args[1].props.error.props.cause)).toBe('loadUser@/Users/dev/app/src/api.ts:7:1');
    expect(metro.requests).toHaveLength(1);
  });

  it('asks Metro on localhost for bundles an Android emulator loaded from 10.0.2.2', async () => {
    const metro = await fakeMetro(APP);
    const event = logOf(1, error(`Error: boom\n    at onPress (${bundle(metro.port, '10.0.2.2')}:86171:28)`));
    await symbolicateEvents([event]);
    expect(stackOf(event)).toBe('Error: boom\n    at onPress (/Users/dev/app/App.tsx:42:13)');
  });

  it('leaves stacks from other machines, and stacks Metro fails or is too slow to map, as they were', async () => {
    const metro = await fakeMetro(APP);
    const elsewhere = `Error: boom\n    at onPress (${bundle(metro.port, '203.0.113.9')}:86171:28)`;
    const remote = logOf(1, error(elsewhere));
    await symbolicateEvents([remote]);
    expect(stackOf(remote)).toBe(elsewhere);
    expect(metro.requests).toHaveLength(0);

    const failing = await fakeMetro(APP, { status: 500 });
    const failed = `Error: boom\n    at onPress (${bundle(failing.port)}:86171:28)`;
    const event = logOf(1, error(failed));
    await symbolicateEvents([event]);
    expect(stackOf(event)).toBe(failed);

    const slow = await fakeMetro(APP, { delay: 1_000 });
    const late = `Error: boom\n    at onPress (${bundle(slow.port)}:86171:28)`;
    const lateEvent = logOf(1, error(late));
    await symbolicateEvents([lateEvent], { timeout: 100 });
    expect(stackOf(lateEvent)).toBe(late);
  });

  it('skips events without bundle frames, and payloads of any shape', async () => {
    const plain = [
      logOf(1, 'hello', error('Error: boom\n    at http://localhost:5173/src/App.tsx:3:7')),
      logOf(2, { $t: 'array', items: null }, { $t: 'map', entries: [null, [1]] }, { $t: 'error', stack: 42 }),
      { seq: 3, ts: 3, kind: 'log', payload: null } as unknown as CapybaraEvent,
    ];
    expect(needsSymbolication(plain)).toBe(false);
    await expect(symbolicateEvents(plain)).resolves.toBeUndefined();
  });
});

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** One source map segment, as base64 VLQ. */
function segment(...fields: number[]): string {
  return fields
    .map((field) => {
      let value = field < 0 ? (-field << 1) | 1 : field << 1;
      let out = '';
      do {
        let digit = value & 31;
        value >>>= 5;
        if (value > 0) digit |= 32;
        out += BASE64[digit];
      } while (value > 0);
      return out;
    })
    .join('');
}

/** Segments of one generated line from absolute fields, `[column, source, line, column, name?]`: a map keeps deltas. */
function mappingLine(segments: number[][]): string {
  const last = [0, 0, 0, 0, 0];
  return segments
    .map((fields) =>
      segment(
        ...fields.map((value, index) => {
          const delta = value - last[index]!;
          last[index] = value;
          return delta;
        }),
      ),
    )
    .join(',');
}

/** The source of a production bundle, which its map carries; the map has no names but a wrong one. */
const SHOP_SOURCE = [
  'function busy(ms) {',
  '  while (ms-- > 0) {}',
  '}',
  'function slowFormat(price) {',
  '  return price.toFixed(2);',
  '}',
  'export function ProductRow({ price }) {',
  '  return <li>{slowFormat(price)}</li>;',
  '}',
  'const onSave = useCallback(() => busy(500), []);',
].join('\n');
const SHOP_BUNDLE = 'function a(n){for(;n-- >0;);}function b(n){return n.toFixed(2)}function c({price:n}){return x("li",{children:(()=>n.toFixed(2))()})}const d=y(()=>a(500),[]);';
/** Where things start in the bundle (0-based), and where in the source they come from (0-based line, column). */
const SHOP = {
  busy: { at: SHOP_BUNDLE.indexOf('a('), line: 0, column: 9 },
  slowFormat: { at: SHOP_BUNDLE.indexOf('b('), line: 3, column: 9 },
  inlined: { at: SHOP_BUNDLE.indexOf('(()=>n'), line: 7, column: '  return <li>{'.length },
  onSave: { at: SHOP_BUNDLE.indexOf('()=>a'), line: 9, column: 'const onSave = useCallback('.length },
};

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/** A dev server with a Vite-style module (inline map) and a Next.js-style chunk (sectioned map in a file). */
async function fakeDevServer(host = '127.0.0.1') {
  const requested: string[] = [];
  const shopMap = {
    version: 3,
    sources: ['../src/Shop.tsx'],
    sourcesContent: [SHOP_SOURCE],
    names: ['useCallback'],
    mappings: mappingLine([
      [SHOP.busy.at, 0, SHOP.busy.line, SHOP.busy.column],
      [SHOP.slowFormat.at, 0, SHOP.slowFormat.line, SHOP.slowFormat.column],
      [SHOP.inlined.at, 0, SHOP.inlined.line, SHOP.inlined.column],
      // A name a map gives the arrow function, though the source has none there.
      [SHOP.onSave.at, 0, SHOP.onSave.line, SHOP.onSave.column, 0],
    ]),
  };
  const appMap = { version: 3, sources: ['App.tsx'], names: [], mappings: `;;${segment(4, 0, 48, 42)}` };
  const pageMap = {
    version: 3,
    sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: ['file:///Users/dev/shop/app/page.tsx'], names: ['onClick'], mappings: `;${segment(10, 0, 30, 70, 0)}` } }],
  };
  const files: Record<string, string> = {
    '/src/App.tsx': `const a = 1;\nconst b = 2;\nexport function run() {}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(appMap)).toString('base64')}`,
    '/_next/static/chunks/page.js': 'var x;\nfunction handle() {}\n//# sourceMappingURL=page.js.map',
    '/_next/static/chunks/page.js.map': JSON.stringify(pageMap),
    '/src/elsewhere.js': 'x();\n//# sourceMappingURL=http://cdn.example.test/elsewhere.js.map',
    '/assets/index-3f9a.js': `${SHOP_BUNDLE}\n//# sourceMappingURL=index-3f9a.js.map`,
    // Capybara's SDK as an example app of the repo gets it: linked in, served by Vite from where it is.
    [`/@fs${REPO}packages/core/dist/renders.js`]: `function walk() {}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify({ version: 3, sources: ['../src/renders.ts'], names: [], mappings: segment(0, 0, 4, 2) })).toString('base64')}`,
    '/assets/index-3f9a.js.map': JSON.stringify(shopMap),
  };
  const server = http.createServer((req, res) => {
    requested.push(req.url ?? '');
    const file = files[req.url ?? ''];
    if (file === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': req.url?.endsWith('.map') ? 'application/json' : 'text/javascript' }).end(file);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://${host.includes(':') ? `[${host}]` : host}:${(server.address() as AddressInfo).port}`, requested };
}

describe('web stacks through the source maps of the dev server', () => {
  it('maps frames of Vite modules and Next.js chunks to their sources, and leaves the rest', async () => {
    const dev = await fakeDevServer();
    const stack = [
      'Error: Card declined',
      `    at run (${dev.origin}/src/App.tsx:3:5)`,
      `    at ${dev.origin}/_next/static/chunks/page.js:2:11`,
      `    at load (${dev.origin}/admin/delete:1:1)`,
      `    at lib (http://cdn.example.test/lib.js:1:1)`,
      `    at other (${dev.origin}/src/elsewhere.js:1:1)`,
    ].join('\n');
    const event = logOf(1, 'Payment failed', error(stack));
    expect(needsSymbolication([event])).toBe(false);
    expect(needsSymbolication([event], dev.origin)).toBe(true);
    await symbolicateEvents([event], { webOrigin: dev.origin });
    expect(((event.payload as { args: Array<{ stack?: string }> }).args[1]!.stack ?? '').split('\n')).toEqual([
      'Error: Card declined',
      '    at run (src/App.tsx:49:43)',
      '    at onClick (/Users/dev/shop/app/page.tsx:31:71)',
      `    at load (${dev.origin}/admin/delete:1:1)`,
      '    at lib (http://cdn.example.test/lib.js:1:1)',
      `    at other (${dev.origin}/src/elsewhere.js:1:1)`,
    ]);
    // Only scripts of the page's own origin, and maps on it.
    expect(dev.requested.sort()).toEqual(['/_next/static/chunks/page.js', '/_next/static/chunks/page.js.map', '/src/App.tsx', '/src/elsewhere.js']);
  });

  it('takes the origin of web apps whose dev server runs on this machine', () => {
    const info = { id: 'w', appName: 'Shop', platform: 'web' as const, sdk: { name: 'test', version: '0' }, startedAt: 0 };
    expect(localWebOrigin({ ...info, url: 'http://localhost:5173/cart?x=1' })).toBe('http://localhost:5173');
    expect(localWebOrigin({ ...info, url: 'https://shop.example.com/' })).toBeUndefined();
    expect(localWebOrigin({ ...info, platform: 'ios', url: 'http://localhost:8081/' })).toBeUndefined();
    expect(localWebOrigin(info)).toBeUndefined();
  });
});

describe('server: stacks of React Native errors', () => {
  async function relay() {
    const server = createServer({ port: 0, host: '127.0.0.1', version: 'test' });
    const { port } = await server.start();
    cleanups.push(() => server.close());
    const open = (path: string, headers: Record<string, string> = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      cleanups.push(() => ws.terminate());
      const messages: any[] = [];
      ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
      return { ws, messages, opened: new Promise((resolve) => ws.once('open', resolve)) };
    };
    const viewer = open('/viewer', { origin: `http://127.0.0.1:${port}` });
    const app = open('/client');
    await Promise.all([viewer.opened, app.opened]);
    app.ws.send(JSON.stringify({ t: 'hello', protocol: 1, session: { id: 'app-1', appName: 'Shop', platform: 'ios', sdk: { name: 'test', version: '0' }, startedAt: 1 } }));
    await vi.waitFor(() => expect(app.messages.some((m) => m.t === 'welcome')).toBe(true));
    const send = (...events: CapybaraEvent[]) => app.ws.send(JSON.stringify({ t: 'events', events }));
    return { viewer, send };
  }

  it('maps them before passing them on, keeping later events behind them', async () => {
    const metro = await fakeMetro(APP, { delay: 150 });
    const { viewer, send } = await relay();
    send(logOf(1, error(`Error: boom\n    at onPress (${bundle(metro.port)}:86171:28)`)));
    send(logOf(2, 'after the error'));

    await vi.waitFor(() => expect(viewer.messages.filter((m) => m.t === 'events')).toHaveLength(2), { timeout: 2_000 });
    const batches = viewer.messages.filter((m) => m.t === 'events');
    expect(batches.map((batch) => batch.events[0].seq)).toEqual([1, 2]);
    expect(stackOf(batches[0].events[0])).toBe('Error: boom\n    at onPress (/Users/dev/app/App.tsx:42:13)');
  });

  it('clears an error that was waiting for Metro when the clear came', async () => {
    const metro = await fakeMetro(APP, { delay: 150 });
    const { viewer, send } = await relay();
    send(logOf(1, error(`Error: boom\n    at onPress (${bundle(metro.port)}:86171:28)`)));
    await vi.waitFor(() => expect(metro.requests).toHaveLength(1));
    viewer.ws.send(JSON.stringify({ t: 'clear', sessionId: 'app-1' }));

    await vi.waitFor(() => expect(viewer.messages.some((m) => m.t === 'cleared')).toBe(true), { timeout: 2_000 });
    expect(viewer.messages.filter((m) => m.t === 'events' || m.t === 'cleared').map((m) => m.t)).toEqual(['events', 'cleared']);
    viewer.ws.send(JSON.stringify({ t: 'history', sessionId: 'app-1' }));
    await vi.waitFor(() => expect(viewer.messages.find((m) => m.t === 'history')?.events).toEqual([]));
  });
});

describe('script positions of long frames', () => {
  // `export function run` starts on the third line of the fake Vite module, which its map points at App.tsx:49:43.
  const RUN = 'const a = 1;\nconst b = 2;\n'.length + 4;

  it('maps UTF-16 offsets and lines of the dev server\'s scripts to their sources, and nothing else', async () => {
    const dev = await fakeDevServer();
    const signal = AbortSignal.timeout(5_000);
    const mapped = await mapScriptPositions(
      [
        { url: `${dev.origin}/src/App.tsx`, offset: RUN },
        { url: `${dev.origin}/_next/static/chunks/page.js`, line: 2, column: 11 },
        { url: 'http://cdn.example.test/lib.js', offset: 10 },
        { url: `${dev.origin}/src/App.tsx`, offset: -1 },
        { url: `${dev.origin}/admin/delete`, offset: 0 },
      ],
      dev.origin,
      signal,
    );
    expect(mapped).toEqual([
      { file: 'src/App.tsx', line: 49, column: 43 },
      { file: '/Users/dev/shop/app/page.tsx', line: 31, column: 71, name: 'onClick' },
      null,
      null,
      null,
    ]);
    // The module and the chunk once each, though App.tsx was asked for twice.
    expect(dev.requested.sort()).toEqual(['/_next/static/chunks/page.js', '/_next/static/chunks/page.js.map', '/src/App.tsx']);
  });

  it('finds a function by the length and hashes of its text, and only when it is in one place', async () => {
    const dev = await fakeDevServer();
    const url = `${dev.origin}/assets/index-3f9a.js`;
    const told = (text: string, scripts = [url]) => {
      let [a, b] = [0, 0];
      for (const unit of text) [a, b] = [(Math.imul(a, 31) + unit.charCodeAt(0)) | 0, (Math.imul(b, 131) + unit.charCodeAt(0)) | 0];
      return { scripts, length: text.length, hash: [a >>> 0, b >>> 0] as [number, number] };
    };
    const arrow = '()=>a(500)';
    expect(offsetsOf(SHOP_BUNDLE, arrow.length, told(arrow).hash)).toEqual([SHOP_BUNDLE.indexOf(arrow)]);
    expect(offsetsOf('abcabcabc', 3, told('abc').hash)).toEqual([0, 3]);
    expect(offsetsOf('ab', 3, told('abc').hash)).toEqual([]);

    const mapped = await mapScriptPositions(
      [told(arrow), told('()=>b(500)'), told('n.toFixed(2)'), told(arrow, ['http://cdn.example.test/lib.js', `${dev.origin}/admin/delete`]), told(arrow, [`${dev.origin}/src/App.tsx`, url]), { ...told(arrow), length: -1 }],
      dev.origin,
      AbortSignal.timeout(5_000),
    );
    expect(mapped.map((one) => one && [one.file, one.line])).toEqual([['src/Shop.tsx', 10], null, null, null, ['src/Shop.tsx', 10], null]);
    expect(dev.requested).not.toContain('/admin/delete');
  });

  it('names the functions of a production bundle from the source its map carries, and tells one put into its caller', async () => {
    const dev = await fakeDevServer();
    // A profile gives where a function starts, 1-based: `busy` is asked for at its parameters, as V8 gives it.
    const at = (index: number) => ({ url: `${dev.origin}/assets/index-3f9a.js`, line: 1, column: index + 1 });
    const mapped = await mapScriptPositions(
      [at(SHOP.busy.at + 1), at(SHOP.slowFormat.at), at(SHOP.inlined.at), at(SHOP.onSave.at)],
      dev.origin,
      AbortSignal.timeout(5_000),
    );
    expect(mapped).toEqual([
      { file: 'src/Shop.tsx', line: 1, column: 10, name: 'busy' },
      { file: 'src/Shop.tsx', line: 4, column: 10, name: 'slowFormat' },
      { file: 'src/Shop.tsx', line: 8, column: SHOP.inlined.column + 1, name: 'slowFormat', inlined: true },
      { file: 'src/Shop.tsx', line: 10, column: SHOP.onSave.column + 1 },
    ]);
  });

  it('gives a file Vite serves from outside the project its own path, and knows Capybara’s own SDK by it', async () => {
    const dev = await fakeDevServer();
    const [mapped] = await mapScriptPositions([{ url: `${dev.origin}/@fs${REPO}packages/core/dist/renders.js`, line: 1, column: 1 }], dev.origin, AbortSignal.timeout(5_000));
    expect(mapped).toEqual({ file: `${REPO}packages/core/src/renders.ts`, line: 5, column: 3, package: '@capybara-devtools/core' });
  });

  it('maps the scripts of a page in an Android emulator, which loads them from 10.0.2.2', async () => {
    const dev = await fakeDevServer();
    // The page's origin as the WebView or Chrome in the emulator has it; this computer reaches the same server on its loopback.
    const origin = `http://10.0.2.2:${new URL(dev.origin).port}`;
    const mapped = await mapScriptPositions(
      [
        { url: `${origin}/src/App.tsx`, offset: RUN },
        { url: `${origin}/_next/static/chunks/page.js`, line: 2, column: 11 },
      ],
      origin,
      AbortSignal.timeout(5_000),
    );
    expect(mapped).toEqual([
      { file: 'src/App.tsx', line: 49, column: 43 },
      { file: '/Users/dev/shop/app/page.tsx', line: 31, column: 71, name: 'onClick' },
    ]);
    expect(dev.requested.sort()).toEqual(['/_next/static/chunks/page.js', '/_next/static/chunks/page.js.map', '/src/App.tsx']);
  });

  it('maps the scripts of a page opened by an IPv6 address', async ({ skip }) => {
    // A computer without IPv6 has no ::1 to listen on.
    const dev = await fakeDevServer('::1').catch(() => undefined);
    if (!dev) return skip();
    expect(dev.origin).toMatch(/^http:\/\/\[::1\]:\d+$/);
    const mapped = await mapScriptPositions([{ url: `${dev.origin}/src/App.tsx`, offset: RUN }], dev.origin, AbortSignal.timeout(5_000));
    // The resolver of source maps does not read such a host: the file came out as `http://[/App.tsx`.
    expect(mapped).toEqual([{ file: 'src/App.tsx', line: 49, column: 43 }]);
    const event = logOf(1, 'Payment failed', error(`Error: Card declined\n    at run (${dev.origin}/src/App.tsx:3:5)`));
    await symbolicateEvents([event], { webOrigin: dev.origin });
    expect((event.payload as { args: Array<{ stack?: string }> }).args[1]!.stack).toBe('Error: Card declined\n    at run (src/App.tsx:49:43)');
  });

  it('answers a viewer\'s locate for a page on this computer, and refuses other sessions', async () => {
    const dev = await fakeDevServer();
    const server = createServer({ port: 0, host: '127.0.0.1', version: 'test' });
    const { port } = await server.start();
    cleanups.push(() => server.close());
    const open = (path: string, headers: Record<string, string> = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      cleanups.push(() => ws.terminate());
      const messages: any[] = [];
      ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
      return { ws, messages, opened: new Promise((resolve) => ws.once('open', resolve)) };
    };
    const hello = (id: string, url?: string) => ({
      t: 'hello',
      protocol: 1,
      session: { id, appName: 'Shop', platform: url ? 'web' : 'ios', sdk: { name: 'test', version: '0' }, startedAt: 1, ...(url && { url }) },
    });
    const page = open('/client');
    const phone = open('/client');
    const viewer = open('/viewer', { origin: `http://127.0.0.1:${port}` });
    await Promise.all([page.opened, phone.opened, viewer.opened]);
    page.ws.send(JSON.stringify(hello('web-1', `${dev.origin}/`)));
    phone.ws.send(JSON.stringify(hello('app-1')));
    await vi.waitFor(() => expect(page.messages.some((m) => m.t === 'welcome') && phone.messages.some((m) => m.t === 'welcome')).toBe(true));

    viewer.ws.send(JSON.stringify({ t: 'locate', id: 'l1', sessionId: 'web-1', positions: [{ url: `${dev.origin}/src/App.tsx`, offset: RUN }] }));
    viewer.ws.send(JSON.stringify({ t: 'locate', id: 'l2', sessionId: 'app-1', positions: [{ url: `${dev.origin}/src/App.tsx`, offset: RUN }] }));
    await vi.waitFor(() => expect(viewer.messages.filter((m) => m.t === 'result')).toHaveLength(2), { timeout: 3_000 });
    const result = (id: string) => viewer.messages.find((m) => m.t === 'result' && m.id === id);
    expect(result('l1')).toEqual({ t: 'result', id: 'l1', ok: true, result: [{ file: 'src/App.tsx', line: 49, column: 43 }] });
    expect(result('l2')).toMatchObject({ ok: false, error: expect.stringContaining('served from this computer') });
  });
});
