# capybara-devtools

## 0.12.0

### Minor Changes

- 3188d8f: The Performance tab reads Vue, Svelte and Angular. In a development build an interaction names your component and handler with their line in your source files, as it does for React, and Vue and Angular give render times by component. What reads them loads only on a page that shows one of them.
  
  Web workers are recorded. Call `initWorker()` from `@capybara-devtools/web/worker` at the top of the worker's file: its logs, errors, rejections, requests and WebSockets, and what it ran for 50 ms or more, are in the session of the page that made it, tagged with its name and on the page's clock. Logs and Network can show a worker alone, the Performance tab lists workers and draws what they did beside an interaction and in the Timeline, and `get_logs` and `get_network` take `worker`.
  
  A request's **Timing** says when the page's service worker answered it and how long that took to start, which used to read as waiting for the server.
- 98c9286: The tabs are linked. A log entry, a request, a WebSocket, a state change or an interaction has **Around**: what every tab recorded within 1, 2 or 10 seconds of it, oldest first, each with how long before or after it came. It tells the order, never a cause, and marks what ran during an interaction or a request. Each line leads to its entry in its own tab; **Back** or `Alt+←` returns to where you were. Tabs now keep their filter, scroll position and open entries while another is shown, and say so when a filter hides the entry a link led to. The Performance tab's Timeline has lanes for state changes and errors, and marks failed requests.
  
  `capybara mcp` gets `get_moment`, the same list around a log, request, state change, interaction or time.
  
  Performance entries now carry the page's own clock reading (`mono`), so they stay in place beside the logs after the computer slept, and an XHR says when its headers arrived (`headersAt`), as `fetch` does, so its answer is listed before the code it woke.
  
  Also fixed: a component opened from the Performance overview showed nothing when Renders was on Commits; times in the Performance tab were off after the computer slept; and Next.js 16.4's hot reload socket (`/_next/hmr`) was recorded as the app's own.
- 2a8e576: Requests can be mocked. **Mock** in a request's details starts a rule from the answer it got, or fails the next one, delays or blocks it in one step; the **Mocks** pane of the Network tab lists the app's rules, with an all-off switch. A rule answers without the server, changes the status, headers or body of the real answer, delays, fails or blocks, for as many requests as you say. Mocked requests are tagged, and a chip at the top of every tab says while rules are on.
  
  Rules belong to the app and go on through reloads, from the page's first request. The SDKs apply them to `fetch` and XHR, in React Native too; a page read through Chrome has them applied to everything it loads. Only the computer Capybara runs on can set them, and a page drops them within 5 seconds of Capybara stopping. What a page loads at once grows by 2.7 KB (brotli); what answers requests is a chunk of its own, loaded once there is a rule. `init({ network: { mock: false } })` leaves it out, and a production build has it only with `mock: true`.
  
  `capybara mcp` gets `mock_request`, `remove_mock` and `list_mocks`. A rule an assistant sets is for one request unless it asks for more.
- 86c3fd3: See what the server did to answer a request. `@capybara-devtools/node`, a new package, records a Next.js server in development, and any server on Node's `http`: the requests it is asked and those it makes, its logs and its errors, each with the request it was for.
  
  A request of a page then has a **Server** tab: the page, route handler or server action that answered it, how much of the wait was the server's, and each log and request it made meanwhile, what Next.js's data cache answered included. **Around** has the server's lines in their place, the Performance tab says what the server waited for before the first byte, and each line leads to the server's own session and back. Errors and logs point at your source files.
  
  In Next.js, add `instrumentation.ts`; any other server starts with `node --import @capybara-devtools/node/register`. A production build has none of it. The setup guide (`get_setup_guide`, `capybara setup-guide`) covers the server too.
  
  `capybara mcp`: `get_request`, `get_moment` and `get_performance` tell the server's part, and `list_sessions` which server serves which page.
  
  Logs of server components, which React repeats in the browser, no longer carry React's badge as text; they are marked as the server's.
- 0d380d0: The Performance tab works for React Native and Flutter apps.
  
  **React Native**, with the SDK or through Metro without it: how long presses take, from the touch to the views being mounted, with the handler behind each and its line; what kept the JavaScript thread for more than 50 ms; marks and measures; memory while you watch. With the SDK also how the app started, and React render times with why each component rendered. Through Metro's debugger it records CPU profiles and heap snapshots, read in Capybara as a page's are.
  
  **Flutter**, through the Dart VM service or with `capybara_devtools` 0.1.1: each frame that took longer than your display gives one, with its build and raster times, the frame rate while the app moves, memory, and CPU profiles with your functions at their line in `lib/`.
  
  `capybara mcp`: `get_performance` and `record_performance` read and record apps too, and `get_heap_summary` reads the heap of a React Native app.
  
  An XHR in React Native shows its steps in the Network tab, where React Native times them (checked with 0.86).
- 27bd147: Record a page read through Chrome, and read the recording in Capybara. The new **Recordings** view of the Performance tab takes a trace, a CPU profile, coverage or a heap snapshot, from a reload or while you use the page, in Chrome on this computer, in Chrome on Android and in WebViews.
  
  A trace shows what the main thread did, its long tasks with the function behind each and its line in your source, pictures of the page, and every call over time. Coverage says how much of each source file and package was used. Two heap snapshots compare: which classes grew, how many objects are new, and what still holds them. A slow interaction draws its calls over time too.
  
  Recordings are files only you can read, kept until Capybara closes; download one to keep it.
  
  `capybara mcp`: `record_performance` records a page and sums it up, `get_heap_summary` reads and compares heap snapshots, and `get_performance` has a `recordings` section.
  
  A page Capybara's Chrome came to while it was still loading is no longer read as one without the SDK, which listed it twice.

### Patch Changes

- 7716335: Fixed: a page with the SDK read through Chrome could lose a `fetch` or XHR request that began in the instant the two agreed on who records it.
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

- 0be15b8: Security updates. The desktop app moves to Electron 44.12.2, which stops trusting the compromised eMudhra intermediate certificates: the app checks for updates over HTTPS through Electron, and downloads them that way on Windows and Linux. Capybara's server moves to `ws` 8.23.2, so a client that floods it with pings can no longer exhaust its memory; the server listens on every network interface unless `--host` says otherwise. The MCP SDK moves to 1.32.2; its advisories concern HTTP transports, and Capybara's MCP server runs over stdio.
- @capybara-devtools/core@0.11.1
  - @capybara-devtools/protocol@0.11.1

