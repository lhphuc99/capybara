# @capybara-devtools/react-native

## 0.12.0

### Minor Changes

- 2a8e576: Requests can be mocked. **Mock** in a request's details starts a rule from the answer it got, or fails the next one, delays or blocks it in one step; the **Mocks** pane of the Network tab lists the app's rules, with an all-off switch. A rule answers without the server, changes the status, headers or body of the real answer, delays, fails or blocks, for as many requests as you say. Mocked requests are tagged, and a chip at the top of every tab says while rules are on.
  
  Rules belong to the app and go on through reloads, from the page's first request. The SDKs apply them to `fetch` and XHR, in React Native too; a page read through Chrome has them applied to everything it loads. Only the computer Capybara runs on can set them, and a page drops them within 5 seconds of Capybara stopping. What a page loads at once grows by 2.7 KB (brotli); what answers requests is a chunk of its own, loaded once there is a rule. `init({ network: { mock: false } })` leaves it out, and a production build has it only with `mock: true`.
  
  `capybara mcp` gets `mock_request`, `remove_mock` and `list_mocks`. A rule an assistant sets is for one request unless it asks for more.
- 0d380d0: The Performance tab works for React Native and Flutter apps.
  
  **React Native**, with the SDK or through Metro without it: how long presses take, from the touch to the views being mounted, with the handler behind each and its line; what kept the JavaScript thread for more than 50 ms; marks and measures; memory while you watch. With the SDK also how the app started, and React render times with why each component rendered. Through Metro's debugger it records CPU profiles and heap snapshots, read in Capybara as a page's are.
  
  **Flutter**, through the Dart VM service or with `capybara_devtools` 0.1.1: each frame that took longer than your display gives one, with its build and raster times, the frame rate while the app moves, memory, and CPU profiles with your functions at their line in `lib/`.
  
  `capybara mcp`: `get_performance` and `record_performance` read and record apps too, and `get_heap_summary` reads the heap of a React Native app.
  
  An XHR in React Native shows its steps in the Network tab, where React Native times them (checked with 0.86).

### Patch Changes

- Updated dependencies [3188d8f]
- Updated dependencies [98c9286]
- Updated dependencies [2a8e576]
- Updated dependencies [86c3fd3]
- Updated dependencies [0d380d0]
- Updated dependencies [27bd147]
  - @capybara-devtools/protocol@0.12.0
  - @capybara-devtools/core@0.12.0

## 0.11.1

### Patch Changes

- @capybara-devtools/core@0.11.1
  - @capybara-devtools/protocol@0.11.1

## 0.11.0

### Minor Changes

- d133bb0: Logs and requests now carry where in the app's code they were made. The SDK takes the stack of each `console` call, `fetch`, XHR, WebSocket, EventSource and `sendBeacon`, sends each distinct one once (`code.site`), and names it by id from every event after. The server maps each new one through the dev server's source maps, Next.js's dev server or Metro, without holding the events back, and picks the first frame of the app's own: not the SDK's, a package's, or one the source map or Metro hides (`code.site.mapped`). React Native apps read through Metro, without the SDK, get them from the stacks Metro's debugger sends.
  
  How the stack is taken depends on the engine: V8 takes 10 frames below the SDK's for a log and 16 for a request, whatever limit the page set (Next.js dev sets 50); Safari keeps its own; Hermes keys a log by its first 10 frames, for about a third of what reading its whole stack costs. At most 1,000 logs a second are looked up; the rest are marked `siteSkipped`. A loop of 100,000 logs runs about 3 % slower for it in Chrome, and no measurably slower in Safari; a `fetch` call takes under 5 µs longer in Chrome.
  
  `init({ callSites: false })` turns call sites off, `logs: { callSites: false }` and `network: { callSites: false }` for logs or requests alone, and `callSites: { ignore: ['src/logger.ts'] }` skips the frames of an app's own log wrapper, so the line that called it is shown.
  
  In the viewer, each log line ends with the file and line that logged it, as Chrome's console shows it; for a page served from this computer, a click opens it in the editor. An opened line shows Called from: the calls that led there, the app's frames open and each package's run folded into one line. The stack of an error in a log is drawn the same way, its frames opening in the editor, instead of as text. Requests, WebSockets and streams get an Initiator tab. The filter finds logs by the file or function they came from. Through MCP, `get_logs` ends each line with where it was logged, and `get_request`, `get_websocket` and `get_stream` say what called them.

