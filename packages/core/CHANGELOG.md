# @capybara-devtools/core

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
  - @capybara-devtools/protocol@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies [51bf441]
  - @capybara-devtools/protocol@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [d7c4f5b]
  - @capybara-devtools/protocol@0.7.0

## 0.6.1

### Patch Changes

- @capybara-devtools/protocol@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [44f046f]
  - @capybara-devtools/protocol@0.6.0

## 0.5.1

### Patch Changes

- b08c751: `CAPYBARA_DEBUG=1` makes the CLI print what goes wrong while it reads React Native apps through Metro, which it otherwise gets past quietly: when it attaches to an app or leaves it to its SDK, a CDP domain the runtime does not support, logged values or response bodies it could not read, a lost connection. Limits the SDK, the Metro bridge and the server must agree on, such as the 128 KB body cap and the 10 s command timeout, now come from one place in the protocol package.
- 86c0ffc: The Logs tab shows the other console methods the way browsers print them: entries logged inside `console.group()` are indented under the group's line, which opens and closes on a click (`console.groupCollapsed()` starts closed), `console.table()` shows a table, `console.trace()` the stack it was called from, and `console.count()`, `console.time()`/`timeLog()`/`timeEnd()` and a failed `console.assert()` the line the browser prints. This works through Metro too, where a trace starts at the app's call as LogBox shows it, without the console wrappers of React Native and React DevTools, and `capybara mcp` indents grouped entries. In React Native apps with the SDK, an unhandled promise rejection is now marked as one, as it already was through Metro.
- 4c5dcdd: Events from a web app whose tab is in the background reach Capybara right away. The SDK sent them on a 50 ms timer, which browsers run at most once a second in a hidden tab (Chrome once a minute after a while), so with the app in one tab and Capybara in another, logs, requests and storage changes came in bursts. While the page is hidden, the SDK now sends at the end of the task that recorded them.
- 97535b1: In the Network tab, **Headers & bodies** makes the filter match headers, bodies and WebSocket messages too, and **Pause** keeps the list still while new requests are counted for **Resume**. A response whose body is still arriving after half a second, such as a streamed AI answer or a long poll, shows its status and headers as `streaming` instead of staying pending; with `fetch`, its Response tab shows what has come so far. `get_network` in `capybara mcp` takes `inContent` for the same search. A search such as `/api/users` is now taken as text rather than as a regular expression with invalid flags.
- 2427732: A reused `XMLHttpRequest` is recorded right. When an app opened the same XHR again for the next request, the earlier request's listeners stayed on it, so the earlier request also got the later one's response. Each request now ends with its own result: one cut off by opening the XHR again while it was on its way shows as aborted, and one opened again from its `onload` is recorded before the `loadend` the browser still sends for it.
- 86c0ffc: `init({ state: { sanitizeEntry(data, { store, key }) } })` runs before the data of a TanStack Query or SWR entry leaves the app, as `sanitizeState` does for other stores, e.g. to blank out tokens.
- 86c0ffc: The State tab shows XState actors and MobX stores. `watchXState(actor)` records each transition with the event behind it, and the actor's state value, context and status. `watchMobX(store, mobx)` records each change as a diff with the action that made it; the mobx module is passed in, so the SDK does not depend on MobX. The setup guide adds these lines for apps that use XState or MobX.
- 0fbe91d: Stopping the SDK no longer removes what other tools installed after it. `stop()` put back the original `XMLHttpRequest` methods, `console` methods and AsyncStorage methods even when Sentry, Reactotron or LogBox had wrapped them since, which took their wrappers away too. It now puts back only what is still its own; a wrapper of the SDK's left under another one only passes calls on.
- Updated dependencies [ab2f49e]
- Updated dependencies [b08c751]
- Updated dependencies [86c0ffc]
- Updated dependencies [ea11af6]
- Updated dependencies [6eb376c]
- Updated dependencies [5394dda]
- Updated dependencies [1ec7ad5]
- Updated dependencies [97535b1]
- Updated dependencies [39a9f21]
- Updated dependencies [86c0ffc]
  - @capybara-devtools/protocol@0.5.1

## 0.5.0

### Patch Changes

- 69ff11d: The Network tab's Fetch and XHR filters are one Fetch/XHR filter, as in Chrome's DevTools, and it includes requests whose kind is unknown. The Fetch filter showed nothing for most React Native apps: React Native's `fetch` runs on XHR, and through Metro, Expo Go reports every request without saying whether `fetch` or XHR made it. The Type column is more exact where that can be told: with the SDK in bare React Native, a `fetch` is recorded once, as fetch rather than XHR, and through Metro, React Native's own network reporting is told apart by the JavaScript stack it sends.
- Updated dependencies [b38c5a1]
  - @capybara-devtools/protocol@0.5.0

## 0.4.0

### Patch Changes

- c1b095e: React Native apps on Expo Router 58 no longer show about 25 of Expo Router's and React Navigation's own contexts as the app's, in the State tab and in `get_state`. Capybara now knows Expo Router 58's providers, including its nameless `Stack`, React Navigation's named contexts and its theme, so with Expo Router's Stack, Tabs and NativeTabs only the app's own contexts are listed; the others are under **Show library contexts**.
- @capybara-devtools/protocol@0.4.0

## 0.3.1

### Patch Changes

- @capybara-devtools/protocol@0.3.1

## 0.3.0

### Minor Changes

- 8c9ae31: Add a State tab for Redux, Zustand, TanStack Query, SWR and React Context, for apps with the web or React Native SDK. Redux, Zustand and Context stores show a timeline of changes with their diffs, and the current state; Redux stores and zustand's `devtools()` stores also name the action behind each change. TanStack Query and SWR show their entries by status, with their data and buttons to refetch, invalidate, reset, cancel or remove a query and to revalidate, clear or reset an SWR key. `init()` picks up Redux Toolkit's `configureStore()`, zustand stores made with `devtools()` and React Context providers on its own, as long as it runs before your store modules load. The rest take one line each: `watchZustand(store)`, `watchQueryClient(queryClient)`, `watchSWR(SWRConfig)`, or `swrMiddleware` for an `SWRConfig` with its own provider; `capybaraReduxEnhancer()` covers Redux stores the SDK cannot see. `init({ state: false })` turns state off. `capybara mcp` has three new read-only tools, `get_state`, `get_state_actions` and `get_queries`, and hides more credentials: keys named like `jwt`, `bearer` or `privateKey`, and JWTs, bearer tokens and Stripe, GitHub, Slack and AWS keys in the keys and errors of queries and SWR entries. Update the CLI or the desktop app together with the SDK: an older one keeps state events in the same history as logs, which can push logs out.

### Patch Changes

- Updated dependencies [8c9ae31]
  - @capybara-devtools/protocol@0.3.0

## 0.2.1

### Patch Changes

- Same contents as 0.2.0, published again because npm took several minutes to make `@capybara-devtools/core` 0.2.0 available, and the 0.2.0 CLI and SDKs depend on it.
- @capybara-devtools/protocol@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [4e64ddc]
  - @capybara-devtools/protocol@0.2.0