## 0.11.0

### Minor Changes

- d133bb0: Logs and requests now carry where in the app's code they were made. The SDK takes the stack of each `console` call, `fetch`, XHR, WebSocket, EventSource and `sendBeacon`, sends each distinct one once (`code.site`), and names it by id from every event after. The server maps each new one through the dev server's source maps, Next.js's dev server or Metro, without holding the events back, and picks the first frame of the app's own: not the SDK's, a package's, or one the source map or Metro hides (`code.site.mapped`). React Native apps read through Metro, without the SDK, get them from the stacks Metro's debugger sends.
  
  How the stack is taken depends on the engine: V8 takes 10 frames below the SDK's for a log and 16 for a request, whatever limit the page set (Next.js dev sets 50); Safari keeps its own; Hermes keys a log by its first 10 frames, for about a third of what reading its whole stack costs. At most 1,000 logs a second are looked up; the rest are marked `siteSkipped`. A loop of 100,000 logs runs about 3 % slower for it in Chrome, and no measurably slower in Safari; a `fetch` call takes under 5 µs longer in Chrome.
  
  `init({ callSites: false })` turns call sites off, `logs: { callSites: false }` and `network: { callSites: false }` for logs or requests alone, and `callSites: { ignore: ['src/logger.ts'] }` skips the frames of an app's own log wrapper, so the line that called it is shown.
  
  In the viewer, each log line ends with the file and line that logged it, as Chrome's console shows it; for a page served from this computer, a click opens it in the editor. An opened line shows Called from: the calls that led there, the app's frames open and each package's run folded into one line. The stack of an error in a log is drawn the same way, its frames opening in the editor, instead of as text. Requests, WebSockets and streams get an Initiator tab. The filter finds logs by the file or function they came from. Through MCP, `get_logs` ends each line with where it was logged, and `get_request`, `get_websocket` and `get_stream` say what called them.
- 6816d27: Capybara reads pages that run without the SDK through a Chrome of its own. `capybara --chrome http://localhost:5173`, or **Open in Chrome…** in the top bar, opens the page in a Chrome window with a profile of Capybara's, which leaves your own Chrome, its tabs and its logins alone. Each page load of a tab on this computer's dev servers becomes a session named `Chrome 158 · no SDK`, with its logs, uncaught errors, requests and Web Vitals, measured as the SDK measures them; a page that runs the SDK keeps its own session. The app menu tells what Chrome reads, reads another of its tabs, and closes it, and `reload_app` reloads such a page. `capybara --chrome <url>` while a Capybara runs already asks that one to open the page. Chrome stays open when Capybara moves to the background and closes when it quits.
  
  Through Chrome, a page's Network tab shows everything the browser loads, documents, scripts, style sheets, images and fonts too, with chips by kind and the dev server's modules left out unless you ask. Each request shows the headers that went over the wire, the cookies the browser sent or held back and why, the `Set-Cookie` it stored or refused, every hop of a redirect, and the CORS preflight before it; a request CORS blocked says why, and what the server answered. The Logs tab adds what the browser itself reports, such as a request CORS blocked or a failed load, each linked to its request. `capybara mcp` reads all of it, with cookie values hidden unless it runs with `--show-secrets`.
  
  A page that runs the SDK and is read through Chrome too keeps its own session, where its fetch and XHR requests now come from Chrome, with the same detail: the SDK leaves them to Chrome while Capybara reads the page, applies its `ignoreUrls`, `redactHeaders` and `maxBodySize` there, and records them itself again within 15 s of Capybara no longer reading it. An older SDK keeps recording them itself, Chrome adds what that version does not record, and the session says what a newer SDK adds. Its Storage tab lists every cookie of the page through Chrome, HttpOnly ones too, with domain, expiry and flags; a cookie's value and attributes can be changed there from the computer Capybara runs on, and **Clear all** removes the page's own cookies, never the profile's. A page without the SDK gets the whole Storage tab: Local and Session Storage, cookies, IndexedDB, Cache Storage and service workers, read in a world of their own in the page and shown again as the page writes them.
  
  A page read through Chrome can be slowed down from the computer Capybara runs on, as a slower phone or connection would run it, with **Slow down** in its Performance tab: its CPU 2× to 20× slower, its network to DevTools' Fast 4G, Slow 4G or 3G, or offline, its cache disabled. It takes effect in the page and in every frame and worker of it, service workers included, leaves the page's connection to Capybara alone, and stays through reloads until it is turned off, with a chip in the top bar and a line in the terminal while it is on. Chrome can also draw paint flashing, layout shift regions and a frame rate meter over the page. What was measured under a slowdown is marked with it and compares with a baseline only when measured the same way, and the requests the throttling slowed say so. The Performance monitor of such a page reads Chrome's own CPU, JS heap, DOM nodes and layouts per second. `capybara mcp` has `set_performance_conditions` for it, left out with `--read-only`.
  
  `--chrome-endpoint http://127.0.0.1:9222` also reads a browser started with `--remote-debugging-port`, and `--chrome-android [serial]`, or **Read Chrome or a WebView on an Android device…**, reads Chrome and the debuggable WebViews of an Android device through adb. `--no-chrome` turns it all off; in the desktop app, Settings › Read Pages in Chrome. Only the computer Capybara runs on sees and uses its Chrome, also with `--remote-ui`. Pages can tell the browser is driven (`navigator.webdriver`), so some sign-in pages may refuse it.
- 12384cb: The Storage tab reads a page's IndexedDB, Cache Storage and service workers through the web SDK, in any browser, on a phone or in a WebView. Each object store is listed under its database, 100 records at a time with the store's total and **Load more**. Keys keep their type (a number, a date, a key of two fields), and a value JSON keeps unchanged is edited as JSON, while one holding a Date, a Map or a Blob is shown as such and not edited. Each read or write opens the database and closes it at once, so the app's own upgrades are never held back, and no database is created; one the app is upgrading is given up after 2 s. **Delete database** and **Delete cache** delete a whole store after asking. A cache lists its responses by method and URL with their status and type, and shows a response's headers and body (JSON as a tree, other text up to 128 KiB, anything else by its type and size); a response can be removed and a service worker unregistered.
  
  The readers load the first time the Storage tab lists the stores, in a chunk of their own, so a page loads about 0.6 KB more (brotli) for all this. `init({ storage: { indexedDB: false, cacheStorage: false, serviceWorkers: false } })` leaves them out, and `indexedDB: { names }` names the databases of a browser that cannot list them. Through MCP, `get_storage` lists the stores by group and reads a big one a page at a time (`after`); `set_storage` will not write over a value JSON would change, and `remove_storage` removes a cached response or unregisters a service worker.