### Patch Changes

- Updated dependencies [d133bb0]
- Updated dependencies [6816d27]
- Updated dependencies [12384cb]
  - @capybara-devtools/protocol@0.11.0
  - @capybara-devtools/core@0.11.0

## 0.10.0

### Minor Changes

- 05eb86e: **Clear** in the Logs and Network tabs now clears only that tab: logs stay when you clear the requests, and the other way round, as the State and Performance tabs already did. To clear everything recorded for an app at once, use **Clear everything recorded for …** in the app menu. WebSocket connections still open stay through either, without their messages, so the next messages they get are still recorded; this now holds for every viewer and for `capybara mcp`, not only the UI that cleared.
  
  A web page, or a React Native app, that runs the SDK can be reloaded from Capybara: **Reload page** in the Performance tab, beside Set baseline, and the `reload_app` tool for AI assistants, which waits for the page to connect again and reads the new session from then on. With it, an assistant can take a baseline, change the code, reload and compare the Web Vitals without anyone pressing a key. `clear_session` takes `logs` and `network` as scopes, and refuses them, clearing nothing, on a Capybara too old to clear them on their own.
- d056452: Stores that report through the Redux DevTools extension's `connect()` no longer all show under Zustand. The SDK tells which library connected from where the call came: zustand's `devtools()` stores stay under Zustand, Valtio's `devtools()` show under Valtio, jotai-devtools' `useAtomDevtools` and `useAtomsDevtools` under Jotai, and those of other libraries, or of the app itself, under Other stores. Store ids follow the group (`valtio:1`, `jotai:1`, `devtools:1`). On React Native, whose stack traces name only the bundle, zustand and jotai-devtools are told by the names of their functions, and a store whose library cannot be told stays under Zustand, as before.
- d644beb: The React Native SDK records the images `<Image>` fails to load, which React Native fetches in native code that no inspector sees. Each shows in the Network tab as an `image` row with its status, as 403 or 404, or the native error, on iOS with the response headers, and as a warning in the Logs tab. **Find out why** on that row, and `diagnose_request` with its id, ask for the image's URL from your computer and show what the server answers. Images that load are not recorded unless `init()` has `network: { images: 'all' }`, since a list of pictures would fill the history logs and requests share; `images: false` turns the watcher off. It puts a component of its own in place of `react-native`'s `Image` export, which calls the app's handlers too and calls React Native's own `Image` within itself, so an image is no component more for React to render; `ImageBackground`, `Animated.Image`, `expo-image` and `react-native-fast-image` are not watched. `@capybara-devtools/react-native` now lists `react` as a peer dependency, which every React Native app has. Checked with Expo Go 57 (React Native 0.86) on an iOS simulator and an Android emulator, and with Expo Go 58 (React Native 0.88) on a Pixel 7: the failed images showed with their status, and the app's own handlers still ran. What watching costs showed only on the phone, in a development build: 500 images mounted at once in a View took about 20 ms longer (0.04 ms an image; medians of 10 runs, 178 and 157 ms), and a FlatList of 500 the same within what the runs vary by. For an app on an Android emulator, checking a URL on 10.0.2.2 now asks 127.0.0.1, which is that address seen from the computer, and says so.
  
  With `fetch` in the SDK, the Response tab of a text body still arriving shows the parts that came so far again, as it did before parts moved to the Events tab.
- 03ff0ec: The SDK records bodies that stream, as they arrive. A server-sent event stream (`text/event-stream`, as AI APIs answer) and NDJSON are read as the app reads them: the app gets a Response of the SDK's over the real body, so the server sees backpressure, a cancel or an abort just as it would without Capybara, and each new part goes to Capybara, at most ten parts a second of 16 KiB each. A stream that stops before its end keeps what came and says why: cancelled, aborted or failed. Other text bodies that take longer than half a second are sent in parts too, rather than the whole text again each second, and one cut short by an abort keeps what came instead of nothing. `EventSource` connections are recorded with the events the app listens to and how often they connect again, and `navigator.sendBeacon` with what it sent and whether the browser queued it; a beacon, and a `fetch` with `keepalive`, are sent to Capybara at once, so they are recorded even as the page goes. A `fetch()` that fails and that the app does not catch reaches `unhandledrejection` again, as it does without the SDK. `network: { streams: false }`, `eventSource: false` and `beacon: false` turn each off.
  
  The server keeps WebSocket messages, parts of streams and EventSource events in a ring of their own, 3,000 events and 4 MiB per session, so a busy stream or socket no longer pushes logs and requests out. Clearing the Network tab keeps EventSources and responses still streaming, as it keeps sockets still open.

