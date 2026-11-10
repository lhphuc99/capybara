---
"@capybara-devtools/web": minor
"@capybara-devtools/core": minor
"@capybara-devtools/protocol": minor
"capybara-devtools": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

A **Performance** tab (key 5) says what makes a web page slow. With the web SDK it shows each page load's Web Vitals (LCP, INP, CLS, FCP, TTFB), and each route's where Chrome reports soft navigations, rated against Google's thresholds and each with what caused it: click one for its parts and what to do about the largest. Next to them are the page's slowest interactions, longest frames, React renders, resources and layout shifts, and each has a list of its own with details:

- **Interactions**: every click, tap or key press of 16 ms or more, split into input delay, processing and presentation. The details say in a sentence what took the time, and show the long frame, its scripts and React's render on one time axis, with the handler that ran and the components that rendered. A field is named by its label, never by what was typed into it.
- **Long frames** with the scripts the browser called into, mapped to the line in your source files through the dev server's source maps; **layout shifts** with the elements that moved and how far; a **waterfall** of what the page loaded, the dev server's own modules hidden until you ask for them; `performance.mark()` and `measure()`; and **React render times** by commit and by component, from React's development build.
- A monitor of the JS heap, DOM nodes and frame rate, sampled only while the overview is open, and **Highlight in page**, which outlines an element in the page for a moment.

The tab says when the numbers come from a development build, which run higher than production, and how to measure a production build: `allowProduction: true`, then `vite build && vite preview` or `next build && next start`. A production build has minified names, so Capybara leaves out component and handler names a minifier made, and maps scripts back to your source files when the build serves source maps (`vite build --sourcemap`). **Clear** empties the lists to measure again after a change; each page load's Web Vitals stay until it reloads.

In the Network tab, a request's details get a **Timing** tab: queueing, DNS, connecting, waiting for the server and download on the request's own axis, what took most of the time, and the server's `Server-Timing`.

AI assistants read the same through `get_performance` of `capybara mcp`: a summary, or one of `vitals`, `interactions`, `frames`, `shifts`, `resources`, `timings`, `renders` and `samples`, with `search`. `clear_session` takes `scope: "perf"`.

`init({ performance: false })` turns the measuring off. It adds about 11 KB (brotli) to a bundle with the SDK, half of it the `web-vitals` library, which `@capybara-devtools/web` now depends on. Chrome and Edge report everything; Safari and Firefox report no layout shifts or long frames. React Native and Flutter apps are not measured yet.

For those who read the protocol: apps send `perf.*` events and `network.timing`, the server keeps `perf.*` apart from logs and requests (3,000 a session, with each page load's Web Vitals kept through a clear), viewers can ask it to map script positions to source files (`locate`) and to clear only performance entries (`clear` with `scope: "perf"`), and `createServer`'s `join()` lets a bridge in the same process add events to an app's session.