### Patch Changes

- cc31e3e: Open in editor finds the files of a Next.js app inside a monorepo. Turbopack names them from the root of the workspace, above the app, while Next.js opens files from the app's folder, so the Performance tab's links found nothing there; Capybara now tries the name from each folder up, and remembers the one that worked.
- Updated dependencies [d133bb0]
- Updated dependencies [6816d27]
- Updated dependencies [12384cb]
  - @capybara-devtools/protocol@0.11.0
  - @capybara-devtools/core@0.11.0

## 0.10.0

### Minor Changes

- 41b8770: `diagnose_request` takes a `url` instead of a request id: Capybara asks for that URL from your computer, without the app's headers or cookies, follows its redirects and tells what the server answers, its status, its main headers and how a text body starts, which is often where a CDN says why it refused. It is meant for what no inspector records, as the images React Native's `<Image>` loads in native code; `get_network` and the empty Network tab of a React Native app now say those images are not recorded, rather than list nothing. Only the computer Capybara runs on can ask for a URL. Read through Metro without the SDK, an Expo app's requests whose response is an image are typed `image`.
- 05eb86e: **Clear** in the Logs and Network tabs now clears only that tab: logs stay when you clear the requests, and the other way round, as the State and Performance tabs already did. To clear everything recorded for an app at once, use **Clear everything recorded for …** in the app menu. WebSocket connections still open stay through either, without their messages, so the next messages they get are still recorded; this now holds for every viewer and for `capybara mcp`, not only the UI that cleared.
  
  A web page, or a React Native app, that runs the SDK can be reloaded from Capybara: **Reload page** in the Performance tab, beside Set baseline, and the `reload_app` tool for AI assistants, which waits for the page to connect again and reads the new session from then on. With it, an assistant can take a baseline, change the code, reload and compare the Web Vitals without anyone pressing a key. `clear_session` takes `logs` and `network` as scopes, and refuses them, clearing nothing, on a Capybara too old to clear them on their own.
