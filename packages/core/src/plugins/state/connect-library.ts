// Which library called the Redux DevTools extension's connect(), from the stack of the call: its options carry no
// mark of the library, and zustand passes on the user's options as they are.

export type ConnectLibrary = 'zustand' | 'valtio' | 'jotai' | 'devtools';

/** node_modules/zustand/…, Vite's .vite/deps/zustand_middleware.js, Turbopack's node_modules_zustand_…. */
const PACKAGES: Array<[RegExp, ConnectLibrary]> = [
  [/(?:node_modules[/_]|\.vite\/deps\/)zustand(?=[/_.@])/, 'zustand'],
  [/(?:node_modules[/_]|\.vite\/deps\/)valtio(?=[/_.@])/, 'valtio'],
  [/(?:node_modules[/_]|\.vite\/deps\/)jotai(?:-devtools)?(?=[/_.@])/, 'jotai'],
];

/**
 * The functions that call connect() in each library's source, for stacks without module paths (Hermes) or with a
 * bundler's shared chunk. Valtio's is named devtools, as functions of other libraries are, so it is not here.
 */
const FUNCTIONS = new Map<string, ConnectLibrary>([
  // zustand 4.3 and later
  ['extractConnectionInformation', 'zustand'],
  // jotai-devtools' useAtomDevtools and useAtomsDevtools
  ['createReduxConnection', 'jotai'],
]);

/** Paths a dev server serves module by module, where a library's frames would show its package. */
const PER_MODULE = /node_modules[/_]|\.vite\/deps\/|\/@fs\/|webpack-internal:|\/src\//;
/** Metro's one bundle, whose address can still hold node_modules, as Expo Router's entry.bundle does. */
const BUNDLE = /\.bundle\b/;

/**
 * The library whose code called connect(). A stack served module by module that names none of them is another
 * library's or the app's own (`devtools`); a stack that cannot tell, as a single bundle's, stays `zustand`, which is
 * what such stores showed as before, so zustand's devtools() stores on React Native keep their group.
 */
export function libraryOfCaller(stack: string | undefined): ConnectLibrary {
  if (!stack) return 'zustand';
  let perModule = false;
  for (const line of stack.split('\n')) {
    for (const [pattern, library] of PACKAGES) if (pattern.test(line)) return library;
    const library = FUNCTIONS.get(functionName(line));
    if (library) return library;
    if (!perModule && PER_MODULE.test(line) && !BUNDLE.test(line)) perModule = true;
  }
  return perModule ? 'devtools' : 'zustand';
}

/** `at Object.createReduxConnection (…)` in V8 and Hermes, `createReduxConnection@…` in JavaScriptCore and Firefox. */
function functionName(line: string): string {
  const v8 = /^\s*at (?:new |async )?([^\s(]+)/.exec(line);
  const name = v8 ? v8[1]! : (/^([^@\s]*)@/.exec(line)?.[1] ?? '');
  // Firefox writes inner functions as outer/<, and V8 methods as Object.name.
  return name.split('/')[0]!.split('.').pop() ?? '';
}