### Patch Changes

- Updated dependencies [41b8770]
- Updated dependencies [05eb86e]
- Updated dependencies [d056452]
- Updated dependencies [25378b0]
- Updated dependencies [d644beb]
- Updated dependencies [0b6e039]
- Updated dependencies [0e612cb]
- Updated dependencies [03ff0ec]
  - @capybara-devtools/protocol@0.10.0
  - @capybara-devtools/core@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies [2651a9e]
- Updated dependencies [55e1bd7]
  - @capybara-devtools/core@0.9.0
  - @capybara-devtools/protocol@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [51bf441]
  - @capybara-devtools/protocol@0.8.0
  - @capybara-devtools/core@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [d7c4f5b]
  - @capybara-devtools/protocol@0.7.0
  - @capybara-devtools/core@0.7.0

## 0.6.1

### Patch Changes

- @capybara-devtools/core@0.6.1
  - @capybara-devtools/protocol@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [44f046f]
  - @capybara-devtools/protocol@0.6.0
  - @capybara-devtools/core@0.6.0

## 0.5.1

### Patch Changes

- 86c0ffc: The Logs tab shows the other console methods the way browsers print them: entries logged inside `console.group()` are indented under the group's line, which opens and closes on a click (`console.groupCollapsed()` starts closed), `console.table()` shows a table, `console.trace()` the stack it was called from, and `console.count()`, `console.time()`/`timeLog()`/`timeEnd()` and a failed `console.assert()` the line the browser prints. This works through Metro too, where a trace starts at the app's call as LogBox shows it, without the console wrappers of React Native and React DevTools, and `capybara mcp` indents grouped entries. In React Native apps with the SDK, an unhandled promise rejection is now marked as one, as it already was through Metro.
- 97535b1: In the Network tab, **Headers & bodies** makes the filter match headers, bodies and WebSocket messages too, and **Pause** keeps the list still while new requests are counted for **Resume**. A response whose body is still arriving after half a second, such as a streamed AI answer or a long poll, shows its status and headers as `streaming` instead of staying pending; with `fetch`, its Response tab shows what has come so far. `get_network` in `capybara mcp` takes `inContent` for the same search. A search such as `/api/users` is now taken as text rather than as a regular expression with invalid flags.
- 2427732: A reused `XMLHttpRequest` is recorded right. When an app opened the same XHR again for the next request, the earlier request's listeners stayed on it, so the earlier request also got the later one's response. Each request now ends with its own result: one cut off by opening the XHR again while it was on its way shows as aborted, and one opened again from its `onload` is recorded before the `loadend` the browser still sends for it.
- 86c0ffc: `init({ state: { sanitizeEntry(data, { store, key }) } })` runs before the data of a TanStack Query or SWR entry leaves the app, as `sanitizeState` does for other stores, e.g. to blank out tokens.
- 86c0ffc: The State tab shows XState actors and MobX stores. `watchXState(actor)` records each transition with the event behind it, and the actor's state value, context and status. `watchMobX(store, mobx)` records each change as a diff with the action that made it; the mobx module is passed in, so the SDK does not depend on MobX. The setup guide adds these lines for apps that use XState or MobX.
- 0fbe91d: Stopping the SDK no longer removes what other tools installed after it. `stop()` put back the original `XMLHttpRequest` methods, `console` methods and AsyncStorage methods even when Sentry, Reactotron or LogBox had wrapped them since, which took their wrappers away too. It now puts back only what is still its own; a wrapper of the SDK's left under another one only passes calls on.
- Updated dependencies [ab2f49e]
- Updated dependencies [b08c751]
- Updated dependencies [86c0ffc]
- Updated dependencies [ea11af6]
- Updated dependencies [4c5dcdd]
- Updated dependencies [6eb376c]
- Updated dependencies [5394dda]
- Updated dependencies [1ec7ad5]
- Updated dependencies [97535b1]
- Updated dependencies [2427732]
- Updated dependencies [86c0ffc]
- Updated dependencies [39a9f21]
- Updated dependencies [86c0ffc]
- Updated dependencies [0fbe91d]
  - @capybara-devtools/protocol@0.5.1
  - @capybara-devtools/core@0.5.1