- d056452: Stores that report through the Redux DevTools extension's `connect()` no longer all show under Zustand. The SDK tells which library connected from where the call came: zustand's `devtools()` stores stay under Zustand, Valtio's `devtools()` show under Valtio, jotai-devtools' `useAtomDevtools` and `useAtomsDevtools` under Jotai, and those of other libraries, or of the app itself, under Other stores. Store ids follow the group (`valtio:1`, `jotai:1`, `devtools:1`). On React Native, whose stack traces name only the bundle, zustand and jotai-devtools are told by the names of their functions, and a store whose library cannot be told stays under Zustand, as before.
- 25378b0: Requests to a GraphQL or JSON-RPC API say which operation they run. In the Network tab, `POST /graphql` reads `/graphql query GetUser`, a batch names each of its operations (`query GetCart, mutation AddItem`), and a JSON-RPC call shows its method, such as `tools/call` for an MCP server. The names are read from the request as it was sent (its `operationName`, its query, a persisted query's hash, a GET's query string, an upload's `operations`), so they work with any client and with requests recorded before the update, and the filter matches them. An answer that holds GraphQL `errors` or a JSON-RPC `error` under status 200 no longer passes for a success: its status turns amber, the row says how many errors it holds, the **Failed** filter includes it, and the Response tab lists the errors above the body. The Request tab of a GraphQL request shows the query and its variables apart, and the Headers tab of any request with a query string lists its parameters, decoded. Messages of a GraphQL WebSocket (`graphql-transport-ws`, `graphql-ws`) start with their type, operation and id, such as `subscribe OnMessage #1` and `next #1`, so the messages of one subscription can be filtered. For AI assistants, `get_network` shows the operation in brackets, matches it with `url` and counts these answers under `errors`; `get_request` prints the operation and its errors; `get_websocket` labels the messages of GraphQL sockets.
- cb246ee: Each Web Vital in the Performance tab has an (i) beside its name, on its card and where the card is explained: it says what LCP, INP, CLS, FCP or TTFB measures and how Google rates it, as `Good: 2.5 s or less · Poor: over 4 s`, for whoever forgot. The note shows while the pointer is on the (i), and stays once the (i) is pressed, until Escape or a press elsewhere. The overview now writes `1 commit` and `1 dev-server module hidden` in the singular.
- d644beb: The React Native SDK records the images `<Image>` fails to load, which React Native fetches in native code that no inspector sees. Each shows in the Network tab as an `image` row with its status, as 403 or 404, or the native error, on iOS with the response headers, and as a warning in the Logs tab. **Find out why** on that row, and `diagnose_request` with its id, ask for the image's URL from your computer and show what the server answers. Images that load are not recorded unless `init()` has `network: { images: 'all' }`, since a list of pictures would fill the history logs and requests share; `images: false` turns the watcher off. It puts a component of its own in place of `react-native`'s `Image` export, which calls the app's handlers too and calls React Native's own `Image` within itself, so an image is no component more for React to render; `ImageBackground`, `Animated.Image`, `expo-image` and `react-native-fast-image` are not watched. `@capybara-devtools/react-native` now lists `react` as a peer dependency, which every React Native app has. Checked with Expo Go 57 (React Native 0.86) on an iOS simulator and an Android emulator, and with Expo Go 58 (React Native 0.88) on a Pixel 7: the failed images showed with their status, and the app's own handlers still ran. What watching costs showed only on the phone, in a development build: 500 images mounted at once in a View took about 20 ms longer (0.04 ms an image; medians of 10 runs, 178 and 157 ms), and a FlatList of 500 the same within what the runs vary by. For an app on an Android emulator, checking a URL on 10.0.2.2 now asks 127.0.0.1, which is that address seen from the computer, and says so.
  
  With `fetch` in the SDK, the Response tab of a text body still arriving shows the parts that came so far again, as it did before parts moved to the Events tab.
- 0b6e039: The Performance tab says why React rendered a component again. For up to 50 updates of each component in a commit, the web SDK compares it with its render before: the same props (a component above it rendered), props that changed and how (a new function, a new object, new child elements, a new value), its own state or a store it reads, or a context it reads. The Renders view shows the main reason beside each component, as `parent rendered` or `onSelect: new function`, and a component's detail shows how often each reason came up and which props changed. The advice for a component that renders many times in one interaction now follows from what happened: wrap it in memo when its props were the same, make functions and objects once when they were new each time, pass each row only what it shows when a value really changed, select less from a store, or split a context; a component that mounted that many times is told to render fewer rows instead, as memo cannot help a mount. `get_performance` says the same. Props are compared by identity, never read, so a tracking proxy such as a Valtio snapshot sees nothing of it. Checked with React 18 and 19 development builds. A component in `memo()` with a compare function is no longer counted twice.
- 0e612cb: The Network tab shows what a stream carried. A response whose body streamed opens on a new **Events** tab: each server-sent event, NDJSON line or part of text, with the time since the request started and its label (the event's name, or the type its JSON gives), a filter, a chip for each label, and how the stream went: how many events, when the first came, the longest wait, the last event id, and how it ended when it was cut short. For an AI answer streamed by the Anthropic Messages API, the AI SDK or OpenAI (Chat Completions, Responses), the Response tab puts the answer together from its text deltas. EventSources and beacons get rows of their own: an EventSource shows its events and how often it connected again; a beacon shows `sent`, or `refused` when the browser would not queue it, and has no response. A **Streams** filter keeps streamed responses and EventSources, and searching headers and bodies searches their events too. For AI assistants, `get_network` says how many events a stream carried and how it ended, and lists streams with `type: 'stream'`; `get_request` sums a stream up with its last 20 events and the answer put together; the new `get_stream` reads a stream's events, by label or text.
- 03ff0ec: The SDK records bodies that stream, as they arrive. A server-sent event stream (`text/event-stream`, as AI APIs answer) and NDJSON are read as the app reads them: the app gets a Response of the SDK's over the real body, so the server sees backpressure, a cancel or an abort just as it would without Capybara, and each new part goes to Capybara, at most ten parts a second of 16 KiB each. A stream that stops before its end keeps what came and says why: cancelled, aborted or failed. Other text bodies that take longer than half a second are sent in parts too, rather than the whole text again each second, and one cut short by an abort keeps what came instead of nothing. `EventSource` connections are recorded with the events the app listens to and how often they connect again, and `navigator.sendBeacon` with what it sent and whether the browser queued it; a beacon, and a `fetch` with `keepalive`, are sent to Capybara at once, so they are recorded even as the page goes. A `fetch()` that fails and that the app does not catch reaches `unhandledrejection` again, as it does without the SDK. `network: { streams: false }`, `eventSource: false` and `beacon: false` turn each off.
  
  The server keeps WebSocket messages, parts of streams and EventSource events in a ring of their own, 3,000 events and 4 MiB per session, so a busy stream or socket no longer pushes logs and requests out. Clearing the Network tab keeps EventSources and responses still streaming, as it keeps sockets still open.
- f7ed921: A Vite plugin sets up Capybara in one line: `import capybara from '@capybara-devtools/web/vite'`, then `plugins: [react(), capybara({ appName: 'My app' })]`. While the dev server runs, it puts `init()` in the page before the app's own scripts, so logs, requests and stores made while the app loads are all recorded and no file has to be imported first; it sends `Document-Policy: js-profiling`, so Chrome samples which functions ran in a slow interaction; and `vite build` leaves the SDK out. Options: `appName`, `port`, `host`, `enabled`, other plain options of `init()` as `init`, a file of the project that calls `init()` itself as `setup` (for options that are functions, such as `sanitizeState`), `profile: false` to leave the header out, `build: true` to keep the SDK in `vite build` and `vite preview` to measure a production build, and `entry` for frameworks that render pages on a server and serve no index.html. The setup guide (`capybara setup-guide`, `get_setup_guide`) now adds the plugin to Vite apps.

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

### Minor Changes

- 2651a9e: The **Performance** tab now says what to fix, which functions took the time, and how the page loaded, step by step.
  
  - **What to fix**: the overview lists what to change, the most at stake first: the Web Vital that is poor before the one that needs improvement, and each by what it costs against that metric's threshold. Each says why, what to do, and where: the element (**Highlight in page**), the line of your code, and the entries it was worked out from. It covers a slow server, an LCP image found late, lazy-loaded, not asked for first, a CSS background or much larger than shown, files that block the first paint, the phase that makes an interaction slow and the script or component behind it, layout forced in the middle of a script, long tasks before the LCP, heavy code from other sites, needless React renders, what likely moved the page in a layout shift (a component that appeared, an image or iframe with no size, a web font that just arrived, an animation of a layout property), images larger than shown or loaded with the first screen though far below it, text hidden while web fonts load, a page with so many elements that laying it out is slow, a missing viewport tag on a touch screen, a page the back/forward cache cannot keep and why, late connections, HTTP/1.1, text sent uncompressed, requests made twice and the page's weight. On a development build the rules whose numbers would describe the dev server are left out, and the rest say what to keep in mind. After a baseline, what is gone is listed as fixed once the Web Vital it is about was measured again. **Check the page again** reads the page once more after a change.
  - **Which functions ran**: where the dev server sends `Document-Policy: js-profiling`, the page samples its JavaScript every 10 ms (Chrome, Edge, Android WebView), and a slow interaction or long frame lists the functions that took its time, with the file and line of your own (**Open in editor**), a package's under its name, and the call tree, by phase. Without the header the details show the line to add to Vite's or Next.js's config. In a production build with source maps, functions get their own names back, and one the minifier put into its caller says so.
  - **Timeline**: the page load and what ran after it on one axis: the navigation's steps, resources by kind, long frames, interactions, layout shifts and React commits, with the first paint, the LCP and route changes marked; drag to zoom, click a box for its details.
  - A layout shift's details name its **likely cause**, and a run of shifts that an animation makes frame after frame is one entry. The LCP's explanation says what the element was: lazy-loaded, its priority, its file's size and the size it is shown at.
  - A baseline knows an interaction was done again even when the fix made it quicker than the 16 ms the browser times, so the INP and CLS cards no longer wait for it.
  
  AI assistants get the same from `get_performance`: `insights` (what to fix, with ids a baseline knows again) and `timeline` sections, "What to fix first" in the summary, the functions of each slow interaction and long frame, and the likely cause of each layout shift. `set_performance_baseline` says how many things there are to fix.
  
  The SDK reads a few facts from the page while it loads and when it moves (a millisecond or two), samples call stacks only where the header allows it and only while Capybara is connected and the page is in view, and grows by about 4 KB (brotli).
  
  For those who read the protocol: apps send `perf.profile` (sampled call stacks of slow moments, which the server keeps apart by their size), `perf.page` (what the page is made of, kept per navigation through a clear) and `perf.presses` (every press, however quick); `perf.env` says whether the page samples call stacks; LCP's attribution has the element's facts, a layout shift its likely causes and the shifts it stands for, a navigation why it was not restored from the back/forward cache, a resource its content encoding; the `performance` plugin takes `inspect` and `profile` commands; and `locate` names a production bundle's functions from the sources in its source maps.
- 55e1bd7: A **Performance** tab (key 5) says what makes a web page slow. With the web SDK it shows each page load's Web Vitals (LCP, INP, CLS, FCP, TTFB), and each route's where Chrome reports soft navigations, rated against Google's thresholds and each with what caused it: click one for its parts and what to do about the largest. The Web Vitals are measured in the page by Google's `web-vitals` library, the way Chrome measures them; interactions, frames, shifts and resources are the browser's own performance entries, and render times are React's. Next to them are the page's slowest interactions, longest frames, React renders, resources and layout shifts, and each has a list of its own with details:
  
  - **Interactions**: every click, tap or key press of 16 ms or more, split into input delay, processing and presentation. The details say in a sentence what took the time, and show the long frame, its scripts and React's render on one time axis, with the handler that ran and the components that rendered. An interaction is named by the control that was pressed, a field by its label and never by what was typed into it, and it keeps its name when the press takes it off the page.
  - **Where it is in your code**: with a development build of React, an interaction is named by your own component, not the UI library's inside it, with the file and line where you gave the control its handler, or where you use it when the handler is the library's. The image behind LCP and the elements that shifted say which of your components renders them. **Open in editor** opens that line through the dev server of Vite or Next.js.
  - **Set baseline** keeps what the page measures now. After you change the code and do the same again, each interaction says how much faster or slower it is, phase by phase. The Web Vitals say so after a reload, each once comparing it is fair: INP once its slowest interaction was done again, CLS once the page has had as long to shift. Until then the card says what has to happen first.
  - **Long frames** with the scripts the browser called into, mapped to the line in your source files through the dev server's source maps; **layout shifts** with the elements that moved and how far; a **waterfall** of what the page loaded, the dev server's own modules hidden until you ask for them; `performance.mark()` and `measure()`; and **React render times** by commit and by component, from React's development build.
  - A monitor of the JS heap, DOM nodes and frame rate, sampled only while the overview is open, and **Highlight in page**, which outlines an element in the page for a moment.
  
  The tab says when the numbers come from a development build, which run higher than production, and how to measure a production build: `allowProduction: true`, then `vite build && vite preview` or `next build && next start`. A production build has minified names, so Capybara leaves out component and handler names a minifier made, and maps scripts back to your source files when the build serves source maps (`vite build --sourcemap`). **Clear** empties the lists to measure again after a change; each page load's Web Vitals stay until it reloads.
  
  In the Network tab, a request's details get a **Timing** tab: queueing, DNS, connecting, waiting for the server and download on the request's own axis, what took most of the time, and the server's `Server-Timing`.
  
  AI assistants read the same through `get_performance` of `capybara mcp`: a summary, or one of `vitals`, `interactions`, `frames`, `shifts`, `resources`, `timings`, `renders` and `samples`, with `search`. `set_performance_baseline` takes a baseline before a fix, and `get_performance` then says what changed. `clear_session` takes `scope: "perf"`.
  
  A page on a phone or inside a mobile app's WebView is measured the same way, on the phone itself: the SDK looks for Capybara at the host the page was loaded from, so a page opened from this computer's dev server (`http://10.0.2.2:5173` in an Android emulator, `localhost` in an iOS simulator, this computer's address on Wi-Fi) needs no configuration. Source files and **Open in editor** work for it as well, and the app menu says where it runs (*Android WebView 155*, *Safari 27 on iPhone*).
  
  `init({ performance: false })` turns the measuring off. It adds about 13 KB (brotli) to a bundle with the SDK, under half of it the `web-vitals` library, which `@capybara-devtools/web` now depends on. Chrome and Edge report everything; Safari and Firefox report no layout shifts or long frames. A page that loaded out of view (a tab behind another, a window fully covered) has no LCP and no FCP, as browsers time no paint for it, and the cards say so. React Native and Flutter apps are not measured yet.
  
  For those who read the protocol: apps send `perf.*` events and `network.timing`, the server keeps `perf.*` apart from logs and requests (3,000 a session, with each page load's Web Vitals kept through a clear), viewers can ask it to map script positions to source files (`locate`), to open one in the editor (`edit`, for viewers on the same computer), to keep a baseline per app (`baseline`) and to clear only performance entries (`clear` with `scope: "perf"`), and `createServer`'s `join()` lets a bridge in the same process add events to an app's session.

### Patch Changes

- Updated dependencies [2651a9e]
- Updated dependencies [55e1bd7]
  - @capybara-devtools/core@0.9.0
  - @capybara-devtools/protocol@0.9.0

## 0.8.0

### Minor Changes

- 51bf441: `npx capybara-devtools --background` gives the terminal back once Capybara runs, instead of keeping it until Ctrl+C. Capybara keeps running, also after the terminal closes, until `npx capybara-devtools stop`. Its banner says so and names the log file that takes what it prints from then on, such as a device that was turned away or what `CAPYBARA_DEBUG=1` prints. When it cannot start, as when another program holds the port, the command says why and fails, as it does without `--background`, and Ctrl+C while it starts stops it. The setup guide and `capybara mcp` now tell AI assistants to start Capybara this way, so that their shell does not wait on it.
  
  Started without it, Capybara now moves to the background when you press **b** in its terminal. A process cannot give the terminal back and go on, so a new Capybara starts in the background, on the same port and with the same options, and takes over the sessions this one recorded; apps and the UI reconnect on their own. The port is let go only once the sessions are across, for a few milliseconds, so that the desktop app, which takes the port as soon as it is free, does not take it in between. An app with the SDK carries on in its session and sends what it logged in between; an app read through Metro or the Dart VM service shows up as a new session, as after a reload, and its old session keeps what was recorded. The key is read only while Capybara has the terminal, so a Capybara started with `&` is not stopped by the shell. In the terminal, Ctrl+C still stops Capybara, and Enter still leaves an empty line. `createServer` takes the sessions of another server (`sessions`, from its `recorded()`).
  
  Run while a Capybara already has the port, the CLI still opens that one's UI and exits, and now says more about it: that it runs in the background, with its log, which version it is when that is not this one's, as when an older Capybara was left running, and that the desktop app is quit from its menu. Viewers on this computer learn where a server in the background writes its output from `ServerInfo.log`.

### Patch Changes

- Updated dependencies [51bf441]
  - @capybara-devtools/protocol@0.8.0
  - @capybara-devtools/core@0.8.0

## 0.7.0

### Minor Changes

- d7c4f5b: `npx capybara-devtools stop` stops the Capybara server running on this computer, as Ctrl+C in its terminal would, including one an AI assistant started in the background, which has no terminal to press Ctrl+C in. `--port` (or `$CAPYBARA_PORT`) and `--host` pick the server, and the CLI prints the command with them when it starts, and when it finds Capybara already running. The desktop app is not stopped this way: quit it from its menu. Servers from earlier versions cannot be asked to stop, so for those the command says how else to stop them.

### Patch Changes

- Updated dependencies [d7c4f5b]
  - @capybara-devtools/protocol@0.7.0
  - @capybara-devtools/core@0.7.0

## 0.6.1

### Patch Changes

- b8d76cc: A Flutter app read through the Dart VM service no longer leaves a second session that shows as connected when it hot restarts while Capybara is still setting it up. That session got nothing more and stayed until Capybara quit.
- A Flutter app that hot restarts just as Capybara attaches to it now shows up at once, instead of after its next hot restart, and Capybara no longer keeps asking every 3 seconds for the isolate that the restart ended.
- @capybara-devtools/core@0.6.1
  - @capybara-devtools/protocol@0.6.1

## 0.6.0

### Minor Changes

- 44f046f: Flutter apps show up without a package. Capybara reads apps that `flutter run` or an IDE started in debug mode through the Dart VM service, as Flutter DevTools does: `print`, `debugPrint` and `developer.log` output (with what was logged before Capybara attached), Flutter errors with their stack, and HTTP requests with their bodies, from `package:http`, dio, `HttpClient`, `Image.network`, cupertino_http and cronet_http. It finds them on its own; one it did not find can be given by the address `flutter run` prints, with `--flutter-vm-service <address>` or in the UI (**Connect a Flutter app…** in the top bar or the app menu, and the Flutter tab of the start page, which now has a tab per platform), and `--no-flutter` (or Settings in the desktop app) turns it off. Dart stacks show the app's own frames, with Flutter's and the Dart SDK's folded into a line per package. It only reads, and switches on dart:io's HTTP profiling, which it switches off again when done. `capybara setup-guide` and the MCP server's `get_setup_guide` recognise Flutter apps by their pubspec.yaml, and `get_logs` lists the app's own frames of a Dart stack first.
  
  The Capybara package for Flutter, `capybara_devtools` on pub.dev with `capybara_devtools_riverpod` and `capybara_devtools_bloc`, adds storage, state and WebSocket messages, and Capybara speaks to it: the State tab groups Riverpod, Bloc and watched notifiers, a store can be marked secret (secure storage), whose values `capybara mcp` hides, the State and Storage tabs show Dart code for apps with the package, the update notice says `flutter pub add`, `setup-guide` lists the package's steps from the app's dependencies, and an app running the package that cannot reach Capybara, as an iPhone, is told its address through the VM service.

### Patch Changes

- Updated dependencies [44f046f]
  - @capybara-devtools/protocol@0.6.0
  - @capybara-devtools/core@0.6.0

## 0.5.1

### Patch Changes

- ab2f49e: Apps connect from any device on the network, so any device there can also send made-up logs and requests, and a look-alike of your app that connected last was what `capybara mcp` read by default. Now the app menu and `list_sessions` show the address of each app that connects from another device, the UI and the MCP tools read an app on this computer unless you pick another (a reload no longer follows the app on screen to another device), every tool's answer about such an app says where it connects from, and the assistant is told to treat what apps send as data, never as instructions.
- b08c751: `CAPYBARA_DEBUG=1` makes the CLI print what goes wrong while it reads React Native apps through Metro, which it otherwise gets past quietly: when it attaches to an app or leaves it to its SDK, a CDP domain the runtime does not support, logged values or response bodies it could not read, a lost connection. Limits the SDK, the Metro bridge and the server must agree on, such as the 128 KB body cap and the 10 s command timeout, now come from one place in the protocol package.
- a14f76e: `npx capybara-devtools` started while Capybara already runs on the port, such as the desktop app, opens that one's UI and exits, instead of failing with "Port 7357 is already in use". Like the desktop app, it now also notices a program that holds the port on localhost only, which macOS would otherwise let it share while apps on this computer kept reaching that program. An empty `CAPYBARA_PORT` means the default port, as in the desktop app, not any free port; the CLI, `capybara mcp` and the desktop app read it, `CAPYBARA_REMOTE_UI` and `CAPYBARA_NO_UPDATE_CHECK` the same way.
- 86c0ffc: The Logs tab shows the other console methods the way browsers print them: entries logged inside `console.group()` are indented under the group's line, which opens and closes on a click (`console.groupCollapsed()` starts closed), `console.table()` shows a table, `console.trace()` the stack it was called from, and `console.count()`, `console.time()`/`timeLog()`/`timeEnd()` and a failed `console.assert()` the line the browser prints. This works through Metro too, where a trace starts at the app's call as LogBox shows it, without the console wrappers of React Native and React DevTools, and `capybara mcp` indents grouped entries. In React Native apps with the SDK, an unhandled promise rejection is now marked as one, as it already was through Metro.
- 2f8f79d: Copy cURL makes commands that send what the app sent. A HEAD request used `-X HEAD`, which leaves curl waiting for a body; it now uses `--head`. Form data was left out; its fields are now sent with `--form-string` and its files with `-F`, by file name from the current folder. When the command cannot send the body as the app did, because the SDK cut it or did not capture it as text, the toast says so.
- 7fdd79b: The desktop app has a **Settings** menu (in the Capybara menu on macOS, the File menu elsewhere): **Let Other Devices Open the UI**, which asks first and lets go of other devices again when turned off, reading React Native apps through Metro on or off, and the Metro ports to look on. It remembers them between launches. The server can now turn remote UI on and off while it runs (`setRemoteUi`), and a device that is turned away is told about the menu instead of `CAPYBARA_REMOTE_UI`.
- ea11af6: An error logged without a message, such as `new Error()`, now shows the top of its stack in the log list of `capybara mcp`, and copying it no longer writes its name twice.
- 6eb376c: What the CLI prints for you to act on also shows in a banner in the UI, and `capybara mcp` lists it with the apps: a device that was turned away, with how to let it in, and an app that can't be read through Metro, such as Expo Go on Android. The desktop app has no terminal, so it showed neither. The server sends them in `ServerInfo.hints`.
- 5394dda: `capybara mcp` reads busy sessions again. The server sent a session's whole history in one message, and past 100 MiB, about 800 responses of 128 KB, the MCP's connection closed and every tool failed; a few times that could not even be put in one string. The UI and `capybara mcp` now ask for the history in parts of about 4 MiB, while older viewers still get one message. When an app does not answer, `capybara mcp` now says so, instead of that Capybara did not answer: it waited exactly as long as the server, and gave up first.
- b057129: A large array or object in a JSON tree, such as a response body or a storage value, shows its first 100 children, with **Show 100 more** and **Show all** for the rest, instead of rendering thousands of rows at once. The line for items the SDK cut says that the app did not send them.
- ca5bbce: The UI works from the keyboard: `1` to `4` switch tabs, `/` or Cmd/Ctrl+F goes to the filter, the arrow keys, Page Up/Down, Home and End move through requests, logs, storage keys, state changes, cache entries, WebSocket messages and the app menu, and in JSON trees Right and Left open and close a branch, or move into it and back up to its parent. Lists, trees and resize handles also tell screen readers what they are.
- e287e47: Opening an entry in the Logs tab no longer scrolls it out of view. While the list followed the newest rows, opening an entry above them pushed its first line off the top; now opening it stops following (**Jump to latest** comes back), and the list scrolls only as far as the entry needs, never past its first line. The newest entry still opens at the bottom of a list that keeps following.
- 277e851: `capybara mcp` can change things when you ask the assistant to: `set_storage`, `remove_storage` and `clear_storage` edit one of the app's stores, `act_on_query` refetches, invalidates, resets, cancels or removes a TanStack Query query or revalidates, clears or resets an SWR key, and `clear_session` and `remove_session` clear what Capybara recorded. They are marked as tools that change things, so clients that ask before running such tools do; `capybara mcp --read-only` leaves them out.
- 1ec7ad5: When Capybara starts reading a React Native app through Metro after the app has started, the Network tab and `get_network` say that requests from before then are missing and that reloading the app records them from the start. Without the SDK they cannot be recovered: the engine keeps console logs for a debugger that attaches later, but not network requests.
- 1f6cbd9: Storage read through Metro can be edited too: in a React Native app without the SDK, the Storage tab (and `set_storage`, `remove_storage` and `clear_storage` in `capybara mcp`) sets, removes and clears keys of the AsyncStorage and MMKV instances Capybara found, through their own `setItem`/`removeItem`/`clear` and `set`/`remove`/`clearAll`. A value set in MMKV this way is saved as text. The SDK is still what makes the tab update as the app writes.
- efb14ef: On windows that are narrow and short, such as a phone or a small split window, the Storage and State tabs show their list of stores again. It was squeezed to nothing behind the table header, because the two rows below it took all the height. The list now keeps its height, up to 40% of the window, and the tab scrolls.
- 2e4cafc: In the Network tab, Copy cURL and the Copy button of a body or a WebSocket message work like the other copy buttons in the UI: a copy icon that turns into a check, and a tooltip.
- 97535b1: In the Network tab, **Headers & bodies** makes the filter match headers, bodies and WebSocket messages too, and **Pause** keeps the list still while new requests are counted for **Resume**. A response whose body is still arriving after half a second, such as a streamed AI answer or a long poll, shows its status and headers as `streaming` instead of staying pending; with `fetch`, its Response tab shows what has come so far. `get_network` in `capybara mcp` takes `inContent` for the same search. A search such as `/api/users` is now taken as text rather than as a regular expression with invalid flags.
- dfc1484: The CLI now asks for Node 22.12 or later, like the desktop app. Node 20 reached its end of life on 30 April 2026, and Capybara is only tested on Node 22 and 24.
- 5c83e2a: With `--remote-ui`, the CLI's banner says under the Network address that anyone on the network can open the UI and see everything apps send, tokens included. A browser that asks for Capybara by a name, such as this computer's `.local` name, gets a page saying to open it at localhost or an IP address instead of a bare "Forbidden host".
- 39a9f21: The UI and `capybara mcp` rebuild logs, requests, WebSockets and state stores from a session's events with the same code, now in the protocol package (`applySessionEvents`, `applyStateEvent`, `currentStores`), instead of two copies that had to follow each other. One difference this removes: `capybara mcp` now says why a WebSocket failed, such as "Closed with code 1006", as the UI does.
- 86c0ffc: The State tab shows XState actors and MobX stores. `watchXState(actor)` records each transition with the event behind it, and the actor's state value, context and status. `watchMobX(store, mobx)` records each change as a diff with the action that made it; the mobx module is passed in, so the SDK does not depend on MobX. The setup guide adds these lines for apps that use XState or MobX.
- a67bac0: The Storage tab keeps up with an app that writes all the time. It waited for 250 ms without a write before reading the storage again, so a persisted store written several times a second showed old values until the app stopped writing. It now reads again at most every 250 ms while the writes go on, shows a slow reply unless a newer one is already shown, and Refresh reads at once.
- 443545a: The UI says when something it asked for did not happen. Clear and Remove while the Capybara server is offline used to do nothing; a toast now says to try again once it reconnects. In the State tab, an app that did not list its stores or its queries and SWR keys, for example because it did not answer in time, now gets a message instead of an empty or out-of-date list, or a setup guide for stores it already has.
- 3a0dcdd: Stack traces from web apps point into their source files, as React Native stacks already did: the server maps the frames of logged errors, uncaught errors and `console.trace()` through the source maps the dev server serves with each script (checked with Vite and with Next.js on Turbopack). Only scripts of the page's own dev server on this computer are fetched, and maps on that same server.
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

### Minor Changes

- 1284b47: Errors from React Native apps show stacks into your source files (`App.tsx:48:52`) instead of the bundle (`index.bundle…:86171:28`), through Metro and with the SDK alike, in the UI and in `capybara mcp`. Capybara asks Metro for the mapping, as LogBox does, when the bundle came from Metro on the same computer; other stacks stay as they are.
- b38c5a1: The UI, and what apps send to it, are now only for the computer Capybara runs on. Until now anyone on the same network could open `http://<your IP>:7357` and read everything apps send, tokens and app state included, and send commands to the apps. Apps still connect from any device. To open the UI from another device, or to point `capybara mcp --host` at this computer, start the CLI with `--remote-ui` or set `CAPYBARA_REMOTE_UI=1`, which the desktop app reads too. The UI's device button shows the address to copy and a QR code to scan with a phone or tablet, or how to turn it on. The CLI's startup message says so too, as Vite does for `--host`; a device that is turned away gets a page that says how to let it in, the CLI prints its address once, and `capybara mcp --host` says Capybara refused it instead of that Capybara is not running. With `--host`, the CLI prints and opens the address it listens on instead of every LAN address, and the UI no longer offers phones an address they cannot reach.

### Patch Changes

- 7c8b307: On Linux, quitting the desktop app ends its AppImage again. The adb server it starts for `adb reverse` kept nine of the app's files open (app.asar, the .pak files), so the AppImage stayed mounted and running after the app quit. adb is now started without them; its server keeps running in the background, as it does for other Android tools.
- 69ff11d: The Network tab's Fetch and XHR filters are one Fetch/XHR filter, as in Chrome's DevTools, and it includes requests whose kind is unknown. The Fetch filter showed nothing for most React Native apps: React Native's `fetch` runs on XHR, and through Metro, Expo Go reports every request without saying whether `fetch` or XHR made it. The Type column is more exact where that can be told: with the SDK in bare React Native, a `fetch` is recorded once, as fetch rather than XHR, and through Metro, React Native's own network reporting is told apart by the JavaScript stack it sends.
- 91f6e20: On narrow windows and phones the top bar fits again: the app picker no longer covers the tabs, and the app, appearance and device menus are no longer cut off. Below 860 pixels the bar shows the logo without the name, below 720 the tabs get a row of their own, and below 480 the connection status is a dot whose label shows on hover.
- 462dfd5: More of the UI can be resized, so long URLs, keys and store names show in full: drag the line between the Path and Host columns in the Network tab, between the keys and values in the Storage tab, or beside the list of stores in the Storage and State tabs. Double-click a line to reset it; widths are remembered. The Type column fits `websocket` without cutting it.
- Updated dependencies [69ff11d]
- Updated dependencies [b38c5a1]
  - @capybara-devtools/core@0.5.0
  - @capybara-devtools/protocol@0.5.0

## 0.4.0

### Minor Changes

- ed21f46: `capybara mcp` can now set Capybara up in an app: ask the assistant to "set up Capybara in this project", or use the server's `setup` prompt (`/mcp__capybara__setup` in Claude Code). The new tool `get_setup_guide` reads the app's package.json and lockfile and says what to change in that app: the SDK to install with its package manager, the file that calls `init()` and where to import it (`instrumentation-client.ts` in Next.js 15.3 and later, an entry file of its own with Expo Router), and the line each state library needs. It changes no file and works before Capybara runs; at a monorepo's root it lists the apps. `capybara setup-guide [folder]` prints the same guide for assistants without the MCP server.

### Patch Changes

- Updated dependencies [c1b095e]
  - @capybara-devtools/core@0.4.0
  - @capybara-devtools/protocol@0.4.0

## 0.3.1

### Patch Changes

- @capybara-devtools/core@0.3.1
  - @capybara-devtools/protocol@0.3.1

## 0.3.0

### Minor Changes

- 8c9ae31: Add a State tab for Redux, Zustand, TanStack Query, SWR and React Context, for apps with the web or React Native SDK. Redux, Zustand and Context stores show a timeline of changes with their diffs, and the current state; Redux stores and zustand's `devtools()` stores also name the action behind each change. TanStack Query and SWR show their entries by status, with their data and buttons to refetch, invalidate, reset, cancel or remove a query and to revalidate, clear or reset an SWR key. `init()` picks up Redux Toolkit's `configureStore()`, zustand stores made with `devtools()` and React Context providers on its own, as long as it runs before your store modules load. The rest take one line each: `watchZustand(store)`, `watchQueryClient(queryClient)`, `watchSWR(SWRConfig)`, or `swrMiddleware` for an `SWRConfig` with its own provider; `capybaraReduxEnhancer()` covers Redux stores the SDK cannot see. `init({ state: false })` turns state off. `capybara mcp` has three new read-only tools, `get_state`, `get_state_actions` and `get_queries`, and hides more credentials: keys named like `jwt`, `bearer` or `privateKey`, and JWTs, bearer tokens and Stripe, GitHub, Slack and AWS keys in the keys and errors of queries and SWR entries. Update the CLI or the desktop app together with the SDK: an older one keeps state events in the same history as logs, which can push logs out.

### Patch Changes

- d3c4672: Expo Go on Android no longer shows up through Metro as an empty "Expo Go" session, which also duplicated apps that have the SDK and was the one picked by default. Its JavaScript engine cannot be debugged, so Capybara reads such apps only through the SDK, and the CLI says so once, suggesting the SDK or a development build. `adb reverse` is set up again when an Android device reconnects (`adb reconnect`, an emulator restart), so the SDK reaches Capybara over USB again. `capybara mcp` shows credential-named values that are empty (`null`, `undefined`, `false`, `''`) instead of hiding them, so a signed-out app reads differently from a signed-in one.
- Updated dependencies [8c9ae31]
  - @capybara-devtools/protocol@0.3.0
  - @capybara-devtools/core@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @capybara-devtools/core@0.2.1
  - @capybara-devtools/protocol@0.2.1

## 0.2.0

### Minor Changes

- 4e64ddc: Say when a newer Capybara is out. `npx capybara-devtools` prints a line when npm has a newer version, and the UI shows a notice with the install command when a connected app uses an older SDK. The desktop app asks before updating: the Windows installer and the AppImage download the update and restart into it, other builds open the release page. `--no-update-check` or `CAPYBARA_NO_UPDATE_CHECK=1` turns the checks off.

### Patch Changes

- Updated dependencies [4e64ddc]
  - @capybara-devtools/protocol@0.2.0
  - @capybara-devtools/core@0.2.0
