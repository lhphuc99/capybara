# @capybara-devtools/protocol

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

## 0.8.0

### Minor Changes

- 51bf441: `npx capybara-devtools --background` gives the terminal back once Capybara runs, instead of keeping it until Ctrl+C. Capybara keeps running, also after the terminal closes, until `npx capybara-devtools stop`. Its banner says so and names the log file that takes what it prints from then on, such as a device that was turned away or what `CAPYBARA_DEBUG=1` prints. When it cannot start, as when another program holds the port, the command says why and fails, as it does without `--background`, and Ctrl+C while it starts stops it. The setup guide and `capybara mcp` now tell AI assistants to start Capybara this way, so that their shell does not wait on it.
  
  Started without it, Capybara now moves to the background when you press **b** in its terminal. A process cannot give the terminal back and go on, so a new Capybara starts in the background, on the same port and with the same options, and takes over the sessions this one recorded; apps and the UI reconnect on their own. The port is let go only once the sessions are across, for a few milliseconds, so that the desktop app, which takes the port as soon as it is free, does not take it in between. An app with the SDK carries on in its session and sends what it logged in between; an app read through Metro or the Dart VM service shows up as a new session, as after a reload, and its old session keeps what was recorded. The key is read only while Capybara has the terminal, so a Capybara started with `&` is not stopped by the shell. In the terminal, Ctrl+C still stops Capybara, and Enter still leaves an empty line. `createServer` takes the sessions of another server (`sessions`, from its `recorded()`).
  
  Run while a Capybara already has the port, the CLI still opens that one's UI and exits, and now says more about it: that it runs in the background, with its log, which version it is when that is not this one's, as when an older Capybara was left running, and that the desktop app is quit from its menu. Viewers on this computer learn where a server in the background writes its output from `ServerInfo.log`.

## 0.7.0

### Minor Changes

- d7c4f5b: `npx capybara-devtools stop` stops the Capybara server running on this computer, as Ctrl+C in its terminal would, including one an AI assistant started in the background, which has no terminal to press Ctrl+C in. `--port` (or `$CAPYBARA_PORT`) and `--host` pick the server, and the CLI prints the command with them when it starts, and when it finds Capybara already running. The desktop app is not stopped this way: quit it from its menu. Servers from earlier versions cannot be asked to stop, so for those the command says how else to stop them.

## 0.6.1

No changes in this release.

## 0.6.0

### Minor Changes

- 44f046f: Flutter apps show up without a package. Capybara reads apps that `flutter run` or an IDE started in debug mode through the Dart VM service, as Flutter DevTools does: `print`, `debugPrint` and `developer.log` output (with what was logged before Capybara attached), Flutter errors with their stack, and HTTP requests with their bodies, from `package:http`, dio, `HttpClient`, `Image.network`, cupertino_http and cronet_http. It finds them on its own; one it did not find can be given by the address `flutter run` prints, with `--flutter-vm-service <address>` or in the UI (**Connect a Flutter app…** in the top bar or the app menu, and the Flutter tab of the start page, which now has a tab per platform), and `--no-flutter` (or Settings in the desktop app) turns it off. Dart stacks show the app's own frames, with Flutter's and the Dart SDK's folded into a line per package. It only reads, and switches on dart:io's HTTP profiling, which it switches off again when done. `capybara setup-guide` and the MCP server's `get_setup_guide` recognise Flutter apps by their pubspec.yaml, and `get_logs` lists the app's own frames of a Dart stack first.
  
  The Capybara package for Flutter, `capybara_devtools` on pub.dev with `capybara_devtools_riverpod` and `capybara_devtools_bloc`, adds storage, state and WebSocket messages, and Capybara speaks to it: the State tab groups Riverpod, Bloc and watched notifiers, a store can be marked secret (secure storage), whose values `capybara mcp` hides, the State and Storage tabs show Dart code for apps with the package, the update notice says `flutter pub add`, `setup-guide` lists the package's steps from the app's dependencies, and an app running the package that cannot reach Capybara, as an iPhone, is told its address through the VM service.

## 0.5.1

### Patch Changes