## 0.5.0

### Patch Changes

- 69ff11d: The Network tab's Fetch and XHR filters are one Fetch/XHR filter, as in Chrome's DevTools, and it includes requests whose kind is unknown. The Fetch filter showed nothing for most React Native apps: React Native's `fetch` runs on XHR, and through Metro, Expo Go reports every request without saying whether `fetch` or XHR made it. The Type column is more exact where that can be told: with the SDK in bare React Native, a `fetch` is recorded once, as fetch rather than XHR, and through Metro, React Native's own network reporting is told apart by the JavaScript stack it sends.
- Updated dependencies [69ff11d]
- Updated dependencies [b38c5a1]
  - @capybara-devtools/core@0.5.0
  - @capybara-devtools/protocol@0.5.0

## 0.4.0

### Patch Changes

- c1b095e: React Native apps on Expo Router 58 no longer show about 25 of Expo Router's and React Navigation's own contexts as the app's, in the State tab and in `get_state`. Capybara now knows Expo Router 58's providers, including its nameless `Stack`, React Navigation's named contexts and its theme, so with Expo Router's Stack, Tabs and NativeTabs only the app's own contexts are listed; the others are under **Show library contexts**.
- Updated dependencies [c1b095e]
  - @capybara-devtools/core@0.4.0
  - @capybara-devtools/protocol@0.4.0

## 0.3.1

### Patch Changes

- 432e433: `init()` now does nothing in a production build (`NODE_ENV=production` on the web, `__DEV__` false in React Native), even when the call is not wrapped in a dev check, so a forgotten check no longer runs the SDK for an app's users: no patched console or network, no connection attempts, no Redux DevTools stand-in. Pass `allowProduction: true` to run it in such a build on purpose, for example a staging build for testers. Keep the dev check anyway: on the web it also keeps the SDK out of the bundle.
- @capybara-devtools/core@0.3.1
  - @capybara-devtools/protocol@0.3.1

## 0.3.0

### Minor Changes

- 8c9ae31: Add a State tab for Redux, Zustand, TanStack Query, SWR and React Context, for apps with the web or React Native SDK. Redux, Zustand and Context stores show a timeline of changes with their diffs, and the current state; Redux stores and zustand's `devtools()` stores also name the action behind each change. TanStack Query and SWR show their entries by status, with their data and buttons to refetch, invalidate, reset, cancel or remove a query and to revalidate, clear or reset an SWR key. `init()` picks up Redux Toolkit's `configureStore()`, zustand stores made with `devtools()` and React Context providers on its own, as long as it runs before your store modules load. The rest take one line each: `watchZustand(store)`, `watchQueryClient(queryClient)`, `watchSWR(SWRConfig)`, or `swrMiddleware` for an `SWRConfig` with its own provider; `capybaraReduxEnhancer()` covers Redux stores the SDK cannot see. `init({ state: false })` turns state off. `capybara mcp` has three new read-only tools, `get_state`, `get_state_actions` and `get_queries`, and hides more credentials: keys named like `jwt`, `bearer` or `privateKey`, and JWTs, bearer tokens and Stripe, GitHub, Slack and AWS keys in the keys and errors of queries and SWR entries. Update the CLI or the desktop app together with the SDK: an older one keeps state events in the same history as logs, which can push logs out.

### Patch Changes

- Updated dependencies [8c9ae31]
  - @capybara-devtools/protocol@0.3.0
  - @capybara-devtools/core@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @capybara-devtools/core@0.2.1
  - @capybara-devtools/protocol@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [4e64ddc]
  - @capybara-devtools/protocol@0.2.0
  - @capybara-devtools/core@0.2.0
