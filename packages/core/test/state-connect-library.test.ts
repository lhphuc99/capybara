import { describe, expect, it } from 'vitest';
import { libraryOfCaller } from '../src/plugins/state/connect-library.js';

// Stacks of connect() calls in Chrome on a Vite dev server, recorded in the page by a wrapper of connect() (its frame
// stands where Capybara's own is): zustand 5.0.15 devtools(), Valtio 2.3.2 devtools(), jotai-devtools 0.15.1
// useAtomsDevtools(), and the app calling connect() itself.
const CHROME_VITE = {
  "zustand": "Error\n    at Object.assign.connect.recordConnect [as connect] (http://127.0.0.1:5281/src/main.jsx:20:11)\n    at extractConnectionInformation (http://127.0.0.1:5281/node_modules/.vite/deps/zustand_middleware.js?v=0e4f6fc8:24:34)\n    at http://127.0.0.1:5281/node_modules/.vite/deps/zustand_middleware.js?v=0e4f6fc8:68:51\n    at createStoreImpl (http://127.0.0.1:5281/node_modules/.vite/deps/zustand.js?v=cc866af0:26:31)",
  "valtio": "Error\n    at Object.assign.connect.recordConnect [as connect] (http://127.0.0.1:5281/src/main.jsx:20:11)\n    at devtools (http://127.0.0.1:5281/node_modules/.vite/deps/valtio_utils.js?v=d678b1f0:78:30)\n    at http://127.0.0.1:5281/src/main.jsx:30:1",
  "jotai": "Error\n    at Object.assign.connect.recordConnect [as connect] (http://127.0.0.1:5281/src/main.jsx:20:11)\n    at createReduxConnection (http://127.0.0.1:5281/node_modules/.vite/deps/jotai-devtools_utils.js?v=490fca1b:232:31)\n    at http://127.0.0.1:5281/node_modules/.vite/deps/jotai-devtools_utils.js?v=490fca1b:334:22\n    at Object.react_stack_bottom_frame (http://127.0.0.1:5281/node_modules/.vite/deps/react-dom_client.js?v=606fb85f:12899:13)",
  "app": "Error\n    at Object.assign.connect.recordConnect [as connect] (http://127.0.0.1:5281/src/main.jsx:20:11)\n    at http://127.0.0.1:5281/src/main.jsx:33:38"
};

describe('libraryOfCaller', () => {
  it('names the library from the package in its frames, as served by Vite', () => {
    expect(libraryOfCaller(CHROME_VITE.zustand)).toBe('zustand');
    expect(libraryOfCaller(CHROME_VITE.valtio)).toBe('valtio');
    expect(libraryOfCaller(CHROME_VITE.jotai)).toBe('jotai');
    expect(libraryOfCaller(CHROME_VITE.app)).toBe('devtools');
  });

  it('reads the paths of webpack, Turbopack and pnpm, and the frames of Safari and Firefox', () => {
    const next = `Error
    at connect (webpack-internal:///(app-pages-browser)/./node_modules/@capybara-devtools/core/dist/plugins/state/redux.js:216:44)
    at devtools (webpack-internal:///(app-pages-browser)/./node_modules/valtio/esm/vanilla/utils.mjs:97:30)
    at eval (webpack-internal:///(app-pages-browser)/./app/store.ts:12:1)`;
    expect(libraryOfCaller(next)).toBe('valtio');
    const turbopack = `Error
    at connect (http://localhost:3000/_next/static/chunks/node_modules_@capybara-devtools_core_dist_abc123._.js:216:44)
    at createReduxConnection (http://localhost:3000/_next/static/chunks/node_modules_jotai-devtools_dist_def456._.js:330:32)`;
    expect(libraryOfCaller(turbopack)).toBe('jotai');
    const pnpm = '    at x (/app/node_modules/.pnpm/zustand@5.0.15_react@19.2.3/node_modules/zustand/esm/middleware.mjs:24:34)';
    expect(libraryOfCaller(pnpm)).toBe('zustand');
    const safari = `connect@http://localhost:5173/node_modules/.vite/deps/@capybara-devtools_web.js?v=1:216:44
devtools@http://localhost:5173/node_modules/.vite/deps/valtio_utils.js?v=2:78:30
module code@http://localhost:5173/src/store.ts:12:1`;
    expect(libraryOfCaller(safari)).toBe('valtio');
    // A shared chunk of Vite's pre-bundling has no package in its name; zustand's function still tells.
    expect(libraryOfCaller('connect@http://localhost:5173/node_modules/.vite/deps/chunk-AB12CD34.js:5:1\nextractConnectionInformation@http://localhost:5173/node_modules/.vite/deps/chunk-AB12CD34.js:24:34')).toBe('zustand');
    // Not a package of theirs.
    expect(libraryOfCaller('    at f (http://localhost:5173/node_modules/valtio-yjs/dist/index.js:1:1)')).toBe('devtools');
  });

  it('tells zustand and jotai-devtools by their functions in one bundle, and keeps the rest under zustand', () => {
    const hermes = (caller: string, bundle = 'http://localhost:8081/index.bundle?platform=ios&dev=true&minify=false') => `Error
    at connect (${bundle}:123456:23)
    at ${caller} (${bundle}:98765:43)
    at anonymous (${bundle}:98800:51)`;
    expect(libraryOfCaller(hermes('extractConnectionInformation'))).toBe('zustand');
    expect(libraryOfCaller(hermes('createReduxConnection'))).toBe('jotai');
    // Valtio's devtools is a name other libraries use too.
    expect(libraryOfCaller(hermes('devtools'))).toBe('zustand');
    // Expo Router's entry bundle lives in node_modules, yet it is one bundle.
    expect(libraryOfCaller(hermes('devtools', 'http://localhost:8081/node_modules/expo-router/entry.bundle?platform=android&dev=true'))).toBe('zustand');
    const production = `Error
    at e.connect (https://shop.example.com/assets/index-4f2a9c.js:1:20345)
    at Ue (https://shop.example.com/assets/index-4f2a9c.js:1:9876)`;
    expect(libraryOfCaller(production)).toBe('zustand');
    expect(libraryOfCaller(undefined)).toBe('zustand');
    expect(libraryOfCaller('    at toString (http://localhost:8081/index.bundle:1:1)')).toBe('zustand');
  });
});
