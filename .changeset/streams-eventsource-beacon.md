---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The SDK records bodies that stream, as they arrive. A server-sent event stream (`text/event-stream`, as AI APIs answer) and NDJSON are read as the app reads them: the app gets a Response of the SDK's over the real body, so the server sees backpressure, a cancel or an abort just as it would without Capybara, and each new part goes to Capybara, at most ten parts a second of 16 KiB each. A stream that stops before its end keeps what came and says why: cancelled, aborted or failed. Other text bodies that take longer than half a second are sent in parts too, rather than the whole text again each second, and one cut short by an abort keeps what came instead of nothing. `EventSource` connections are recorded with the events the app listens to and how often they connect again, and `navigator.sendBeacon` with what it sent and whether the browser queued it; a beacon, and a `fetch` with `keepalive`, are sent to Capybara at once, so they are recorded even as the page goes. A `fetch()` that fails and that the app does not catch reaches `unhandledrejection` again, as it does without the SDK. `network: { streams: false }`, `eventSource: false` and `beacon: false` turn each off.

The server keeps WebSocket messages, parts of streams and EventSource events in a ring of their own, 3,000 events and 4 MiB per session, so a busy stream or socket no longer pushes logs and requests out. Clearing the Network tab keeps EventSources and responses still streaming, as it keeps sockets still open.
