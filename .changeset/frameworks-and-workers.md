---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/desktop": minor
---

The Performance tab reads Vue, Svelte and Angular. In a development build an interaction names your component and handler with their line in your source files, as it does for React, and Vue and Angular give render times by component. What reads them loads only on a page that shows one of them.

Web workers are recorded. Call `initWorker()` from `@capybara-devtools/web/worker` at the top of the worker's file: its logs, errors, rejections, requests and WebSockets, and what it ran for 50 ms or more, are in the session of the page that made it, tagged with its name and on the page's clock. Logs and Network can show a worker alone, the Performance tab lists workers and draws what they did beside an interaction and in the Timeline, and `get_logs` and `get_network` take `worker`.

A request's **Timing** says when the page's service worker answered it and how long that took to start, which used to read as waiting for the server.
