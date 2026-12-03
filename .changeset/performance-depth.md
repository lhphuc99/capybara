---
"@capybara-devtools/web": minor
"@capybara-devtools/core": minor
"@capybara-devtools/protocol": minor
"capybara-devtools": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The **Performance** tab now says what to fix, which functions took the time, and how the page loaded, step by step.

- **What to fix**: the overview lists what to change, the most at stake first: the Web Vital that is poor before the one that needs improvement, and each by what it costs against that metric's threshold. Each says why, what to do, and where: the element (**Highlight in page**), the line of your code, and the entries it was worked out from. It covers a slow server, an LCP image found late, lazy-loaded, not asked for first, a CSS background or much larger than shown, files that block the first paint, the phase that makes an interaction slow and the script or component behind it, layout forced in the middle of a script, long tasks before the LCP, heavy code from other sites, needless React renders, what likely moved the page in a layout shift (a component that appeared, an image or iframe with no size, a web font that just arrived, an animation of a layout property), images larger than shown or loaded with the first screen though far below it, text hidden while web fonts load, a page with so many elements that laying it out is slow, a missing viewport tag on a touch screen, a page the back/forward cache cannot keep and why, late connections, HTTP/1.1, text sent uncompressed, requests made twice and the page's weight. On a development build the rules whose numbers would describe the dev server are left out, and the rest say what to keep in mind. After a baseline, what is gone is listed as fixed once the Web Vital it is about was measured again. **Check the page again** reads the page once more after a change.
- **Which functions ran**: where the dev server sends `Document-Policy: js-profiling`, the page samples its JavaScript every 10 ms (Chrome, Edge, Android WebView), and a slow interaction or long frame lists the functions that took its time, with the file and line of your own (**Open in editor**), a package's under its name, and the call tree, by phase. Without the header the details show the line to add to Vite's or Next.js's config. In a production build with source maps, functions get their own names back, and one the minifier put into its caller says so.
- **Timeline**: the page load and what ran after it on one axis: the navigation's steps, resources by kind, long frames, interactions, layout shifts and React commits, with the first paint, the LCP and route changes marked; drag to zoom, click a box for its details.
- A layout shift's details name its **likely cause**, and a run of shifts that an animation makes frame after frame is one entry. The LCP's explanation says what the element was: lazy-loaded, its priority, its file's size and the size it is shown at.
- A baseline knows an interaction was done again even when the fix made it quicker than the 16 ms the browser times, so the INP and CLS cards no longer wait for it.

AI assistants get the same from `get_performance`: `insights` (what to fix, with ids a baseline knows again) and `timeline` sections, "What to fix first" in the summary, the functions of each slow interaction and long frame, and the likely cause of each layout shift. `set_performance_baseline` says how many things there are to fix.

The SDK reads a few facts from the page while it loads and when it moves (a millisecond or two), samples call stacks only where the header allows it and only while Capybara is connected and the page is in view, and grows by about 4 KB (brotli).

For those who read the protocol: apps send `perf.profile` (sampled call stacks of slow moments, which the server keeps apart by their size), `perf.page` (what the page is made of, kept per navigation through a clear) and `perf.presses` (every press, however quick); `perf.env` says whether the page samples call stacks; LCP's attribution has the element's facts, a layout shift its likely causes and the shifts it stands for, a navigation why it was not restored from the back/forward cache, a resource its content encoding; the `performance` plugin takes `inspect` and `profile` commands; and `locate` names a production bundle's functions from the sources in its source maps.