- ab2f49e: Apps connect from any device on the network, so any device there can also send made-up logs and requests, and a look-alike of your app that connected last was what `capybara mcp` read by default. Now the app menu and `list_sessions` show the address of each app that connects from another device, the UI and the MCP tools read an app on this computer unless you pick another (a reload no longer follows the app on screen to another device), every tool's answer about such an app says where it connects from, and the assistant is told to treat what apps send as data, never as instructions.
- b08c751: `CAPYBARA_DEBUG=1` makes the CLI print what goes wrong while it reads React Native apps through Metro, which it otherwise gets past quietly: when it attaches to an app or leaves it to its SDK, a CDP domain the runtime does not support, logged values or response bodies it could not read, a lost connection. Limits the SDK, the Metro bridge and the server must agree on, such as the 128 KB body cap and the 10 s command timeout, now come from one place in the protocol package.
- 86c0ffc: The Logs tab shows the other console methods the way browsers print them: entries logged inside `console.group()` are indented under the group's line, which opens and closes on a click (`console.groupCollapsed()` starts closed), `console.table()` shows a table, `console.trace()` the stack it was called from, and `console.count()`, `console.time()`/`timeLog()`/`timeEnd()` and a failed `console.assert()` the line the browser prints. This works through Metro too, where a trace starts at the app's call as LogBox shows it, without the console wrappers of React Native and React DevTools, and `capybara mcp` indents grouped entries. In React Native apps with the SDK, an unhandled promise rejection is now marked as one, as it already was through Metro.
- ea11af6: An error logged without a message, such as `new Error()`, now shows the top of its stack in the log list of `capybara mcp`, and copying it no longer writes its name twice.
- 6eb376c: What the CLI prints for you to act on also shows in a banner in the UI, and `capybara mcp` lists it with the apps: a device that was turned away, with how to let it in, and an app that can't be read through Metro, such as Expo Go on Android. The desktop app has no terminal, so it showed neither. The server sends them in `ServerInfo.hints`.
- 5394dda: `capybara mcp` reads busy sessions again. The server sent a session's whole history in one message, and past 100 MiB, about 800 responses of 128 KB, the MCP's connection closed and every tool failed; a few times that could not even be put in one string. The UI and `capybara mcp` now ask for the history in parts of about 4 MiB, while older viewers still get one message. When an app does not answer, `capybara mcp` now says so, instead of that Capybara did not answer: it waited exactly as long as the server, and gave up first.
- 1ec7ad5: When Capybara starts reading a React Native app through Metro after the app has started, the Network tab and `get_network` say that requests from before then are missing and that reloading the app records them from the start. Without the SDK they cannot be recovered: the engine keeps console logs for a debugger that attaches later, but not network requests.
- 97535b1: In the Network tab, **Headers & bodies** makes the filter match headers, bodies and WebSocket messages too, and **Pause** keeps the list still while new requests are counted for **Resume**. A response whose body is still arriving after half a second, such as a streamed AI answer or a long poll, shows its status and headers as `streaming` instead of staying pending; with `fetch`, its Response tab shows what has come so far. `get_network` in `capybara mcp` takes `inContent` for the same search. A search such as `/api/users` is now taken as text rather than as a regular expression with invalid flags.
- 39a9f21: The UI and `capybara mcp` rebuild logs, requests, WebSockets and state stores from a session's events with the same code, now in the protocol package (`applySessionEvents`, `applyStateEvent`, `currentStores`), instead of two copies that had to follow each other. One difference this removes: `capybara mcp` now says why a WebSocket failed, such as "Closed with code 1006", as the UI does.
- 86c0ffc: The State tab shows XState actors and MobX stores. `watchXState(actor)` records each transition with the event behind it, and the actor's state value, context and status. `watchMobX(store, mobx)` records each change as a diff with the action that made it; the mobx module is passed in, so the SDK does not depend on MobX. The setup guide adds these lines for apps that use XState or MobX.

## 0.5.0

### Minor Changes

- b38c5a1: The UI, and what apps send to it, are now only for the computer Capybara runs on. Until now anyone on the same network could open `http://<your IP>:7357` and read everything apps send, tokens and app state included, and send commands to the apps. Apps still connect from any device. To open the UI from another device, or to point `capybara mcp --host` at this computer, start the CLI with `--remote-ui` or set `CAPYBARA_REMOTE_UI=1`, which the desktop app reads too. The UI's device button shows the address to copy and a QR code to scan with a phone or tablet, or how to turn it on. The CLI's startup message says so too, as Vite does for `--host`; a device that is turned away gets a page that says how to let it in, the CLI prints its address once, and `capybara mcp --host` says Capybara refused it instead of that Capybara is not running. With `--host`, the CLI prints and opens the address it listens on instead of every LAN address, and the UI no longer offers phones an address they cannot reach.

## 0.4.0

No changes in this release.

## 0.3.1

No changes in this release.

## 0.3.0

### Minor Changes

- 8c9ae31: Add a State tab for Redux, Zustand, TanStack Query, SWR and React Context, for apps with the web or React Native SDK. Redux, Zustand and Context stores show a timeline of changes with their diffs, and the current state; Redux stores and zustand's `devtools()` stores also name the action behind each change. TanStack Query and SWR show their entries by status, with their data and buttons to refetch, invalidate, reset, cancel or remove a query and to revalidate, clear or reset an SWR key. `init()` picks up Redux Toolkit's `configureStore()`, zustand stores made with `devtools()` and React Context providers on its own, as long as it runs before your store modules load. The rest take one line each: `watchZustand(store)`, `watchQueryClient(queryClient)`, `watchSWR(SWRConfig)`, or `swrMiddleware` for an `SWRConfig` with its own provider; `capybaraReduxEnhancer()` covers Redux stores the SDK cannot see. `init({ state: false })` turns state off. `capybara mcp` has three new read-only tools, `get_state`, `get_state_actions` and `get_queries`, and hides more credentials: keys named like `jwt`, `bearer` or `privateKey`, and JWTs, bearer tokens and Stripe, GitHub, Slack and AWS keys in the keys and errors of queries and SWR entries. Update the CLI or the desktop app together with the SDK: an older one keeps state events in the same history as logs, which can push logs out.

## 0.2.1

No changes in this release.

## 0.2.0

### Minor Changes

- 4e64ddc: Say when a newer Capybara is out. `npx capybara-devtools` prints a line when npm has a newer version, and the UI shows a notice with the install command when a connected app uses an older SDK. The desktop app asks before updating: the Windows installer and the AppImage download the update and restart into it, other builds open the release page. `--no-update-check` or `CAPYBARA_NO_UPDATE_CHECK=1` turns the checks off.
