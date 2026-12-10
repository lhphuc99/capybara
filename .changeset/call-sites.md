---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/react-native": minor
---

Logs and requests now carry where in the app's code they were made. The SDK takes the stack of each `console` call, `fetch`, XHR, WebSocket, EventSource and `sendBeacon`, sends each distinct one once (`code.site`), and names it by id from every event after. The server maps each new one through the dev server's source maps, Next.js's dev server or Metro, without holding the events back, and picks the first frame of the app's own: not the SDK's, a package's, or one the source map or Metro hides (`code.site.mapped`). React Native apps read through Metro, without the SDK, get them from the stacks Metro's debugger sends.

How the stack is taken depends on the engine: V8 takes 10 frames below the SDK's for a log and 16 for a request, whatever limit the page set (Next.js dev sets 50); Safari keeps its own; Hermes keys a log by its first 10 frames, for about a third of what reading its whole stack costs. At most 1,000 logs a second are looked up; the rest are marked `siteSkipped`. A loop of 100,000 logs runs about 3 % slower for it in Chrome, and no measurably slower in Safari; a `fetch` call takes under 5 µs longer in Chrome.

`init({ callSites: false })` turns call sites off, `logs: { callSites: false }` and `network: { callSites: false }` for logs or requests alone, and `callSites: { ignore: ['src/logger.ts'] }` skips the frames of an app's own log wrapper, so the line that called it is shown.

In the viewer, each log line ends with the file and line that logged it, as Chrome's console shows it; for a page served from this computer, a click opens it in the editor. An opened line shows Called from: the calls that led there, the app's frames open and each package's run folded into one line. The stack of an error in a log is drawn the same way, its frames opening in the editor, instead of as text. Requests, WebSockets and streams get an Initiator tab. The filter finds logs by the file or function they came from. Through MCP, `get_logs` ends each line with where it was logged, and `get_request`, `get_websocket` and `get_stream` say what called them.
