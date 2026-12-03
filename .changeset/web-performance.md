---
"@capybara-devtools/web": minor
"@capybara-devtools/core": minor
"@capybara-devtools/protocol": minor
"capybara-devtools": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

A **Performance** tab (key 5) says what makes a web page slow. With the web SDK it shows each page load's Web Vitals (LCP, INP, CLS, FCP, TTFB), and each route's where Chrome reports soft navigations, rated against Google's thresholds and each with what caused it: click one for its parts and what to do about the largest. The Web Vitals are measured in the page by Google's `web-vitals` library, the way Chrome measures them; interactions, frames, shifts and resources are the browser's own performance entries, and render times are React's. Next to them are the page's slowest interactions, longest frames, React renders, resources and layout shifts, and each has a list of its own with details:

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
