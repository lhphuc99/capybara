import { describe, expect, it } from 'vitest';
import { baseName, foldStack, frameText, packageOf, parseJsStack, siteLabel, siteLines, type JsStackLine, type SiteFrame } from '../src/index.js';

const frames = (lines: JsStackLine[] | undefined) => (lines ?? []).filter((line) => line.kind === 'frame').map((line) => line.frame);

describe('parseJsStack', () => {
  it('reads V8 and Hermes frames, named or not, resumed after an await or not', () => {
    const lines = parseJsStack(
      [
        'TypeError: Cannot read properties of undefined',
        '    at addToCart (http://localhost:5173/src/cart.ts?t=17:12:7)',
        '    at http://localhost:5173/src/main.ts:3:1',
        '    at async Object.ky (http://localhost:5173/src/api.ts:29:5)',
        '    at async http://localhost:5173/node_modules/.vite/deps/ky.js?v=d7:1349:16',
        '    at new Promise (<anonymous>)',
        '    at next (native)',
        '    at anonymous (address at InternalBytecode.js:1:6832)',
      ].join('\n'),
    )!;
    expect(lines.map((line) => line.kind)).toEqual(['other', 'frame', 'frame', 'frame', 'frame', 'native', 'native', 'native']);
    expect(frames(lines)).toEqual([
      { name: 'addToCart', file: 'http://localhost:5173/src/cart.ts?t=17', line: 12, column: 7, app: true, raw: true },
      { file: 'http://localhost:5173/src/main.ts', line: 3, column: 1, app: true, raw: true },
      { name: 'Object.ky', file: 'http://localhost:5173/src/api.ts', line: 29, column: 5, app: true, async: true, raw: true },
      { file: 'http://localhost:5173/node_modules/.vite/deps/ky.js?v=d7', line: 1349, column: 16, app: false, async: true, package: 'ky', raw: true },
    ]);
  });

  it('reads JavaScriptCore and Firefox frames, and frames the server mapped to source files', () => {
    const jsc = parseJsStack('save@http://localhost:5173/src/cart.ts:12:7\n@http://localhost:5173/src/main.ts:3:1\nforEach@[native code]')!;
    expect(jsc.map((line) => line.kind)).toEqual(['frame', 'frame', 'native']);
    expect(frames(jsc)[1]).toEqual({ file: 'http://localhost:5173/src/main.ts', line: 3, column: 1, app: true, raw: true });
    const mapped = parseJsStack(
      [
        '    at save (src/cart.ts:12:7)',
        '    at commitRoot (node_modules/react-dom/cjs/react-dom-client.development.js:15041:13)',
        '    at render (/Users/dev/shop/src/App.tsx:40:9)',
        '    at C:\\shop\\node_modules\\@scope\\pkg\\index.js:1:2',
        '    at onSave (webpack-internal:///(app-pages-browser)/./app/page.tsx:20:17)',
      ].join('\n'),
    )!;
    expect(frames(mapped).map((frame) => [frame.file, frame.app, frame.package, frame.raw])).toEqual([
      ['src/cart.ts', true, undefined, undefined],
      ['node_modules/react-dom/cjs/react-dom-client.development.js', false, 'react-dom', undefined],
      ['/Users/dev/shop/src/App.tsx', true, undefined, undefined],
      ['C:\\shop\\node_modules\\@scope\\pkg\\index.js', false, '@scope/pkg', undefined],
      ['webpack-internal:///(app-pages-browser)/./app/page.tsx', true, undefined, true],
    ]);
  });

  it('gives up on text that has no frame, so it is shown as it is', () => {
    expect(parseJsStack('Error: boom\nsomething else entirely')).toBeUndefined();
    expect(parseJsStack('')).toBeUndefined();
  });
});

describe('packageOf', () => {
  it('reads the package of a path, scoped or not, from its last node_modules, and of a script Vite bundled', () => {
    expect(packageOf('node_modules/axios/lib/core/Axios.js')).toBe('axios');
    expect(packageOf('/app/node_modules/@apollo/client/link/http/BaseHttpLink.js')).toBe('@apollo/client');
    expect(packageOf('node_modules/a/node_modules/b/index.js')).toBe('b');
    expect(packageOf('C:\\app\\node_modules\\@scope\\pkg\\index.js')).toBe('@scope/pkg');
    expect(packageOf('http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1')).toBe('react-dom');
    expect(packageOf('http://localhost:5173/node_modules/.vite/deps/@capybara-devtools_web.js?v=1')).toBe('@capybara-devtools/web');
    expect(packageOf('src/App.tsx')).toBeUndefined();
  });
});

