import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSiteMapper, mappedSite, pickFrame, siteIgnorePatterns, type SiteContext } from '../src/sites.js';
import { parseFrame, type Frame } from '../src/stack-frames.js';

/**
 * Stacks taken by the SDK in Chrome (Vite, Next.js with Turbopack and with webpack), Safari and Hermes, with where
 * each frame mapped to, for the cases of phase 09 of the web-debugging plan: plans/…/09-scripts/make-site-fixtures.mjs.
 */
interface Fixture {
  run: string;
  from: string;
  cases: Array<{
    id: string;
    expect: string;
    wrapper?: string;
    caller?: string;
    /** What the spike's rule made of it: right, wrapper (the app's own log wrapper), caller (a tail call), missing. */
    spike: 'right' | 'wrapper' | 'caller' | 'missing';
    frames: Array<{ text: string; file?: string; line?: number; column?: number; ignored?: true; collapse?: true }>;
  }>;
}

const FIXTURES = new URL('./fixtures/call-sites/', import.meta.url);
const fixtures = readdirSync(FIXTURES).map((name) => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8')) as Fixture);

/** A case's frames as the server parses them, with the places the fixture says they map to. */
function framesOf(item: Fixture['cases'][number]) {
  const frames: Frame[] = [];
  const places: Array<{ file: string; line: number; column: number; ignored: boolean; collapse: boolean } | null> = [];
  for (const frame of item.frames) {
    const parsed = parseFrame(frame.text, [frame.text], 0);
    if (!parsed) continue;
    frames.push(parsed);
    places.push(frame.file === undefined ? null : { file: frame.file, line: frame.line!, column: frame.column!, ignored: frame.ignored === true, collapse: frame.collapse === true });
  }
  return { frames, places };
}

const where = (mapped: { at?: { file: string; line: number } }) => (mapped.at ? `${mapped.at.file}:${mapped.at.line}` : undefined);

describe('call sites of stacks real engines took', () => {
  it('has the fixtures of every engine the spike ran', () => {
    expect(fixtures.map((fixture) => fixture.run).sort()).toEqual([
      'chrome-next',
      'chrome-next-webpack',
      'chrome-vite',
      'hermes-emulator',
      'hermes-emulator-prepare10',
      'safari-vite',
    ]);
  });

  for (const fixture of fixtures) {
    it(`names the line of each case, and never a wrong one: ${fixture.run} (${fixture.from})`, () => {
      for (const item of fixture.cases) {
        const { frames, places } = framesOf(item);
        const found = where(mappedSite(1, frames, places, { ignore: [] }));
        const wanted = { right: item.expect, wrapper: item.wrapper, caller: item.caller, missing: undefined }[item.spike];
        expect(found, `${item.id}`).toBe(wanted);
      }
    });
  }

  it("names the caller of an app's log wrapper when the app skips the wrapper's file", () => {
    for (const fixture of fixtures) {
      const item = fixture.cases.find((one) => one.id === 'app-wrapper')!;
      const { frames, places } = framesOf(item);
      const mapped = mappedSite(1, frames, places, { ignore: siteIgnorePatterns(['cases/logger.js']) });
      expect(where(mapped), fixture.run).toBe(item.expect);
      // And it still lists the wrapper's frame, first, as not the app's.
      expect(mapped.frames.find((frame) => frame.file === 'cases/logger.js')?.app).toBe(false);
    }
  });

  it('names the package a request went through when no frame is the app\'s', () => {
    const vite = fixtures.find((fixture) => fixture.run === 'chrome-vite')!;
    const via = Object.fromEntries(
      vite.cases
        .filter((item) => item.spike === 'missing')
        .map((item) => {
          const { frames, places } = framesOf(item);
          return [item.id, mappedSite(1, frames, places, { ignore: [] }).via];
        }),
    );
    expect(via).toEqual({ apollo: '@apollo/client', 'react-key': 'react-dom', 'axios-interceptor': 'axios' });
  });

  it('keeps the frames past the first few of the app, and marks frames resumed after an await', () => {
    const vite = fixtures.find((fixture) => fixture.run === 'chrome-vite')!;
    const item = vite.cases.find((one) => one.id === 'ky')!;
    const { frames, places } = framesOf(item);
    const mapped = mappedSite(1, frames, places, { ignore: [] });
    expect(mapped.at).toMatchObject({ file: 'cases/requests.js', line: 29, name: 'Object.ky', async: true, app: true });
    expect(mapped.frames.filter((frame) => frame.async).length).toBeGreaterThan(1);
  });
});

describe("the SDK's own frames", () => {
  const frame = (line: number) => ({ url: `http://localhost:5173/w.js`, line, column: 1, raw: '', name: 'f' }) as never;
  const wrapper = { file: '/app/node_modules/@capybara-devtools/core/dist/tasks.js', line: 22, column: 19 } as never;

  it('are left out of the calls that led to a log of a worker, whose handlers the SDK wraps', () => {
    const mapped = mappedSite(1, [frame(1), frame(2)], [{ file: '/app/src/search.worker.ts', line: 27, column: 5 } as never, wrapper], { ignore: [], root: '/app/' } as never);
    expect(mapped.at?.file).toBe('src/search.worker.ts');
    expect(mapped.frames).toHaveLength(1);
  });

  it('stay when there is nothing else', () => {
    expect(mappedSite(1, [frame(1)], [wrapper], { ignore: [], root: '/app/' } as never).frames).toHaveLength(1);
  });
});

describe('pickFrame', () => {
  const frame = (file: string, app: boolean, extra = {}) => ({ file, line: 1, column: 1, app, ...extra });
  it('takes the first frame of the app; without one, the package of the top frame that is not the SDK', () => {
    expect(pickFrame([frame('node_modules/axios/a.js', false, { package: 'axios' }), frame('src/a.ts', true)])).toEqual({ at: frame('src/a.ts', true) });
    expect(pickFrame([frame('x', false, { package: '@capybara-devtools/core' }), frame('y', false, { package: 'swr' })])).toEqual({ via: 'swr' });
    expect(pickFrame([frame('http://cdn.test/a.js', false, { raw: true })])).toEqual({});
  });
});

describe('siteIgnorePatterns', () => {
  it('reads text and regular expressions, and leaves out what it cannot', () => {
    const patterns = siteIgnorePatterns(['src/logger.ts', '/log(ger)?\\.ts$/i', '/(/', '', 3, 'x'.repeat(201)]);
    expect(patterns).toEqual(['src/logger.ts', /log(ger)?\.ts$/i]);
    expect(siteIgnorePatterns(undefined)).toEqual([]);
  });
});

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function serve(handle: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => handle(req, body, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const vlq = (value: number) => {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest > 0) digit |= 32;
    out += VLQ[digit];
  } while (rest > 0);
  return out;
};

describe('createSiteMapper', () => {
  it("maps a web site through the dev server's maps, skipping what they ignore-list", async () => {
    // Line 1 of the module is a library's (ignore-listed) line 5, line 2 the app's line 12; deltas, 0-based. Sources
    // are relative to the module, as Vite writes them.
    const map = {
      version: 3,
      sources: ['../node_modules/lib/index.js', 'App.tsx'],
      ignoreList: [0],
      names: [],
      mappings: `${vlq(0)}${vlq(0)}${vlq(4)}${vlq(2)};${vlq(0)}${vlq(1)}${vlq(7)}${vlq(2)}`,
    };
    const origin = await serve((req, _body, res) => {
      if (req.url !== '/src/App.tsx') return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(`a();\nb();\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`);
    });
    const mapper = createSiteMapper({ signal: new AbortController().signal });
    const stack = [`    at lib (${origin}/src/App.tsx:1:1)`, `    at save (${origin}/src/App.tsx:2:1)`, '    at http://cdn.example.test/x.js:1:1'].join('\n');
    const mapped = await mapper.map({ id: 7, stack }, { webOrigin: origin, ignore: [] });
    expect(mapped.id).toBe(7);
    expect(mapped.at).toMatchObject({ file: 'src/App.tsx', line: 12, column: 5, name: 'save', app: true });
    expect(mapped.frames.map((frame) => [frame.file, frame.app, frame.raw ?? false])).toEqual([
      ['node_modules/lib/index.js', false, false],
      ['src/App.tsx', true, false],
      ['http://cdn.example.test/x.js', false, true],
    ]);
  });

  it("asks Next.js's dev server for webpack's frames, with the 1-based places Next 16 reads", async () => {
    const asked: any[] = [];
    const origin = await serve((req, body, res) => {
      if (req.url !== '/__nextjs_original-stack-frames') return void res.writeHead(404).end();
      const { frames } = JSON.parse(body);
      asked.push(...frames);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify([
          { status: 'fulfilled', value: { originalStackFrame: { file: 'node_modules/next/dist/client.js', line1: 63, column1: 1, ignored: true } } },
          { status: 'fulfilled', value: { originalStackFrame: { file: 'app/page.tsx', line1: 13, column1: 9, methodName: 'onSave', ignored: false } } },
          { status: 'rejected', reason: 'no map' },
        ]),
      );
    });
    const mapper = createSiteMapper({ signal: new AbortController().signal });
    const stack = [
      '    at console.error (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/client.js:58:32)',
      '    at onSave (webpack-internal:///(app-pages-browser)/./app/page.tsx:20:17)',
      '    at gone (webpack-internal:///(app-pages-browser)/./app/gone.tsx:1:1)',
    ].join('\n');
    const mapped = await mapper.map({ id: 1, stack }, { webOrigin: origin, ignore: [] });
    expect(asked[1]).toMatchObject({ file: 'webpack-internal:///(app-pages-browser)/./app/page.tsx', line1: 20, column1: 17, lineNumber: 20, column: 17 });
    expect(mapped.at).toMatchObject({ file: 'app/page.tsx', line: 13, column: 9, name: 'onSave' });
    expect(mapped.frames[2]).toMatchObject({ raw: true, app: false });
  });

  it('asks Metro for the frames of sites that come together in one request, and shows paths from the app', async () => {
    const asked: any[][] = [];
    const metro = await serve((req, body, res) => {
      if (req.url !== '/symbolicate') return void res.writeHead(404).end();
      const { stack } = JSON.parse(body);
      asked.push(stack);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          stack: stack.map((frame: { lineNumber: number }) =>
            frame.lineNumber === 1
              ? { file: '/Users/dev/shop/node_modules/react-native/Libraries/Core/a.js', lineNumber: 4, column: 0, collapse: true }
              : { file: '/Users/dev/shop/src/Cart.tsx', lineNumber: frame.lineNumber * 10, column: 2, methodName: 'add' },
          ),
        }),
      );
    });
    const mapper = createSiteMapper({ signal: new AbortController().signal, metroInterval: 50 });
    const bundle = `${metro}/index.bundle?platform=ios&dev=true`;
    const context: SiteContext = { ignore: [] };
    const [first, second] = await Promise.all([
      mapper.map({ id: 1, stack: `    at a (${bundle}:1:5)\n    at add (${bundle}:2:7)` }, context),
      mapper.map({ id: 2, stack: `    at a (${bundle}:1:5)\n    at add (${bundle}:3:7)` }, context),
    ]);
    // The frame the two share is asked for once.
    expect(asked).toHaveLength(1);
    expect(asked[0]!.map((frame) => frame.lineNumber).sort()).toEqual([1, 2, 3]);
    expect(first!.at).toMatchObject({ file: 'src/Cart.tsx', line: 20, column: 3, name: 'add' });
    expect(second!.at).toMatchObject({ file: 'src/Cart.tsx', line: 30 });
    expect(first!.frames[0]).toMatchObject({ app: false, package: 'react-native' });
    expect(context.root).toBe('/Users/dev/shop/');
  });

  it('gives up on a dev server that does not answer, and leaves the frames raw', async () => {
    const origin = await serve(() => {});
    const mapper = createSiteMapper({ signal: new AbortController().signal, timeout: 100 });
    const started = Date.now();
    const mapped = await mapper.map({ id: 3, stack: `    at save (${origin}/src/App.tsx:2:1)` }, { webOrigin: origin, ignore: [] });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(mapped).toEqual({ id: 3, frames: [{ name: 'save', file: `${origin}/src/App.tsx`, line: 2, column: 1, app: false, raw: true }] });
  });

  it('maps nothing for a page served from elsewhere', async () => {
    const mapper = createSiteMapper({ signal: new AbortController().signal });
    const mapped = await mapper.map({ id: 4, stack: '    at async https://shop.example.test/app.js:1:2' }, { ignore: [] });
    expect(mapped.frames).toEqual([{ file: 'https://shop.example.test/app.js', line: 1, column: 2, app: false, raw: true, async: true }]);
    expect(mapped.at).toBeUndefined();
  });
});
