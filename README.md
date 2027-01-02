<img src="assets/icon.svg" width="96" alt="">

# Capybara

Debug React Native, Flutter and web apps from one place: logs, network (including WebSockets), storage and state (Redux, Zustand, XState, MobX, TanStack Query, SWR, React Context), and what makes a web page slow and what to fix, streamed live to a local UI.

**[Website](https://capybara.lhphuc.com)** · [Download](https://capybara.lhphuc.com/#download)

> Status: MVP. Formerly called Devsight.

## Quick start

```bash
npx capybara-devtools                # UI at http://localhost:7357; Ctrl+C stops it, b moves it to the background
npx capybara-devtools --background   # the same, but gives the terminal back
npx capybara-devtools stop           # stops it from any terminal
```

With `--background`, the command returns once Capybara runs, and Capybara keeps running after the terminal closes. What it prints from then on goes to the log file it names. Forgot it? Press **b** in the terminal Capybara runs in: a Capybara in the background takes over what it has recorded, on the same port and with the same options, and apps and the UI reconnect on their own. An app with the SDK carries on in its session; one read through Metro or the Dart VM service shows up as a new session, as after a reload, with the old one kept. Run `npx capybara-devtools` again while one runs, in the background or not, and it opens that one's UI and says which it is: its version, and its log when it runs in the background.

Or use the [desktop app](#desktop-app). From this repo:

```bash
npm install
npm run build
npm start          # UI at http://localhost:7357
npm run desktop    # or the same in a desktop app, see below
```

The UI opens only on the computer Capybara runs on, while apps connect from any device on your network. So any device on the network can also send made-up logs and requests: the app menu shows the address of each app that connects from another device, and the UI and `capybara mcp` show an app on this computer unless you pick another. To open it from another device, start Capybara with `--remote-ui` (or set `CAPYBARA_REMOTE_UI=1`), or in the desktop app turn on **Settings › Let Other Devices Open the UI**; that device then sees everything apps send, tokens included. A device that is turned away gets a page saying so, and the CLI prints its address, which the UI also shows in a banner. The device button at the top right of the UI shows the address to copy and a QR code to scan with a phone or tablet, or the flag to restart with.

An AI assistant can add the SDK to your app for you: see [Set up Capybara with an AI assistant](#set-up-capybara-with-an-ai-assistant).

When a newer version is on npm, `npx capybara-devtools` says so when it starts, and the UI shows a notice when a connected app uses an older SDK, with the command that updates it. The server asks the npm registry (the one npm is set up with) when it starts and twice a day; `--no-update-check` or `CAPYBARA_NO_UPDATE_CHECK=1` turns that off.

### React Native / Expo — no SDK needed

Start Metro on the same computer, open your development app on a simulator or phone, then run `npm run desktop` or `npm start` here. Capybara discovers apps on Metro ports **8081 and 8082** and streams console logs, exceptions, network requests and [what makes the app slow](#why-an-app-is-slow-react-native-flutter) into the UI. The Storage tab also reads AsyncStorage and discoverable MMKV instances. No Capybara package installation or code changes in your app are needed. The State tab still needs the [SDK](#state-redux-zustand-tanstack-query-swr-react-context).

- Requires Hermes and **React Native 0.85 or later**, whose Metro inspector targets advertise `supportsMultipleDebuggers`. On older versions a new debugger disconnects the existing one, so Capybara skips those targets; use the SDK there. Release builds do not expose Metro's inspector.
- **Expo Go on Android cannot be read through Metro**: its JavaScript engine does not support debugging, so Capybara opens no session for it and the CLI prints a hint once. Use the SDK or a development build there. Expo Go on iOS works.
- Network headers, status and bodies depend on the events your React Native / Expo runtime exposes. React Native's built-in Network support starts at [0.83](https://reactnative.dev/docs/react-native-devtools#network); Expo also provides its own network interceptor. Some Expo versions do not report failed native requests, so those can remain pending. Expo's native `fetch` (`expo/fetch`) is reported only when `expo-dev-client` or Expo Go sets up Expo's network inspector; in other debug builds (seen on Android) those requests do not appear without the SDK, while XHR and axios requests still do. Expo's inspector does not say whether `fetch` or XHR made a request, so in Expo Go requests show as `other`, under the Fetch/XHR filter. Missing or evicted response bodies cannot be recovered.
- **Images** that `<Image>` loads are not recorded without the SDK: React Native loads them in native code, which reports them to no inspector (seen in React Native 0.86's sources for iOS and Android). With the [SDK](#optional-react-native-sdk-storage-editing), those that fail are. Either way, an AI assistant can ask for an image's URL with `diagnose_request` and a `url`: Capybara requests it from your computer, without the app's headers or cookies, and tells what the server answers, its status and headers and how a text body starts, which is often where a CDN says why it refused.
- **Stack traces** point into your source files (`App.tsx:48:52`), with or without the SDK: Capybara asks Metro to map them, as LogBox does. This needs Metro on the same computer as Capybara.
- **Where each log was made**: a log line ends with the file and line that called `console` (`App.tsx:41`), read from the stack Metro's debugger sends with it. A request says where it was made when the runtime sends its stack too, which Expo Go does not; with the [SDK](#optional-react-native-sdk-storage-editing) every request does.
- **WebSockets:** while connected, Capybara hooks the app's `WebSocket` (reporting through `Runtime.addBinding`) and records connections and messages: text up to 16 KiB per message, binary as its size. React Native dispatches socket events from JS, so sockets opened before Capybara attached, and sockets made through a constructor a library saved earlier (socket.io's engine.io does), are recorded from their next event on. Sockets of dev tools (Metro, React DevTools on 8097, Reactotron on 9090) are skipped. The hook is removed on disconnect or after an unrenewed 15-second lease.
- Reloading creates a new session; Metro disconnects are rediscovered automatically. Requests made before the bridge connects are not replayed (console logs are): when Capybara starts after the app, the Network tab and `get_network` say so, and reloading the app records them from the start.
- If an app does not show up, or shows without its requests, start the CLI with `CAPYBARA_DEBUG=1`: it prints when it attaches to an app, when it leaves one to its SDK, and what failed on the way, such as a CDP domain the runtime does not support.
- Apps already using the Capybara SDK are skipped to avoid duplicate sessions.
- **Storage:** Capybara runs a reader through CDP against storage already in your app. It finds AsyncStorage and MMKV instances exposed by initialized Metro module exports (including ESM bindings and exports nested up to two levels). The known AsyncStorage implementation can be loaded from the existing bundle if Metro has deferred it. No new MMKV instances are created, and keys change only when you set, remove or clear them in the Storage tab, or an assistant does through `capybara mcp`.
- **Private MMKV instances:** while connected, Capybara temporarily hooks known `react-native-mmkv` APIs in the running JS runtime. 3.x instances are captured when the app next uses their shared method cache, including instances created before connection. 4.x instances are captured when the app calls the native factory after the hook is installed. This changes runtime methods, not app source files. The 4.x factory accessor may initialize the library's shared factory, but does not open a store. Hooks are restored on disconnect or after an unrenewed 15-second lease (when the app's JS timers can run). At most 100 instances are tracked, using weak references when available.
- In Storage, use **Find stores** after using the relevant app screen, and **Refresh** to read new values. `react-native-mmkv` 4.x freezes its native prototypes: an existing private instance cannot be captured merely by reading it again; it must be exported or created after attachment. Modules loaded and used between discovery polls, immutable APIs, custom wrappers and runtimes without Metro module discovery may still be missed. Reloading alone does not guarantee capture because the app may create stores before the bridge attaches. The existing instance retains its encryption configuration; Capybara does not request or guess encryption keys.
- MMKV stores no value types, so Capybara infers them from what each getter can decode. Numbers and booleans display correctly, but `false` and an empty string are stored as the same byte and both show as `false`; binary values may not display. Trying the getters makes MMKV print harmless `[E]` decode messages (such as `getDouble reach end`) to the native log while Capybara reads a store.
- Storage lists are capped at 1,000 keys with 2,000-character previews; selecting a value reads up to 1,000,000 characters. Edits go to the instance Capybara found: AsyncStorage through `setItem`, `removeItem` and `clear`, MMKV through `set`, `remove` (`delete` before 4.x) and `clearAll`. MMKV keeps no types, so a value set here is saved as text. **Automatic storage change notifications still use the SDK**; use **Refresh** to read new values.

For a custom Metro port, or to turn discovery off:

```bash
npm start -- --metro-port 8090                    # repeat for multiple Metro servers
npm start -- --no-metro                          # SDK connections only
```

The desktop app reuses a running CLI server, including its Metro configuration. When that CLI exits, the desktop starts its own server and scans the default ports.

MMKV versions here are those of the [`react-native-mmkv`](https://github.com/mrousavy/react-native-mmkv) package, not of the Tencent MMKV core it bundles (the core is at 2.x). Targets are **3.x and 4.x**; 2.x needs React Native's legacy architecture and is out of scope. Automated checks run against the published JS sources of **3.3.3 and 4.3.2** (and 2.12.2, which shares the 3.x hook), with a simulated native boundary (including Nitro's frozen prototypes). After building, run `npm run test:mmkv-compat -w capybara-devtools` to repeat this matrix. It downloads integrity-pinned source archives to a temporary directory, without installing dependencies into your app. Pass a cache directory after `--` to use pre-downloaded archives.

Native **react-native-mmkv 4.3.2** and **3.3.3** have been verified end to end on an iOS simulator, and 4.3.2 also on an Android emulator (Expo SDK 57, React Native 0.86, Hermes), each with a separate test app holding synthetic data: [`packages/cli/test/native-fixture`](packages/cli/test/native-fixture/README.md) and [`packages/cli/test/native-fixture-mmkv3`](packages/cli/test/native-fixture-mmkv3/README.md). The same apps run on the web through react-native-web, where `packages/cli/scripts/check-mmkv-web.mjs` checks MMKV's web storage through the web SDK. Metro discovery has not been run on a physical device yet.

### Flutter — no package needed

Run the app in debug mode with `flutter run`, or from VS Code or Android Studio, then start Capybara on the same computer (`npx capybara-devtools`, `npm start` here, or the desktop app). Capybara finds the app within a few seconds and reads it through the Dart VM service, as Flutter DevTools does: no package, no code changes. It shows:

- `print`, `debugPrint` and `developer.log` output, including what was logged before Capybara attached;
- Flutter errors (build, layout, assertions) with their stack: the app's own frames show, Flutter's and the Dart SDK's are folded into a line per package you can open;
- HTTP requests with their headers and bodies: everything that goes through dart:io's `HttpClient` (`package:http`, dio, `Image.network`, chopper), and cupertino_http and cronet_http, which report to the same profile.

How it works and what to know:

- `flutter run` and IDEs start a Dart Development Service (DDS) beside each app. Capybara looks for those processes, asks the app's VM service where its DDS is, and connects to DDS as one more client, beside the IDE and DevTools. It never connects to the VM service directly, which could keep DDS from starting.
- It only reads, apart from switching on dart:io's HTTP profiling for the app (what DevTools' Network tab does), which it switches off again when it stops, if it was the one that switched it on. The app keeps request and response bodies in memory while profiling is on.
- Requests made before Capybara attached are missing, and the Network tab says so; a hot restart (R in `flutter run`) records them from the start. Each hot restart is a new session, as a reload is for a web page.
- Not through the VM service: WebSocket messages (the handshake shows as a request with status 101), storage and state. These need the Capybara package for Flutter (below). Errors in async code nobody awaited appear only in the device log.
- How the app draws, its memory and CPU recordings: [Why an app is slow](#why-an-app-is-slow-react-native-flutter).
- Release builds have no VM service, so Capybara reads nothing from them; profile builds show logs, requests and performance.
- An app started some other way, or with `--no-dds`, does not show up on its own. Give Capybara the address `flutter run` prints ("A Dart VM Service on … is available at: http://127.0.0.1:…/…=/"):

  ```bash
  npm start -- --flutter-vm-service http://127.0.0.1:50300/abc=/   # repeatable
  npm start -- --no-flutter                                        # don't read Flutter apps
  ```

  Or paste it in the UI: **Connect a Flutter app…** in the top bar, the last item of the app menu, or the Flutter tab of the start page. The address lets whoever has it run code in the app, so Capybara takes only addresses on this computer, only from the UI on this computer, and never stores or shows it. In the desktop app, **Settings › Read Flutter Apps Through the Dart VM Service** turns it on and off.
- Checked with Flutter 3.47.8 (Dart 3.13.7) on an iOS simulator, an Android emulator, a Pixel 7 and macOS, against [`dart/example`](dart/README.md), whose buttons make each kind of log, error and request. `CAPYBARA_DEBUG=1` prints why an app is not read.

### Flutter — the Capybara package

[`capybara_devtools`](dart/packages/capybara_devtools/README.md) adds what the VM service cannot show, and works in debug builds only:

```bash
flutter pub add capybara_devtools
```

```dart
void main() => Capybara.run(() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const MyApp());
});
```

- Logs and errors from inside the app, uncaught errors of futures included; `Capybara.log('Saved', data: cart)` for values shown as trees. `developer.log` no longer shows: Capybara reads the app through the package instead of the VM service.
- Requests through dart:io (`package:http`, dio, `Image.network`) from the app's first moment, `CapybaraHttpClient` for cupertino_http and cronet_http, and WebSocket messages with `Capybara.webSocket(channel, url: url)`.
- Storage the app adds, editable: `Capybara.addStorage(CapybaraSharedPreferences.legacy(prefs))`, `CapybaraSecureStorage(storage)` (read-only, values hidden from MCP), `CapybaraHiveBox(box)`.
- State: [`capybara_devtools_riverpod`](dart/packages/capybara_devtools_riverpod/README.md) (`ProviderScope(observers: [CapybaraRiverpodObserver()])`), [`capybara_devtools_bloc`](dart/packages/capybara_devtools_bloc/README.md) (`Bloc.observer = CapybaraBlocObserver(parent: Bloc.observer)`), and `Capybara.watch('settings', settings)` for a ValueNotifier or ChangeNotifier.
- Phones: Android phones on USB need nothing. A phone on Wi‑Fi, and any iPhone, needs `--dart-define=CAPYBARA_HOST=<this computer's address>`; when `flutter run` started it, Capybara tells the package the address itself. macOS apps need `com.apple.security.network.client` in `DebugProfile.entitlements`.

`capybara setup-guide` (or `get_setup_guide` in MCP) lists these steps for a given app, from the packages it depends on.

### Web (React, Vite, Next.js client)

To read a page without adding anything to it, open it [through Chrome](#read-a-page-through-chrome). With the SDK, a page is read in any browser, on a phone and in a WebView, with its state and React render times too. With Vite, add the plugin:

```ts
// vite.config.ts
import capybara from '@capybara-devtools/web/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [react(), capybara({ appName: 'My web app' })] });
```

While the dev server runs, the plugin puts `init()` in the page before your own scripts, so logs, requests and stores made while the app loads are all recorded, with no file to import first. It sends `Document-Policy: js-profiling`, so Chrome samples which functions ran in a slow interaction (`profile: false` leaves the header out), and `vite build` leaves the SDK out unless you pass `build: true`, to measure a production build with `vite preview`. Plain options of `init()` go in `init: { … }`; for options that are functions, such as `sanitizeState`, name a file of yours that calls `init()` itself with `setup: '/src/capybara.ts'`. A framework that renders pages on a server and serves no `index.html` takes `entry`, its client entry file. `capybara setup-guide` (and `get_setup_guide` for an AI assistant) adds the plugin to a Vite app.

Without Vite, call `init()` in a file of its own, and import that file on the first line of your entry file so early logs and requests are captured:

```ts
// capybara.ts
import { init } from '@capybara-devtools/web';

if (import.meta.env.DEV) init({ appName: 'My web app' });
```

```ts
// main.tsx
import './capybara';
import { createRoot } from 'react-dom/client';
import App from './App';
```

Called in `main.tsx` itself, `init()` would run too late: a file's imports all run before its own code, so your other modules, and the stores they create, would load first.

If Capybara runs on another port (`--port`, or `CAPYBARA_PORT`), pass the same `port` to `init()`. `enabled: false` makes `init()` do nothing, to turn it off at run time; unlike the `if`, it leaves the SDK in production builds. In a production build (`NODE_ENV=production`) `init()` does nothing, even without the `if`, unless you pass `allowProduction: true`, for example in a staging build for testers. Keep the `if` anyway: it also keeps the SDK out of the bundle.

In Next.js 15.3 or later, put it in `instrumentation-client.ts` at the project root. Next.js runs that file in the browser before your app's code, and production builds drop the call:

```ts
// instrumentation-client.ts
import { init } from '@capybara-devtools/web';

if (process.env.NODE_ENV === 'development') init({ appName: 'My Next.js app' });
```

On older versions, call it at the top of a client component rendered from the root layout; on the server `init()` does nothing. Requests the Next.js dev overlay makes for itself (`/__nextjs_*`) are not recorded, and the server's own logs and requests take [a package of its own](#nextjs-and-node-servers). See [`examples/nextjs`](examples/nextjs).

- Stack traces of logged errors, uncaught errors and `console.trace()` point into your source files (`src/App.tsx:49:43`): Capybara reads the source maps your dev server serves with each script, Vite's and Next.js's alike. It fetches only scripts from the page's own dev server, and only when that server runs on the same computer. Your own frames open in the editor; a package's are folded under its name.
- **Where each log and request was made**: a log line ends with the file and line that called `console` (`CartPage.tsx:48`), as Chrome's console shows it, and a request, WebSocket or EventSource has an **Initiator** tab with the line that called `fetch` (or opened the XHR, created the socket) and the calls that led there. Click one to open it in the editor. The SDK takes the stack at each call and Capybara maps it like the stacks above, in Vite, in Next.js with Turbopack or webpack, and in a Vite production build served with its source maps (`build.sourcemap`); without them a production build can only name its script (`index-3f9a.js:1`). The Logs filter finds a line by the file or function it came from.
  - A call a library makes from its own code, after a `.then` or a timer, has no frame of yours left on its stack: it says which package sent it (`via axios`). So do axios requests sent through an interceptor, Apollo's queries and React's warning about a missing `key`.
  - Safari leaves out the frame of a function that ends by returning a call, as `() => fetch(url)` does: the line can be that function's caller.
  - At most 1,000 logs a second are looked up; the others say `location skipped`.
  - `init({ callSites: { ignore: ['src/logger.ts'] } })` skips the frames of your own log wrapper, so the line that called it is shown. `callSites: false` turns call sites off, and `logs: { callSites: false }` or `network: { callSites: false }` for one side. In Chrome they add under 0.2 µs to a `console.log` and under 5 µs to a `fetch` call.
- WebSockets the page creates after `init()` are recorded, which is another reason to import the SDK first. Dev server sockets (Vite, Next.js and Metro HMR) are skipped.
- **Streams**: a server-sent event stream or NDJSON, as AI APIs answer, is read as the app reads it, through a Response of the SDK's over the real body, so the server sees backpressure, a cancel and an abort as it would without Capybara. Its **Events** tab lists each event with the time since the request started; for an answer from the Anthropic Messages API, the AI SDK or OpenAI, the Response tab puts the text together. A stream stopped early keeps what came and says why. `EventSource` connections are recorded with the events the page listens to and how often they connect again, and `navigator.sendBeacon` with what it sent and whether the browser queued it. `network: { streams: false }`, `eventSource: false` and `beacon: false` turn each off.
- **GraphQL and JSON-RPC**: a request to one such URL says which operation or method it runs, and an answer that holds errors under status 200 shows amber, with the errors above the body.
- React's "Download the React DevTools" notice, which its development build prints on every page load, is not recorded. It still prints in the browser console.
- Cookie writes refresh the Storage tab automatically where the Cookie Store API exists (such as Chrome); elsewhere use Refresh. A page read [through Chrome](#read-a-page-through-chrome) lists its HttpOnly cookies too.
- **IndexedDB, Cache Storage and service workers** are in the Storage tab too, in any browser, on a phone or in a WebView.
  - IndexedDB: each object store is listed under its database, 100 records at a time with the store's total. Keys keep their type (a number, a date, a key of two fields). A value JSON keeps unchanged is edited as JSON; one holding a Date, a Map or a Blob is shown as such and not edited.
  - Each read or write opens the database and closes it at once, so the app's own upgrades are never held back, and Capybara never creates a database. A database the app is upgrading is given up on after 2 s.
  - A cache lists its responses by method and URL, with their status, type, headers and body. A response can be removed, a cache or a whole database deleted, and a service worker unregistered, each after asking.
  - These stores tell nothing of their changes: use **Refresh**. Cache Storage and service workers exist only in a secure context (`https`, `localhost`), so a page opened over `http` from `10.0.2.2` or a LAN address has neither, and the tab says so.
  - A browser that cannot list its databases (`indexedDB.databases()`) needs their names: `init({ storage: { indexedDB: { names: ['my-db'] } } })`. `storage: { indexedDB: false, cacheStorage: false, serviceWorkers: false }` leaves them out.
  - The SDK loads its readers the first time the Storage tab lists the stores, so a page loads about 0.6 KB more (brotli) for them.
- `react-native-mmkv` on the web keeps values as text in localStorage under `<id>\<key>`, so they appear in **Local Storage** with their exact values. Edits made there are read by MMKV, but listeners from `addOnValueChangedListener` (and hooks built on them) are not notified. Instances that fall back to memory because localStorage is blocked are not visible.

#### Web workers

A web worker runs apart from its page, and so needs a line of its own: call `initWorker()` at the top of the worker's file.

```ts
// search.worker.ts
import { initWorker } from '@capybara-devtools/web/worker';

initWorker();
```

What the worker does then shows in the session of the page that made it, tagged with the worker's name: its logs, uncaught errors and rejections with their stacks, its `fetch`, XHR and WebSocket traffic, and each message handler or timer that ran for 50 ms or more. Logs and Network can show a worker alone. In the Performance tab the overview lists the workers, an interaction's details show what they did meanwhile, and the Timeline has a lane for them, all on the page's clock.

- Name it with `new Worker(url, { name: 'search' })` or `initWorker({ name: 'search' })`; otherwise it goes by its file's name.
- Modules the worker imports run before its own code. If one logs or asks for something as it loads, put `initWorker()` in a file of its own and import that first.
- The page has to run `init()` before it makes the worker, which the setup above sees to. A worker whose page does not is listed as an app of its own.
- The worker connects to Capybara itself: what it records does not pass through the page. It learns which page made it from one message each way, which neither side's own listeners see.
- Like `init()`, it does nothing in a production build unless you pass `allowProduction: true`. `logs`, `network`, `callSites` and `tasks` turn parts off.
- Browsers time no long tasks in a worker: the SDK times them, by handler, and does not say which functions ran. A mock rule answers the page's requests, not a worker's.
- A worker that is terminated takes what it recorded in its last 50 ms with it. Shared workers and service workers are not recorded; the **Timing** of a request says when the page's service worker answered it, and how long it took to start.
- Tried with Vite (dev server and production build) and Next.js (Turbopack and webpack) in Chrome, and with Vite in Safari.

#### A page on a phone, or inside an app's WebView

A page in a phone's browser, or in the WebView of a mobile app, is a web page like any other: with `init()` in it, Capybara records its logs, requests, state and [performance](#why-a-page-is-slow-web), measured on the phone itself, which is slower than your computer. The SDK looks for Capybara at the host the page was loaded from, so open the page from this computer's dev server and there is nothing to configure:

| Where the page runs | Open it at |
|---|---|
| Android emulator | `http://10.0.2.2:5173` |
| iOS simulator | `http://localhost:5173` |
| Android phone on USB | `http://localhost:5173`, after `adb reverse tcp:5173 tcp:5173` for the dev server (Capybara forwards its own port itself) |
| Any phone on the same Wi-Fi | `http://<this computer's address>:5173` |

- The dev server has to listen where the device looks for it. Vite listens on `localhost` alone, which on some computers is IPv6 only, while an emulator's `10.0.2.2` is this computer's `127.0.0.1`: start it with `vite --host 127.0.0.1` for emulators, and with `vite --host` (`next dev -H 0.0.0.0`) for phones on Wi-Fi.
- A page that is not served from this computer (bundled into the app, or on a staging server) needs `init({ host: "<this computer's address>" })`, and `allowProduction: true` when it is a production build. A page served over `https` is held to the browser's mixed-content rule, which blocks a plain connection to another computer: serve it over `http` while you measure, or reach Capybara at `localhost`.
- The app has to let its WebView use plain `http` to that address: `android:usesCleartextTraffic="true"` or a network security config on Android, an App Transport Security exception such as `NSAllowsLocalNetworking` on iOS. Development builds usually have it.
- Android's WebView and Chrome report everything, long frames from version 123. On iOS every browser and every WebView runs Safari's engine: no layout shifts and no long frames.
- Source files and **Open in editor** work as they do for a page on this computer, also when an emulator loaded the page from `10.0.2.2`.
- The app menu says where such a page runs: *Android WebView 155*, *Chrome 113 on Android*, *Safari 27 on iPhone*.
- A page without the SDK, such as someone else's site shown in a WebView, is recorded only [through Chrome](#read-a-page-through-chrome): Chrome on an Android device, or a WebView its app lets be debugged.

### Next.js and Node servers

`@capybara-devtools/node` records a development server: the requests it is asked, those it makes, its logs and its errors, each with the request it was for. In Next.js 15 or later, install it and add `instrumentation.ts` next to `next.config.ts` (in `src/` if you have one):

```bash
npm install @capybara-devtools/node
```

```ts
export async function register() {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.register({ appName: 'My Next.js app' });
  }
}

export async function onRequestError(...args: [error: unknown, request: unknown, context: object]) {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.onRequestError(...args);
  }
}
```

Keep both conditions: Next.js replaces them as it builds, which leaves the SDK out of a production build and of the edge runtime, where it cannot run. Any other server on Node's `http`, as Express and Hono are, needs no change to its code, and Node 22 or later:

```bash
node --import @capybara-devtools/node/register server.js
```

- **A request of the page has a Server tab**: what answered it (a page, its RSC payload, a route handler, or which server action, with its file), how much of the wait was the server's, and each log and request the server made meanwhile. What Next.js's data cache answered is listed too, marked `cache hit`. **Around** has the server's lines in their place, and the Performance tab's TTFB says what the server waited for.
- **Each line leads to the server's own session**, which sits under its page in the app menu: its Logs, and its Network with what it asked others under what it was asked. **Back** returns to the page.
- **Errors and logs point at your source**, through the files your server runs from and their source maps: only for a server on this computer, and only inside the folder it runs in.
- Logs of server components, which React repeats in the browser, are marked **Server** there and lead to the original. **From the server** leaves them out.
- The page and its server are paired by an id the SDK adds to each answer's `Server-Timing` header, next to your own metrics. A page on another origin cannot read that header unless the server exposes it: the pair is then told by address and time, and the tab says so. `link: false` leaves the header alone.
- It connects with the first request the server is asked, prints nothing when Capybara is not running, and does nothing with `NODE_ENV=production`. On the Next.js example it added 0.06 ms to a route handler's 1.52 ms.
- **Not recorded**: the edge runtime (`middleware.ts`, and routes with `runtime = 'edge'`), and the bodies of a server's requests, which Node does not tell of. What answered a request comes from Next.js's own internals, checked with Next.js 16.4 on Turbopack and webpack; where a version has them otherwise, that detail is left out.

[The package's README](packages/node/README.md) has its options.

### Read a page through Chrome

A page needs no SDK to be read: Capybara can open it in a Chrome of its own and read it through the browser.

```bash
npx capybara-devtools --chrome http://localhost:5173
```

Or press **Open in Chrome…** in the top bar. The page opens in a Chrome window with a profile of Capybara's, which leaves your own Chrome, its tabs and its logins alone. Each page load in a tab of that Chrome becomes a session, named like `Chrome 158 · no SDK` in the app menu, with:

- its logs and uncaught errors, each with the file and line it came from, as with the SDK;
- everything the browser loads: the document, scripts, style sheets, images and fonts as well as fetch, XHR, WebSockets, EventSources and beacons, with chips by kind. The dev server's own modules are left out until you ask for them. Each request shows the headers that went over the wire, the cookies the browser sent or held back and why, the `Set-Cookie` it stored or refused and why, every hop of a redirect, the CORS preflight before it, its priority and its timing;
- what the browser itself reports and the page never sees, as logs of source `browser` linked to the request they are about: a request CORS blocked, a failed load, mixed content, a Content-Security-Policy block, a deprecated API;
- the whole Storage tab: Local and Session Storage, every cookie of the page, HttpOnly ones too, with domain, expiry and flags, IndexedDB, Cache Storage and service workers, shown again as the page writes them. A cookie's value and attributes can be changed from the computer Capybara runs on, and **Clear all** removes the page's own cookies, never the rest of the profile's;
- the Performance tab, measured as the SDK measures it: Web Vitals, interactions with the handler behind them, long frames, layout shifts, resources and marks. React render times and which functions ran need the SDK.

A page that runs the SDK and is opened in Capybara's Chrome stays one session, the SDK's. Its fetch and XHR requests then come from Chrome, with all the detail above: the SDK leaves them to Chrome while Capybara reads the page, applies its `ignoreUrls`, `redactHeaders` and `maxBodySize` there, and records them itself again within 15 s of Capybara no longer reading it. An SDK older than 0.11 keeps recording them itself, and the session says what a newer one adds.

- **Which pages:** tabs on this computer's dev servers are read as they load: `localhost`, `127.0.0.1`, this computer's network addresses and an Android emulator's `10.0.2.2`. A page of another site is read when you open it through Capybara, or pick its tab with **Read another of its tabs…** in the app menu, where **Close Chrome** also is.
- **The browser:** Chrome, or Edge, Brave or Chromium when Chrome is not installed; `CAPYBARA_CHROME=/path/to/browser` picks one. Its profile is kept in `~/Library/Application Support/Capybara/Chrome` on macOS, `%LOCALAPPDATA%\Capybara\Chrome` on Windows and `~/.config/Capybara/Chrome` on Linux (`CAPYBARA_DATA_DIR` moves it); delete the folder, with that Chrome closed, to forget what was signed in and stored there.
- **Security:** Capybara drives this Chrome through its DevTools port, which listens on `127.0.0.1` only, and any program on this computer could do the same while it runs. Don't sign in to accounts you care about in it. Only the computer Capybara runs on sees and uses its Chrome, also with `--remote-ui`, and only it can change cookies or slow a page down.
- Pages can tell the browser is driven (`navigator.webdriver` is `true`), so some sign-in pages and bot checks refuse it.
- **When Capybara stops:** Ctrl+C, `capybara stop` and quitting the desktop app close its Chrome. Pressing **b** leaves it open, and the Capybara in the background reads its tabs again. `capybara --chrome <url>` while a Capybara runs asks that one to open the page. In the desktop app, **Settings › Read Pages in Chrome** turns it all off and on; `--no-chrome` does in the CLI.
- **Another browser:** `--chrome-endpoint http://127.0.0.1:9222` also reads a Chromium browser you started yourself with `--remote-debugging-port=9222`, on this computer. It stays open when Capybara quits.
- **Android:** `--chrome-android [serial]`, or **Read Chrome or a WebView on an Android device…** under **Open in Chrome…**, reads Chrome on a device or emulator that adb sees, and the WebViews of apps that call `WebView.setWebContentsDebuggingEnabled(true)`. Capybara forwards the port it needs through adb and removes its own forwards when it stops, leaving any others. The desktop app finds adb in the Android SDK; the CLI looks in `PATH`.

#### Slow a page down

A page read through Chrome can run as a slower phone or connection would run it: **Slow down** in its Performance tab, from the computer Capybara runs on, slows its CPU 2× to 20×, its network to Fast 4G, Slow 4G or 3G (the presets of Chrome's own tools) or offline, and disables its cache. It applies to the page and to every frame and worker of it, service workers included, leaves the page's connection to Capybara at full speed, and stays through reloads until **Reset**, or until Capybara lets go of the tab: when it moves to the background, or the tab goes to a page it does not read. A chip in the top bar and a line in the terminal say when it is on. On a test page, Slow 4G took a request from 1 to 574 ms, and 4× CPU a script from 31 to 124 ms. Chrome can also flash what it paints, outline layout shifts and show a frame rate meter over the page.

What was measured under a slowdown says so, and compares with a [baseline](#why-a-page-is-slow-web) only when it was measured the same way; requests the slowdown held back say so too. The Performance monitor of such a page also reads Chrome's own CPU use, JS heap, DOM nodes and layouts per second. An AI assistant does the same with `set_performance_conditions`. **Slow down** in the Performance tab's toolbar shows the controls, and their ✕ hides them again.

#### What reading a page costs

Measured on Chrome 158 on an M3 Pro Mac, a page read through Chrome against the same page in a Chrome that nothing reads ([20-run.md](plans/261209-web-debugging/reports/20-run.md)):

- A page is a session about 0.1 s after its tab opens; 0.5 to 0.8 s when Capybara has to start Chrome first.
- Its Web Vitals are those it measures itself: the example's LCP was 2,684 ms with the SDK and without it, and Capybara reported each of ten loads exactly as the page measured it.
- A request takes 0.1 ms longer (300 fetches: median 0.2 against 0.3 ms).
- A click in a production build takes at most 8 ms longer, the step the browser rounds an interaction's time to (a 300 ms click that renders 3,000 rows: 592 against 592 to 600 ms). In React's development build it is about 6% slower (872 against 920 to 928 ms): React's development build reports every component it renders to the browser's performance tools, which costs more while the browser is read.
- The Performance monitor costs nothing measurable (a 13 ms task: 13.2 against 13.3 ms).

Tried on macOS with Chrome 158, and on an Android 14 emulator with Chrome 157 and WebView 158; not yet on Windows and Linux, or with Edge and Brave.

### State (Redux, Zustand, TanStack Query, SWR, React Context)

With the web or React Native SDK, the **State** tab shows the app's stores, grouped by library. Redux, Zustand, XState, MobX and React Context have a timeline of changes with their diffs, and the current state as a tree; Redux stores, zustand's `devtools()` stores and MobX stores also name the action behind each change, and XState actors the event behind each transition. Stores of other libraries that report to the Redux DevTools extension, such as Valtio's `devtools()` and jotai-devtools', show under their own library, with the names they give each change. TanStack Query and SWR list their entries by status with each one's data, and buttons to refetch, invalidate, reset, cancel or remove a query, or to revalidate, clear or reset an SWR key. Apart from those buttons the tab only reads: no dispatching, editing or time travel yet. Update the CLI or the desktop app together with the SDK; an older one keeps state events in the same history as logs, which can push logs out.

`init()` turns it on, and has to run before your store modules load: Redux Toolkit looks for the Redux DevTools extension once, when it is imported, and zustand's `devtools()` when it creates the store. Calling `init()` in a file of its own, imported on the first line of the entry file as shown for [the web](#web-react-vite-nextjs-client) and [React Native](#optional-react-native-sdk-storage-editing), does that. In Next.js, `instrumentation-client.ts` runs early enough (checked with the App Router of Next.js 16.4, on Turbopack and webpack). With Expo Router, give the app an entry file that imports it first:

```ts
// index.ts, with "main": "index.ts" in package.json
import './capybara'; // the file that calls init()
import 'expo-router/entry';
```

These show up on their own: Redux Toolkit's `configureStore()`, plain Redux stores created with `window.__REDUX_DEVTOOLS_EXTENSION__?.()`, zustand stores made with `devtools()`, and React Context providers. `init()` stands in for the Redux DevTools extension, or wraps it when it is installed, so the Redux and zustand stores report with action names; their `name` option (`devTools: { name }` in Redux Toolkit) labels them. Context is read through React DevTools' hook, from development builds of React. Contexts of libraries (react-redux, TanStack Query, React Navigation…) are hidden behind **Show library contexts**. A context is listed under its `displayName`; without one it takes the name of the component that renders its provider, and a second unnamed context there shows as `#2` (`AuthProvider #2`), so set `displayName` on your contexts (`AuthContext.displayName = 'Auth'`).

The rest take one line each. These can run before or after `init()`, do nothing on the server, return a function that stops watching, and also come from `@capybara-devtools/react-native`:

```ts
import { watchMobX, watchQueryClient, watchSWR, watchXState, watchZustand } from '@capybara-devtools/web';
import * as mobx from 'mobx';
import { SWRConfig } from 'swr';

if (import.meta.env.DEV) {
  watchZustand(useCounterStore, { name: 'counter' }); // without devtools(): diffs, no action names
  watchXState(checkoutActor); // from createActor(machine); named after the machine's id
  watchMobX(cartStore, mobx, { name: 'cart' }); // the mobx module is passed in, so the SDK does not depend on it
  watchQueryClient(queryClient); // give each client a name when there are several
  watchSWR(SWRConfig); // SWR's default cache
}
```

An XState actor shows its state value, context and status; without XState's inspection API (before 5.x), transitions come without their events. A MobX store shows what `toJS()` makes of it, and the actions behind its changes come from MobX's `spy`, which works in development builds.

Watch a `QueryClient` made in a component, as in Next.js, from an effect: StrictMode runs `useState` initializers twice, and the client it throws away would show up too.

```tsx
const [queryClient] = useState(() => new QueryClient());
useEffect(() => {
  if (process.env.NODE_ENV === 'development') return watchQueryClient(queryClient);
}, [queryClient]);
```

An `SWRConfig` with a `provider` of its own, as React Native apps have, needs `swrMiddleware`. It also hands the State tab the `mutate` its buttons use, which `provider: swrProvider(...)` alone cannot. In Next.js, such an `SWRConfig` goes in a `'use client'` file.

```tsx
import { swrMiddleware } from '@capybara-devtools/react-native';

<SWRConfig value={{ provider: () => new Map(), use: __DEV__ ? [swrMiddleware] : [] }}>
  <App />
</SWRConfig>
```

That cache shows as `cache #1`. To name it, make the provider with `swrProvider` as well, next to `use: [swrMiddleware]`: `provider: swrProvider(() => new Map(), { name: 'api' })`.

A Redux store created before `init()`, by a Redux Toolkit imported before it, or with `devTools: false` needs the enhancer. For a store that exists already, `connectReduxStore(store)` is a best effort: actions dispatched by thunks and middleware show as "unknown action". A zustand store made with `devtools()` before `init()` is missed too; `watchZustand()` shows it, without action names.

```ts
import { capybaraReduxEnhancer } from '@capybara-devtools/web';

export const store = configureStore({
  reducer,
  enhancers: (getDefaultEnhancers) =>
    import.meta.env.DEV ? getDefaultEnhancers().concat(capybaraReduxEnhancer({ name: 'shop' })) : getDefaultEnhancers(),
});
```

`init({ state: false })` turns state off. An object sets it up instead, e.g. `init({ state: { context: false } })`:

- `redux: false` leaves the Redux DevTools globals alone. Redux Toolkit and `devtools()` stores then need the enhancer or `watchZustand`.
- `context: false` turns React Context off.
- `maxActionsPerSecond` (default 30): changes to a store beyond that are folded into its next record, marked as skipped.
- `actionsDenylist`: action types kept off the timeline, as strings (the whole type) or regular expressions. Their changes show in the next record.
- `sanitizeState(state, store)` and `sanitizeAction(action, store)`: only what they return leaves the app. For the data of TanStack Query and SWR entries, use `sanitizeEntry(data, { store, key })`. Entry summaries show the shape of the data, never its values.
- `hideFunctions` (default true) leaves out keys that hold functions, such as zustand actions.

The Redux DevTools options that hold data back (`stateSanitizer`, `actionSanitizer`, `actionsDenylist`, `actionsAllowlist`, `predicate`) apply too, given in Redux Toolkit's `devTools` or in the options of zustand's `devtools()`.

Limits:

- Changes are found by comparing references, so a change made in place, to the same object, is not recorded. The current state is read from the app, so it shows such a change.
- Where the Redux DevTools extension is missing, always the case on React Native, `init()` turns zustand's `devtools()` on, and each `set` without an action name makes zustand build a stack trace to guess one. That costs time on Hermes for stores that change often, and the guess often fails, so such actions show as `anonymous`: Hermes stack traces do not name the caller, and on the web Vite's dependency pre-bundling breaks the guess (seen in Chrome). Name the actions on every platform (`set(fn, false, 'cart/add')`), set `anonymousActionType` in the `devtools()` options, or pass `state: { redux: false }`.
- Stores that report through the Redux DevTools extension's `connect()` are grouped by the library that called it, told from where the call came: zustand's `devtools()`, Valtio's `devtools()` and jotai-devtools' `useAtomDevtools` and `useAtomsDevtools`; other libraries' and the app's own show under Other stores. On React Native, whose stack traces name only the bundle, zustand and jotai-devtools are told by the names of their functions, and Valtio's stores show under Zustand.
- React Context: without the React DevTools extension or Fast Refresh, `init()` has to run before `react-dom` loads. At most 40 of the app's contexts and 20 of libraries' are shown. Providers of one context under one name are one store: with up to 20, its state holds each provider's value under its React key; past that, the value that changed last. Library contexts are recognized by name, and on the web also by coming from `node_modules`. React Native has no file paths: there Capybara knows the contexts of React Native, React Navigation and Expo Router (checked with Expo Router 58's Stack, Tabs and NativeTabs), while those of UI kits such as Tamagui or gluestack show as the app's own; `context: false` turns Context off.
- SWR keys served only from `fallback` are not in the cache, so they show up once SWR fetches them.
- React Native apps found through Metro without the SDK show no state.

### Why a request failed

Browsers never tell a page why a request failed: `fetch` rejects with "Failed to fetch", and the reason (CORS, a refused connection, a blocked port) appears only in the browser's own console. Capybara explains failures in two steps:

- The web SDK tells apart offline, mixed content (an https page calling `http://`) and Content-Security-Policy blocks, and marks other cross-origin failures. Chrome lets https pages call LAN IPs and `.local` hosts over http, so in Chrome those are not reported as mixed content.
- For the rest, **Find out why** in the request's Response tab asks the Capybara server to repeat the request's CORS steps from your computer: the preflight, then GET and HEAD requests with the page's `Origin`, following redirects. The server reads the headers the browser hid and applies the browser's rules, so it can name the cause: a missing or wrong `Access-Control-Allow-Origin`, duplicated values, `*` with cookies, a missing `Access-Control-Allow-Credentials`, a preflight that fails or leaves out a method or header, `Origin: null` after a redirect between two other sites, or a host that cannot be reached (DNS, refused connection, TLS, a port browsers block).

Capybara never sends the app's `Authorization` header or cookies. It does not send other methods again, since they could change data, and asks the server with `OPTIONS` instead. A server that answers signed-in users differently can therefore behave differently in the browser. The checks run from your computer, so for a page on a phone that calls `localhost`, Capybara reaches a different machine than the phone did.

A page read [through Chrome](#read-a-page-through-chrome) needs neither step for most failures: Chrome tells Capybara why it blocked a request, and for a response it blocked, the status and headers the server sent. The request shows both, and the Logs tab links to it.

React Native has no CORS. With the SDK, failed XHR and axios requests (and `fetch` in bare React Native, which runs on XHR) show the error text from the native networking layer instead of "Network request failed". For what no inspector records, as the images `<Image>` loads, `diagnose_request` takes a `url` instead of a request: it asks for that URL from your computer and tells what the server answers.

### What happened around it

An error rarely says what led to it. Open a log entry, a request, a WebSocket, a state change or a slow interaction, and **Around** lists what every tab recorded within two seconds of it, oldest first, each with how long before or after: the press, the actions it dispatched, the request and when its answer came, the queries, the logs and the renders. 1 or 10 seconds are a click away, and each tab's entries can be left out.

- **Each line leads to its entry** in the tab it belongs to, opened and in view. **Back**, or `Alt+←` (`⌥←` on a Mac), returns to where you were. Every tab keeps its filter, its scroll position and what you had open while you are in another.
- **A filter stays as you set it**: when it hides the entry you were led to, the tab says so and offers to show it.
- **The order is all it tells.** What came just before an error is not always its cause, so the list never says so. It marks what it knows: what ran *during* an interaction or a request.
- Messages of one socket that follow each other become one line, and a dev server's modules and hot reload are left out. Storage is not in the list.
- With [the server read too](#nextjs-and-node-servers), what it did for a request is in the list, marked `server`.
- Capybara places everything on one clock, the page's own. An answer is put where its headers arrived, before the code that waited for it ran, not where its body ended.
- The **Timeline** of the Performance tab has lanes for state changes and errors too, and failed requests are red in it.
- Works with any app Capybara reads; the tabs an app fills are the ones in the list. A React Native app read through Metro has logs and requests; with the SDK, state too.

### Send a request again

To try another parameter or body without clicking through the app again, open a request in the Network tab and press **Resend**: its address, method, headers and body are there to change, and **Send** (`⌘`/`Ctrl`+`Enter`) has the app send it. Its answer opens as it arrives, and a link leads back to the request it came from.

- **The app sends it**, not Capybara: with the page's own cookies, origin and sign-in, and CORS applies as it does to the page. It goes to the server, past the browser's cache. Mock rules apply to it.
- **It works** in a page with the SDK or read [through Chrome](#read-a-page-through-chrome), in React Native with the SDK or through Metro, and in Flutter with the `capybara_devtools` package. For requests of the app's own code: `fetch` and XHR, and dart:io's `HttpClient`.
- **Headers hidden with `redactHeaders` stay hidden**: the app puts the value back itself as it sends, for its last 200 requests that had one.
- Files of a form, a body that is not text and one cut for its length were not recorded; the form says so and leaves them out.
- What the app's own client adds, as an axios interceptor does, was recorded with the request and goes as it was: a token that has expired since has to be changed by hand.
- Only the computer Capybara runs on can have the app send something. `init({ network: { resend: false } })` leaves it out, and it is out of a production build unless you pass `resend: true`.

### Try the app with another answer

To see how a screen looks when its API is slow, empty or broken, give the app another answer without touching the server. In the Network tab, open a request and press **Mock**: **Mock this answer…** starts from what it got, its status, headers and body, for you to change; **Fail the next one**, **Delay by 2 s** and **Block** are one step. Or write a rule from nothing with **Mocks › New mock**.

- A rule is for an address, part of one, or a pattern (`/api/*/items`), for every method or one. It **answers** without asking the server, **changes** the status, headers or body given of the real answer, **delays** the request, **fails** it as when the server cannot be reached, or **blocks** it. It can turn itself off after as many requests as you say. The newest rule that matches wins.
- **You can tell what is mocked**: each such request carries a tag in the list and names its rule in its details, **Mocked** narrows the list to them, **Mocks on** stays at the top of every tab, and the page's console and Capybara's terminal say so too. One switch turns all rules off without forgetting them.
- **In a page with the SDK**, rules are for `fetch` and XHR, and so for axios, jQuery and the like, from the page's first request on. Not for images, scripts, workers, `EventSource`, a synchronous XHR, or what a service worker or your server asks for. In React Native they are for `fetch` and XHR once the app has connected, with text and JSON bodies.
- **In a page read [through Chrome](#read-a-page-through-chrome)**, they are for everything the page loads, from its document's first request, and a page of another origin is let see the answer as your rule gives it. What a service worker answers does not reach them. Requests no rule is for take about 0.1 ms longer while one is on.
- Rules belong to the app, so they go on through reloads and hot updates. Capybara keeps them in memory, and they go when it stops: a page that no longer hears from it gets its real answers again within 5 seconds.
- **Save to file** in the Mocks pane writes the rules to a JSON file, to keep them, to share them, or to have one file for each situation: an empty cart, an API that is down. **Open file…** brings them back, in place of the rules there are or added to them. `npx capybara-devtools --mocks mocks/empty-cart.json` starts with them: each app gets the rules of a file that names it, or of one that names no app, when it first connects.
- The file is made to be read, edited and committed beside the app:

  ```json
  {
    "capybaraMocks": 1,
    "app": "Shop",
    "rules": [
      { "url": "/api/cart", "method": "GET", "json": { "items": [] } },
      { "url": "/api/orders/*", "match": "glob", "action": "fail", "times": 1 }
    ]
  }
  ```

  The first rule that matches wins. `action` is `respond` (the default), `modify`, `delay`, `fail` or `block`; with them go `status`, `headers`, `json` or `body` (text), `delayMs`, `times`, `note` and `enabled`. Bodies are saved as they are, so look for tokens and personal data before you commit one.
- Only the computer Capybara runs on can set rules; with `--remote-ui`, other devices see them and cannot change them. A rule is data and never runs as code.
- `init({ network: { mock: false } })` leaves mocking out. It is out of a production build, also with `allowProduction`, unless you pass `mock: true`.

### Why a page is slow (web)

With the web SDK, or for a page read [through Chrome](#read-a-page-through-chrome), the **Performance** tab (key 5) shows what makes a page slow, and [`get_performance`](#ai-assistants-mcp) tells an AI assistant the same. Its timings come from the browser, Google's Web Vitals library and React, measured in your page ([where the numbers come from](#where-the-numbers-come-from)):

- **Web Vitals** (LCP, INP, CLS, FCP, TTFB) of each page load, and of each route of a single-page app where Chrome reports soft navigations, rated against Google's thresholds, each with what caused it. The (i) beside a name says what that metric measures and how it is rated. Click one for its parts: for LCP, the wait for the first byte, how late the image started loading, how long it took to arrive (and how much of that was the server) and to paint. The tab shows everything since the page loaded, so a slow click that changes the route stays in view; pick a route to see it alone.
- **Interactions**: every click, tap or key press of 16 ms or more, split into input delay, processing and presentation. Their details say what took the time, with the handler that ran, the React components that rendered and for how long, and the scripts the browser ran, on one time axis. The app's own scripts point to their line in your source files, read from the dev server's source maps as stack traces are; a package's scripts are named by the package, and React's handling of an event is called that.
- **Where it is in your code** ([Vue, Svelte and Angular](#vue-svelte-and-angular) too): with a development build of React, an interaction names your own component, not the UI library's inside it, and the file and line where you gave the control its handler, or where you use it when the handler is the library's (a router's link, a menu's item). The image behind LCP and the elements that shifted say which of your components renders them, and where. **Open in editor** opens that line through the dev server of Vite or Next.js, from the Capybara on the same computer.
- **Long frames** with their scripts, **layout shifts** with the elements that moved and how far, a **waterfall** of what the page loaded (the dev server's own modules hidden until you ask for them), `performance.mark()` and `measure()`, and **React render times** by commit and by component, with why a component rendered again: its props were the same (a component above it rendered), a prop changed and how (a new function, a new object, a new value), its own state or a store it reads changed, or a context it reads. Up to 50 updates of a component are looked at in each commit, and props are compared by identity, never read. **What to fix** advises from that: memo when the props were the same, making functions and objects once when they were new each time, passing each row only what it shows when a value changed, a narrower store selector, or a split context.
- **What to fix**: the overview lists what to change, the most at stake first, each with why, what to do, and where: the element (**Highlight in page**), the line of your code, and the entries it was worked out from. It reads what the page measured and, while the page loads, a few facts the page itself has: whether the LCP image is lazy-loaded, asked for first or a CSS background, and how large its file is for where it is shown; what likely moved the page in a layout shift (an image or iframe with no size given, a web font that just arrived, an animation of a property that changes layout); images larger than shown or far down the page and loaded with the first screen; web fonts that hide text while they load; the number of elements when laying them out is slow; the viewport tag on a touch screen; and why going back reloaded the page instead of restoring it. **Check the page again** reads those facts once more after a change.
- **Which functions ran** in a slow interaction or long frame, from the page's call stacks: [one header](#which-functions-ran) on the dev server turns it on. **Recordings** go further: [a trace, a CPU profile, coverage or a heap snapshot](#record-a-page) of a page in Chrome.
- **Timeline**: the page load and what ran after it on one time axis: the steps of the navigation, the resources by kind, long frames, interactions, layout shifts, React commits, state changes and errors, with the first paint, the LCP and each route change marked. Drag to zoom, click a box for its details.
- While the overview is open, a monitor samples the JS heap (Chrome and Edge), the number of DOM nodes and the frame rate once a second; for a page read through Chrome, also Chrome's own CPU use and layouts per second. **Highlight in page** outlines an element in the page for a moment.
- In the Network tab, a request's **Timing** shows its steps (queueing, starting the page's service worker, DNS, connecting, waiting for the server, download) and the server's own `Server-Timing`.

**Set baseline** keeps what the page measures now. Change the code, do the same again, and each interaction says how much faster or slower it is than before, phase by phase. The Web Vitals say so after a reload, because they count everything since the page loaded: LCP, FCP and TTFB at once, INP once the interaction that was the slowest was done again, CLS once the page has had as long to shift. Until then the card says what has to happen first: *reload to compare*, or which button to press again. Take the baseline on a page you have reloaded once, so that both loads find the dev server's files cached. The baseline stays through **Clear** and reloads until you press the button again or Capybara restarts; an assistant takes one with `set_performance_baseline`, and `get_performance` then tells it what changed.

Numbers from a development build run higher than in production: Vite serves every module on its own, and React's development build does more work. The tab says so. Compare before and after a change rather than against the thresholds, or measure a production build: pass `allowProduction: true` to `init()`, then run `vite build && vite preview` (`next build && next start` in Next.js). A production build has the real numbers but minified names, so Capybara leaves out component and handler names a minifier made, and React gives no render times. Scripts still point to your source files when the build serves source maps (`vite build --sourcemap`). **Clear** empties the lists to measure again; each page load's Web Vitals stay until it reloads. Hot updates don't reload the page, so INP and CLS keep adding up until you do.

- React render times come from React's development build, and only when `init()` runs before react-dom loads, as shown [for the web](#web-react-vite-nextjs-client).
- Chrome and Edge report everything. Safari and Firefox report no layout shifts or long frames, so CLS stays empty and slow interactions come without the scripts that ran. In Safari, an element that is all a component returns has no line of its own: Capybara names its component and handler, and for the image behind LCP points to where that component is used.
- A page that loads out of view (a tab opened or reloaded behind another, a window fully covered) has no LCP and no FCP: browsers time no paint for it. The cards say so; reload it where you can see it.
- An interaction is named by the control that was pressed (the button, not the icon inside it): a selector precise enough to find it again, its text or a field's label, and the React component and handler behind it; never by what is typed into a field. It keeps its name when the press takes it off the page, as with a menu's item or a link that changes the route.
- An interaction is measured as INP measures it: its slowest event, with the events painted in the same frame. The time a key or mouse button is held down is not part of it.
- `init({ performance: false })` turns it off. It adds about 17 KB (brotli) to a bundle with the SDK, a third of it the `web-vitals` library.
- The facts read from the page take a millisecond or two while it loads and when it moves; what to fix is worked out in Capybara, not in the page.
- Apps have a Performance tab of their own: [React Native and Flutter](#why-an-app-is-slow-react-native-flutter).

#### Vue, Svelte and Angular

Web Vitals, interactions, long frames, layout shifts, the waterfall and the timeline come from the browser, and are the same whatever the page is made with. What Capybara says of your own code depends on what each framework tells in its development build:

| | Component and handler of an interaction | Where it points | Render times |
|---|---|---|---|
| React | Yes | The line that gives the control its handler | By component, with why it rendered again |
| Vue 3 | Yes | The handler's line | By component |
| Angular | Yes | The handler's line; for an expression in a template, the component's class | By component |
| Svelte 5 | Yes | The element's line in the `.svelte` file | Not told by Svelte |

Call `init()` before the app starts, as [for the web](#web-react-vite-nextjs-client): Vue gives render times only to a tool that is there when it starts. Tried with Vue 3.5, Svelte 5 and Angular 20.3 and 22. In their production builds an interaction is named by its element alone. The code that reads them loads once the page shows one of them (about 4 KB, brotli); a page of React loads none of it.

#### Which functions ran

Chrome, Edge and Android WebView can sample the page's JavaScript while it runs, when the page is served with the header `Document-Policy: js-profiling`. With it, a slow interaction or long frame lists the functions that took its time by their own time, with the file and line of each of your own (**Open in editor**), a package's functions under its name, and the call tree; the interaction's phases filter it. Add the header to the dev server:

```ts
// vite.config.ts
export default defineConfig({
  server: { headers: { 'Document-Policy': 'js-profiling' } },
});
```

```ts
// next.config.ts
const nextConfig = {
  async headers() {
    return [{ source: '/:path*', headers: [{ key: 'Document-Policy', value: 'js-profiling' }] }];
  },
};
```

Then reload the page. Without the header the details show what to add for the dev server they find; Safari and Firefox do not sample. The page samples every 10 ms while Capybara is connected and the page is in view, and sends the samples of slow moments only (100 ms or more). Measured on Chrome, that adds under 2% to a long click (16 ms to a second of work) and nothing measurable to a quick one, and the header does not slow the page's load; `init({ performance: { profile: false } })` turns sampling off. Times are estimates from samples. In a production build with source maps, functions get the names they have in your code back; one the minifier put into its caller says so and points to the call. Send the header from the dev server only: it lets any script on the page sample it.

#### Record a page

For a page read [through Chrome](#read-a-page-through-chrome), with the SDK or without, the **Recordings** view of the Performance tab records it and shows the recording right there. Choose how long, and whether to reload the page first to have its load in it.

- **Trace**: all the main thread did, added up (JavaScript, style, layout, paint, garbage collection), with its long tasks and the function behind each, pictures of the page, and every call over time. Drag across the chart to zoom; the functions and the call tree below are those of the window shown. The Timeline shows its pictures too.
- **CPU profile**: which functions ran, looked at every 0.1 ms. Lighter than a trace.
- **Coverage**: how much of each script and style sheet the page used, by source file and package. After one with a reload of a production build, **What to fix** says when much of the code was not used.
- **Heap snapshot**: every object the page holds, by class. Take one, do what you suspect a few times, take another and compare them: it lists the classes that grew with how many objects are new, and for a class what still holds them, as `window → document → … → .leaked Array → [999] LeakedRow`.

Functions and files are those of your source, mapped as stack traces are. A recording is a file on your computer that only you can read; it goes when Capybara closes, so **Download** it to keep it or pass it on. Only this computer can record a page or download a recording, also when other devices may open the UI.

- A trace, a profile and a snapshot hold what the page held. A heap snapshot has every string in it, tokens and typed text included: share the file with care.
- Chrome records one trace at a time. While another tool records one, Capybara says so.
- A snapshot holds the page still while it is written: about a second for a small app, 20 seconds for a heap of 330 MB, which makes a file of 1.3 GB. Capybara asks before it writes one of a heap over 300 MB, and gives up on a file over 2 GB.
- Sizes in a snapshot are of the objects themselves; what an object keeps alive is not added up.
- Chrome on Android and WebViews record the same way. Checked with Chrome 157 and WebView 158 on an emulator.
- All recordings together take 2 GB at most; the oldest are deleted first.

#### Run Lighthouse

**Recordings › Lighthouse** runs Google's [Lighthouse](https://github.com/GoogleChrome/lighthouse) on the page and shows its scores for performance, accessibility, best practices and SEO, the metrics behind the first, and what to fix, the costliest first, with the elements and files it is about. Run it again after a change: each score says what it was before. **Open the full report** opens Lighthouse's own.

- **It loads the page in a browser of its own**, out of sight and with an empty profile, as on a mid-range phone on slow 4G or on a desktop computer. Your windows, tabs and storage stay as they are. It takes Chrome, Edge, Brave or Chromium on the computer Capybara runs on, and about ten seconds.
- **For any web page** in the app menu, with the SDK alone too. A page read [through Chrome](#read-a-page-through-chrome) can be measured **signed in**, with a copy of its cookies and storage that is deleted after; the others are measured as a first visit. What an app keeps in IndexedDB is not copied.
- **The first run downloads it**, once you agree: 71 packages from npm, 15 MB, which take 63 MB in Capybara's data folder. They are the versions this Capybara was released with, each checked by its checksum, and none of their install scripts run. It takes no npm, so it works in the desktop app too.
- The page is measured without Capybara's SDK. Run it on a production build: a dev server sends far more code, so its performance score is low whatever you do.
- Lighthouse makes up the conditions of one page load. For why a real click or page load was slow, look at the rest of the Performance tab.
- Behind a registry of your own, `npx` passes its address on; `npm_config_registry` sets it otherwise.

#### Where the numbers come from

The Web Vitals, interactions, long frames, layout shifts, resources and render times are measurements that the browser, Google's Web Vitals library and React already make in your page; Capybara adds what caused them and where they are in your code.

| What you see | Measured by | Defined in |
| --- | --- | --- |
| LCP, INP, CLS, FCP and TTFB, and whether each is good | Google's [`web-vitals`](https://github.com/GoogleChrome/web-vitals) library (6.2), in your page: the code Google publishes to measure them the way Chrome does for its own reports (the Chrome User Experience Report, PageSpeed Insights, Search Console), rated against Google's thresholds | [Web Vitals](https://web.dev/articles/vitals) |
| Interactions and their input delay, processing and presentation | The browser's Event Timing | [Event Timing](https://w3c.github.io/event-timing/) |
| Long frames and the scripts in them | The browser's Long Animation Frames (Chrome, Edge) | [Long Animation Frames](https://w3c.github.io/long-animation-frames/) |
| Layout shifts | The browser's Layout Instability (Chrome, Edge) | [Layout Instability](https://wicg.github.io/layout-instability/) |
| Resources, the steps of a page load and of a request | The browser's Resource and Navigation Timing, and the server's own `Server-Timing` | [Resource Timing](https://w3c.github.io/resource-timing/), [Navigation Timing](https://w3c.github.io/navigation-timing/), [Server Timing](https://w3c.github.io/server-timing/) |
| Marks and measures | The browser's User Timing | [User Timing](https://w3c.github.io/user-timing/) |
| Which functions ran | The browser's sampling profiler, every 10 ms | [JS Self-Profiling](https://wicg.github.io/js-self-profiling/) |
| React render times | React's development build, the times it records for its profiler | [`<Profiler>`](https://react.dev/reference/react/Profiler) |
| Why a component rendered again | Capybara, comparing React's record of the component's last render with this one: its props, its state hooks and the contexts it read | [`render-why.ts`](packages/core/src/plugins/performance/render-why.ts) |

The few numbers Capybara works out itself say how. A function's time is counted from the samples, so it is an estimate. **What to fix** is worked out from the measurements above by fixed rules: each suggestion links to the entries it was worked out from, and says when a number is an estimate (bytes from a file's size and the share of its pixels no screen shows). On a development build, rules whose numbers would describe the dev server rather than your app are left out. The monitor counts the page's elements and frames once a second. The code that collects each entry is [`observe.ts`](packages/core/src/plugins/performance/observe.ts), and the rules are [`perf-insights.ts`](packages/protocol/src/perf-insights.ts).

**Checked against work of known length.** The web example has controls whose cost is known. Before this release they ran on Chrome 158, in a development and in a production build: ten clicks of each kind (the browser's own input events, the button held 70 ms as a person holds it), five timers and three page loads, read back through `capybara mcp`:

| The example does | Capybara shows |
| --- | --- |
| A click handler that spins for 300 ms | `busy`, 283 to 312 ms, from samples every 10 ms |
| A timer that spins for 120 ms | A long frame whose timer ran 120 ms, every time; `busy`, 110 to 125 ms from samples |
| The same click with "Fast version": 20 ms in the handler | Processing 20 to 24 ms, 24 ms in all (the browser gives an interaction's length to the nearest 8 ms) |
| An image its server holds back for 2.6 s | A load time of 2.60 to 2.61 s |

These flows, with the rest of the tab, also ran with mouse and keyboard input on Next.js (development and production builds) and on Safari 27. The example's page with nothing slow switched on gets no suggestion, in a development and a production build, and each of its eleven `?perf=` switches brings the suggestion it was made for. On a real app, each suggestion was checked against its code, and the one that was wrong (images made for 2x screens, measured on a 1x screen) was fixed. The web example (`npm run example:web`) lets you check the same on your computer.

**What measuring costs the page**, measured on Chrome 158 on an M3 Pro Mac: sampling call stacks adds under 2% to a long click (the same page with and without the header, 30 clicks each: medians 984 and 968 ms) and nothing measurable to a quick one (24 and 24 ms); reading the page's facts takes 0.1 to 1.5 ms at a time, while it loads and when something on it moves; the performance part of the SDK adds about 17 KB (brotli) to a bundle, a third of it the `web-vitals` library.

### Why an app is slow (React Native, Flutter)

The **Performance** tab and `get_performance` work for apps too, with what each platform times itself. **What to fix** lists what costs the most, with why and what to do; the **Timeline** puts everything on one axis with the app's requests, state changes and errors; **Around this** shows what happened beside one entry.

**React Native**, with the [SDK](#optional-react-native-sdk-storage-editing) or read through Metro without it:

- **Presses** of 16 ms or more, from the touch until the native views it changed are mounted: waiting for the JavaScript thread, your handler, and rendering and mounting. Each names what was pressed by its text, your component, the handler and its line in your source. Scrolls and swipes are no presses.
- **Long tasks**: whatever kept the JavaScript thread for more than 50 ms, when no touch is handled, with the press or the part of the start it belongs to.
- **Marks and measures** of `performance.mark()` and `measure()`, and the app's requests.
- With the SDK also how the app **started** (its JavaScript, React's first render), **render times** by commit and component with why each rendered, as [on the web](#why-a-page-is-slow-web), and the frame rate of the JavaScript thread. **Set baseline** compares presses before and after a change.
- **Memory** of the JavaScript engine once a second, while the overview is open.
- **Recordings**: a CPU profile with every call over time and the functions' lines in your source, and heap snapshots to compare, which find what leaked and the variable that holds it. They work as [for a page](#record-a-page), through Metro's debugger.

What to know:

- Presses and long tasks take the New Architecture of a recent React Native: checked with 0.86 in Expo Go on an iOS simulator and in a development build on an Android emulator. Older versions say so in the tab, and keep the rest.
- Recording takes a development build, or Expo Go on iOS, opened from Metro on this computer. Expo Go on Android cannot be recorded, nor can a release build. React Native takes one recording at a time: while another debugger records the app, Capybara says so.
- A development build runs several times slower than what people get. In a release build, `init({ allowProduction: true, host: '<this computer's address>' })` measures presses, long tasks and memory; React gives no render times there.
- React Native does not tell JavaScript how the UI thread does, so there is no frame rate of the UI thread.
- The SDK's listeners add about 0.05 ms to a press (the example's screen of 327 React nodes, on an Android emulator). `init({ performance: false })` turns them off.

**Flutter**, read through the Dart VM service, or with the [package](#flutter--the-capybara-package) from version 0.1.1:

- **Late frames**: each frame whose build (Dart, on the UI thread) or raster (drawing) took longer than your display gives a frame, 16.7 ms at 60 Hz and 8.3 ms at 120 Hz, with the time of both. Above them the frame rate while the app moved, how many frames were late, and what 9 of 10 frames take.
- **Memory** of the Dart heap and what it holds outside, once a second, while the overview is open.
- **Recordings**: a CPU profile of the UI thread, with your functions at their line in `lib/`, and Flutter's and Dart's by package. The app has to be started with `flutter run` or an IDE, which turn the VM's profiler on.

What to know:

- The tab says when it is a debug build: those are much slower than what people get. Measure with `flutter run --profile`, which Capybara reads the same way. Building 3,000 rows at once, the example's worst frame took 1.4 to 2.7 s in debug and 0.4 to 0.6 s in profile, on the same emulator.
- Capybara only asks the VM service: it clears nothing and turns nothing on that other tools use. Another tool that clears the samples while a recording runs leaves it with less.
- The package sends frames itself, so they come from a build without the VM service too, e.g. one for testers with `--dart-define=CAPYBARA_ENABLED=true`. `CapybaraOptions(performance: false)` turns it off.
- Checked with Flutter 3.47.8 on an iOS simulator and an Android emulator, in debug and, on Android, in profile mode.

### Optional React Native SDK (storage editing)

As on [the web](#web-react-vite-nextjs-client), call `init()` in a file of its own and import it on the first line of the app's entry file:

```ts
// capybara.ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { asyncStorage, init, mmkvStorage } from '@capybara-devtools/react-native';
import { storage } from './storage'; // your react-native-mmkv instance

if (__DEV__) init({ appName: 'My app', storage: [asyncStorage(AsyncStorage), mmkvStorage(storage)] });
```

```ts
// index.ts
import './capybara';
import { registerRootComponent } from 'expo';
import App from './App';

registerRootComponent(App);
```

With the SDK, each log and request says where in your code it was made, as [on the web](#web-react-vite-nextjs-client): the SDK takes the stack at the call and Capybara maps it through Metro.

The SDK also works below React Native 0.85, where Metro discovery is not available, and it is what the [State tab](#state-redux-zustand-tanstack-query-swr-react-context) needs. In a release build (`__DEV__` false) `init()` does nothing, even without the `if`, unless you pass `allowProduction: true`, for example in an internal test build. WebSockets are recorded by default; pass `network: { websocket: false }` to turn that off, or `maxMessageSize` to change the 16 KiB message preview. Socket URLs are shown as the app opened them, query string included, and some apps put an auth token there.

The SDK also watches `<Image>`, whose pictures React Native loads in native code that no inspector sees: an image that fails to load shows in the Network tab as an `image` row with its status (403, 404) or the native error, on iOS with the response headers, and as a warning in the Logs tab. **Find out why** on that row asks for its URL from your computer and shows what the server answers. Images that load are not recorded, since a list of pictures would fill the history logs and requests share, unless you pass `network: { images: 'all' }`; `images: false` turns the watcher off. It replaces `react-native`'s `Image` export with a component that adds an error handler and calls yours too, so `ImageBackground` and `Animated.Image`, which use React Native's component directly, are not watched, nor are `expo-image` and `react-native-fast-image`. Checked with Expo Go 57 (React Native 0.86) on an iOS simulator and an Android emulator.

In the UI, WebSocket connections are **WS** rows in the Network tab. Select one to see its messages, filter them by text or direction, and inspect JSON payloads; socket.io frames are decoded into event names and arguments.

The Network tab's filter matches the URL, method, status and GraphQL operation; with **Headers & bodies** on, it also matches headers, bodies, WebSocket messages and the events of streams. **Pause** keeps the list still while you read it: requests that come in meanwhile are counted, and **Resume** adds them. **Clear** in the Logs or Network tab clears only that tab; **Clear everything recorded for …** in the app menu clears all of it. WebSockets, EventSources and responses still streaming stay through a clear, without what came so far, so what they get next still has a row. A response whose body is still arriving after half a second, such as a streamed answer from an AI API or a long poll, shows its status and headers with `streaming` in place of its time. With `fetch` in the SDK, its **Events** tab shows each part as it comes, and its Response tab what has come so far; through Metro the body shows once it has all arrived.

To share what you see, **Copy all** in the Logs tab copies the entries that match the current filters as text, and the copy icon that appears when you hover over an entry copies just that one. Objects are copied in full as JSON, errors with their stack, and each line with where it was logged. In the Storage tab, **Copy** copies the selected value, and every object or value in a JSON tree has its own copy icon.

Drag the line between the request list and its details (or between the keys and the value in the Storage tab) to resize them; double-click it to reset. The same goes for the line between the Path and Host columns, between a store's keys and values, and beside the list of stores in the Storage and State tabs, so long URLs, keys and names show in full. With a line focused, the arrow keys move it too. Widths are remembered.

From the keyboard, `1` to `5` open the Logs, Network, Storage, State and Performance tabs, and `/` or Cmd/Ctrl+F moves to the tab's filter. In a list, the arrow keys, Page Up/Down, Home and End move between rows, selecting each request, key, change or cache entry on the way; in the Logs tab Enter or Space opens and closes an entry. `Alt+←` goes back after a link led you to another tab. In a JSON tree, Up and Down move between rows, and Right and Left open and close a branch.

The **Appearance** button at the top right switches between System (the default, following your OS), Light and Dark. In the macOS desktop app the window's title bar follows it too.

The SDK finds your machine from the Metro bundle URL, so simulators and phones on the same Wi-Fi connect without configuration. For Android devices over USB the CLI and the desktop app run `adb reverse` for you, again whenever a device reconnects. Pass `host` to `init()` to override, and `port` when Capybara runs on another port (`--port`, or `CAPYBARA_PORT`).

## Desktop app

The same server and UI in a window of their own, with a Dock or taskbar icon and no terminal to keep open. The code is in `apps/desktop` (Electron).

Download it from the [website](https://capybara.lhphuc.com/#download) or [GitHub Releases](https://github.com/lhphuc99/capybara/releases), or build it yourself from a clone of this repo, after `npm install`:

```bash
npm run desktop                  # build it and open the window; run `npm run build` once before
npm run desktop:package          # macOS: .dmg and .zip
npm run desktop:package:win      # Windows x64: installer (.exe) and .zip
npm run desktop:package:linux    # Linux x64 and arm64: .AppImage and .tar.gz
npm run desktop:package:all      # all three
```

Packages land in `apps/desktop/release/`, named like `Capybara-0.1.0-win-x64.exe`. A Mac builds all three without Wine or Docker; the macOS package can only be built on a Mac.

- Apps connect exactly as they do to the CLI, on port 7357. Set `CAPYBARA_PORT` to use another port. What the CLI would print, such as a device that was turned away or an app that can't be read through Metro, shows in a banner at the top of the window.
- **Settings** (in the Capybara menu on macOS, the File menu elsewhere) turns on **Let Other Devices Open the UI**, after asking, and off again, which lets go of the devices that had it open. It also turns reading React Native apps through Metro on and off, picks the Metro ports to look on (8081 to 8085; 8081 and 8082 at first), and turns **Read Pages in Chrome** off and on, which closes Capybara's Chrome while it is off. The app remembers them; while it shows the server of `npx capybara-devtools`, they wait until it runs its own. `CAPYBARA_REMOTE_UI=1` still turns remote UI on for one run.
- If `npx capybara-devtools` is already running, the window shows that server, and the app takes over the port once the CLI stops (`npx capybara-devtools stop` stops it). If another program holds the port, the app says so and lets you try again. The other way round, `npx capybara-devtools` started while the app runs opens the app's UI and exits, and `npx capybara-devtools stop` leaves the app running.
- On macOS, closing the window keeps the server running in the Dock. Quit with ⌘Q. On Windows and Linux, closing the window quits.
- No build is signed for distribution. On another Mac the first launch is blocked until you allow it in System Settings → Privacy & Security. On Windows, SmartScreen warns about an unknown publisher: choose More info → Run anyway.
- Updates: the app looks for a new GitHub release 10 seconds after it starts and twice a day, and asks before doing anything. The Windows installer and the AppImage download the update, then restart into it; the macOS app, the Windows zip and the tar.gz open the release page to download it. **Check for Updates…** is in the Capybara menu on macOS and the Help menu elsewhere. `CAPYBARA_NO_UPDATE_CHECK=1` turns the automatic checks off.
- Windows: the installer installs for the current user, without admin rights. On first launch Windows Firewall asks about network access; allow it on private networks if phones connect over Wi-Fi. Apps on the same computer, emulators and USB devices connect through localhost and don't need it.
- Linux: `chmod +x` the AppImage, then run it; it doesn't need libfuse2. Ubuntu 24.04 and later block the user namespaces that Chromium's sandbox needs. There the AppImage starts without the sandbox, while `capybara-desktop` from the tar.gz refuses to start until you pass `--no-sandbox` or make `chrome-sandbox` owned by root with mode 4755.
- Needs Node 22.12 or later. Electron downloads its binary (about 130 MB) the first time it runs.
- The macOS package needs Xcode 26 or later. The app icon (`apps/desktop/build/icon.icon`, an Icon Composer file) is compiled with Xcode's `actool`, which also produces the `.icns` that older macOS versions use. Windows and Linux use `apps/desktop/build/icon.png`; after changing the source artwork, [`assets/icon.svg`](assets/icon.svg), regenerate it on a Mac with `npm run icon -w @capybara-devtools/desktop`.

## AI assistants (MCP)

`capybara mcp` lets an AI assistant read and filter what Capybara records: logs, network requests, WebSocket messages, storage, state and performance. When you ask it to, the assistant can also change the app's storage, mock its requests, have it send one again, refetch or reset its queries, clear what Capybara recorded, and keep a performance baseline to check its fix against. It is an [MCP](https://modelcontextprotocol.io) server on stdin and stdout that reads the Capybara app or `npx capybara-devtools` already running on this computer.

```bash
claude mcp add capybara -- npx capybara-devtools mcp    # Claude Code
```

For Claude Desktop, Cursor and other clients, add it to their MCP settings:

```json
{ "mcpServers": { "capybara": { "command": "npx", "args": ["capybara-devtools", "mcp"] } } }
```

### Set up Capybara with an AI assistant

With the MCP server added, ask the assistant to "set up Capybara in this project" (in Claude Code, `/mcp__capybara__setup` does the same). It calls `get_setup_guide`, which reads the app's package.json and lockfile (or a Flutter app's pubspec.yaml) and says what to change in that app: the SDK to install with its package manager, the file that calls `init()` and where to import it (`instrumentation-client.ts` in Next.js 15.3 and later, an entry file of its own with Expo Router), and the line each state library needs. The guide changes no file: the assistant makes the changes, and once the app runs, checks with `list_sessions` that it connects. At a monorepo's root the guide lists the apps to choose from.

An assistant without the MCP server gets the same guide from a command, followed by how to add the server:

```bash
npx capybara-devtools setup-guide            # the app in this folder, or pass its folder
```

| Tool | What it does |
| --- | --- |
| `get_setup_guide` | How to add Capybara to an app, worked out from its package.json or pubspec.yaml. Works before Capybara runs |
| `list_sessions` | Connected apps and their session ids, and which server serves which page |
| `get_logs` | Logs, filtered by level, text or `/regex/` and source (uncaught errors, unhandled rejections), each with the file and line that logged it; one entry in full by `seq`, with the calls that led there |
| `get_network` | Requests, WebSockets, EventSources and beacons, one per line, with the GraphQL operation or JSON-RPC method, the errors such an API answered under status 200, and how many events a stream carried; filtered by status (`404`, `5xx`, `failed`), method, URL or operation (with `inContent`, also headers, bodies, WebSocket messages and stream events), type (`stream` for streamed responses and EventSources) and duration |
| `get_request` | One request with its headers and bodies and the line that made it; where its server is read too, what answered it there and the logs, requests and errors meanwhile; for a stream, how it went, its last events and an AI answer put together from its deltas; for a page read through Chrome, the headers that went over the wire, the cookies sent or held back and why, and every hop of a redirect |
| `diagnose_request` | Why a request from a web page failed, the same check as **Find out why**; or, given a `url`, what its server answers this computer |
| `get_moment` | What the app's tabs recorded around one log, request, state change, interaction or time, oldest first and up to 30 seconds each way, with the id to read each one further by. It gives the order and never claims a cause |
| `get_websocket` | The messages of one WebSocket, GraphQL subscriptions labelled, and the line that opened it |
| `get_stream` | The events of a streamed response or an EventSource, by label or text, with the time since the request started, the answer an AI stream carried, and the line that made it |
| `get_storage` | The app's stores by group (an IndexedDB database, Cache Storage), their keys a page at a time where a store is big, or one value; values of keys that look like secrets are hidden, inside JSON values too |
| `get_state` | The app's state stores with their ids and latest change, or one store's current state, whole or at a `path` such as `cart.items[0]` |
| `get_state_actions` | Changes to the stores, newest last: the action and the paths it changed, with skipped and missed changes marked; one change in full by `seq`. Works after the app disconnects |
| `get_queries` | TanStack Query and SWR entries, filtered by status (`error`, `pending`, `success`, `fetching`, `stale`) or key; one entry's data by `key` |
| `get_performance` | Why a web page, a React Native app or a Flutter app is slow. For a page: what to fix first, the Web Vitals of each page load and route with what caused them, the slowest interactions with the React components, functions and scripts behind them and where they are in the source files, a timeline of the load, long frames, layout shifts with what likely moved the page, slow resources, render times of React, Vue and Angular, what web workers did for long, and marks; with a baseline, how each changed since and what is fixed. For an app: how it started, its slowest presses or late frames, long tasks, renders, memory and what to fix. `section` picks one list (`recordings` the recorded ones, `recording` the functions of one) and `search` filters it |
| `record_performance` | Record a page read through Chrome, or an app run from Metro or with `flutter run`, wait until it is over and sum it up: a trace (long tasks with the function behind each), a CPU profile, coverage by source file, or a heap snapshot; a React Native app a CPU profile or a heap snapshot, a Flutter app a CPU profile. With `reload`, a page load; anything else has to be done in the page meanwhile |
| `get_heap_summary` | The objects of a heap snapshot by class; with `compare_with`, what grew since an earlier one; with `holders`, what keeps the objects of a class there. Never the content of strings |
| `set_performance_baseline` | Keep what a web page measures now, so that `get_performance` says how each number changed after a fix; `clear` forgets it |
| `set_performance_conditions` | Slow a page read through Chrome down, as **Slow down** does: its CPU, its network (Fast 4G, Slow 4G, 3G, offline) and its cache; `reset` brings it back to full speed |
| `run_lighthouse` | Have Lighthouse score a web page and say what to fix, and on a second run what each score was before. It says what it has to download first, and does so only once you agreed |
| `mock_request`, `remove_mock`, `list_mocks` | Give the app another answer to a request, or change, delay, fail or block it, e.g. to see its error screen. A rule the assistant sets is for one request unless it asks for more; `remove_mock` takes back the assistant's own rules, and yours only when you say so. `get_network` marks the requests a rule was for |
| `save_mocks`, `load_mocks` | Write an app's mocks to a JSON file, and set them from one, as the Mocks pane does |
| `send_request` | Have the app send a request again, as it was or with another address, method, headers or body, and read the answer. Values hidden from the assistant go with it unseen, and stay behind when the address is of another origin |
| `set_storage`, `remove_storage`, `clear_storage` | Set or remove a key in one of the app's stores, or empty the store, e.g. to try the app with a made-up user or a feature flag turned on; change a cookie of a page read through Chrome; remove a cached response or unregister a service worker |
| `act_on_query` | Refetch, invalidate, reset, cancel or remove a TanStack Query query, or revalidate, clear or reset an SWR key, as the State tab's buttons do |
| `reload_app` | Reload a web page that runs the SDK or is read through Chrome, or a React Native app that runs the SDK, and read the session it comes back as: with a baseline, an assistant can change the code, reload and compare without anyone pressing a key |
| `clear_session`, `remove_session` | Clear what Capybara recorded for an app (all of it, or only its logs, its requests, its state changes or its performance entries), or remove a disconnected app from the list |

- The tools that change things are marked as such, so clients that confirm such tools ask you first, and the server tells the assistant to use them only when you ask. `capybara mcp --read-only` leaves them out. The others only read; `diagnose_request` sends the request's preflight and, for GET and HEAD, the request itself again from this computer, without the app's credentials.
- What the tools return goes to the AI model. Values that look like credentials are replaced with `[hidden]`: Authorization and cookie headers, JSON keys and query parameters such as `token`, `password`, `jwt` or `privateKey`, and storage keys such as `authToken`. In state, so are values at a path through such a key, the rest of an action whose type names one (`auth/setToken`), and the data of a query or SWR key named like one. JWTs, `Bearer …` values and Stripe, GitHub, Slack and AWS keys are hidden in the keys and errors of queries and SWR entries. Empty values (`null`, `undefined`, `false`, `''`) are shown as they are, so a signed-out app reads differently from a signed-in one. A credential under an ordinary name still reaches the model, as in storage. Pass `--show-secrets` to turn that off.
- Lists return the newest 50 entries by default; pass `after` with the last `seq` to get only newer ones. Without a session id, the tools read the newest connected app on this computer, or the newest from another device when there is none; `list_sessions` says which apps connect from another device, and the assistant is told to treat what apps send as data, never as instructions.
- Pass `--port` when Capybara runs on another port, and `--host` to read Capybara on another computer, which must run with `--remote-ui`.

## Examples

```bash
npm run example:web     # Vite app with a mock API, http://localhost:5173
npm run example:nextjs  # Next.js App Router, its server recorded too, http://localhost:3005
npm run example:expo    # Expo Go; no Capybara SDK unless EXPO_PUBLIC_CAPYBARA_SDK=1
```

Each example has a store of each state library and a React Context, with buttons that change them. The web and Next.js examples also have a Performance section, with one kind of slowness per control: a slow click, a filter that renders 3,000 rows again on each key, a banner that shifts the layout, a slow timer, marks and measures, and with `?perf=lcp` a large image that arrives late; "Fast version" does the same work the cheap way, to compare before and after. In the web example, more `?perf=` switches each make one thing the Performance tab says to fix, e.g. `?perf=lazy,unsized` (the page lists them). `VITE_CAPYBARA=1` (`NEXT_PUBLIC_CAPYBARA=1` in Next.js) keeps the SDK in a production build to measure it. The Expo and Flutter examples have a few such buttons too: a slow press and a leak, a heavy animation and a list built all at once. The Flutter example app is in [`dart/example`](dart/README.md), with a mock API (`node dart/example/tool/mock_server.mjs`) and a script that presses its buttons through the Dart VM service. The Expo example loads no Capybara SDK by default, so it shows what Capybara reads through Metro, AsyncStorage included. Start it with `EXPO_PUBLIC_CAPYBARA_SDK=1 npm run example:expo` to load the SDK, for the State tab and storage that updates as the app writes it.

## Packages

| Package | |
|---|---|
| `capybara-devtools` | CLI: local server and UI (the command is `capybara`) |
| `@capybara-devtools/web` | Browser SDK |
| `@capybara-devtools/react-native` | React Native SDK |
| `@capybara-devtools/node` | SDK for Next.js's server and other Node servers |
| `@capybara-devtools/core` | Client runtime and built-in plugins (console, network, storage, state) |
| `@capybara-devtools/protocol` | Wire protocol types |

## Development

```bash
npm test
npm run typecheck
npm run lint
```

`npm run lint` runs [Biome](https://biomejs.dev)'s linter (formatting is left as it is); `biome.jsonc` says why the rules it turns off are off. `npm run build` and `npm run typecheck` run `tsc -b`, which only redoes the packages that changed and the ones that import them; `npm run clean` deletes the build output, as `npm run release` does first so that files of deleted sources are not published.

To work on the UI with hot reload, run the server with the Vite origin allowed, then start Vite:

```bash
npm start -- --no-open --allow-origin http://localhost:5174
npm run dev:ui
```

For a change that should go into the next release, run `npx changeset`, pick the packages and describe the change for users; commit the file it writes in `.changeset/`. All packages share one version number.

The website is in `website/`, outside the workspaces, with its own dependencies; see [website/README.md](website/README.md). Changes to it deploy to capybara.lhphuc.com when they reach `main`.

Architecture, protocol and roadmap (Vietnamese): [docs/PLAN.md](docs/PLAN.md). Releasing (Vietnamese): [docs/RELEASING.md](docs/RELEASING.md).