describe('foldStack', () => {
  it("keeps the app's frames and folds each run of the rest, named after its packages", () => {
    const lines = parseJsStack(
      [
        'Error: x',
        '    at save (src/cart.ts:12:7)',
        '    at a (node_modules/react-dom/x.js:1:1)',
        '    at b (node_modules/react-dom/x.js:2:1)',
        '    at c (node_modules/scheduler/x.js:3:1)',
        '    at next (native)',
        '    at main (src/main.ts:3:1)',
        '    at d (node_modules/react-dom/x.js:4:1)',
      ].join('\n'),
    )!;
    expect(foldStack(lines).map((item) => (item.kind === 'fold' ? `fold ${item.lines.length} from ${item.from}` : item.line.text))).toEqual([
      'Error: x',
      'at save (src/cart.ts:12:7)',
      'fold 4 from 3 packages',
      'at main (src/main.ts:3:1)',
      'fold 1 from react-dom',
    ]);
  });
});

describe('siteLabel', () => {
  const at: SiteFrame = { name: 'addToCart', file: 'src/cart/CartPage.tsx', line: 48, column: 7, app: true };
  it('names the file and line of the frame picked, with the whole of it in the title', () => {
    expect(siteLabel({ id: 1, stack: '', mapped: { id: 1, at, frames: [at] } })).toEqual({
      text: 'CartPage.tsx:48',
      title: 'addToCart · src/cart/CartPage.tsx:48:7',
      where: 'src/cart/CartPage.tsx:48',
      open: at,
    });
  });

  it('says the package a call came through, the raw top frame, or that it is still being mapped', () => {
    expect(siteLabel({ id: 1, stack: '', mapped: { id: 1, via: 'axios', frames: [] } })).toMatchObject({ text: 'via axios', faint: true });
    const raw: SiteFrame = { file: 'https://shop.test/assets/index-3f9a.js?v=2', line: 1, column: 4, app: false, raw: true };
    expect(siteLabel({ id: 1, stack: '', mapped: { id: 1, frames: [raw] } })).toMatchObject({
      text: 'index-3f9a.js:1',
      where: '/assets/index-3f9a.js:1',
      faint: true,
    });
    expect(siteLabel({ id: 1, stack: '    at x (http://a.test/x.js:1:1)' })).toMatchObject({ text: '…', pending: true });
    expect(siteLabel(undefined)).toBeUndefined();
    expect(siteLabel(undefined, true)).toMatchObject({ text: 'location skipped', faint: true });
  });

  it('makes a mapping’s label once, for every row that shows it, and a new one for a new mapping', () => {
    const mapped = { id: 1, at, frames: [at] };
    const label = siteLabel({ id: 1, stack: '', mapped });
    expect(siteLabel({ id: 1, stack: 'again', mapped })).toBe(label);
    const other = { ...at, line: 50 };
    expect(siteLabel({ id: 1, stack: '', mapped: { id: 1, at: other, frames: [other] } })).toMatchObject({ text: 'CartPage.tsx:50' });
    expect(siteLabel({ id: 2, stack: '', mapped: { id: 2, frames: [] } })).toBeUndefined();
  });

  it('gives the lines of a site, mapped or as the SDK sent them, and writes frames back as engines do', () => {
    expect(siteLines({ id: 1, stack: '    at x (http://a.test/x.js:1:1)' }).map((line) => line.kind)).toEqual(['frame']);
    expect(siteLines({ id: 1, stack: '', mapped: { id: 1, at, frames: [at, { ...at, name: undefined, async: true }] } }).map((line) => line.text)).toEqual([
      'addToCart (src/cart/CartPage.tsx:48:7)',
      'async (src/cart/CartPage.tsx:48:7)',
    ]);
    expect(frameText({ file: 'a.js', line: 1, column: 0, app: true })).toBe('a.js:1');
    expect(baseName('https://shop.test/a/b/c.js?x=1')).toBe('c.js');
  });
});
