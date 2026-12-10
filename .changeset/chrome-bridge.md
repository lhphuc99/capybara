---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": patch
"@capybara-devtools/desktop": minor
---

Capybara reads pages that run without the SDK through a Chrome of its own. `capybara --chrome http://localhost:5173`, or **Open in Chrome…** in the top bar, opens the page in a Chrome window with a profile of Capybara's, which leaves your own Chrome, its tabs and its logins alone. Each page load of a tab on this computer's dev servers becomes a session named `Chrome 158 · no SDK`, with its logs, uncaught errors, requests and Web Vitals, measured as the SDK measures them; a page that runs the SDK keeps its own session. The app menu tells what Chrome reads, reads another of its tabs, and closes it, and `reload_app` reloads such a page. `capybara --chrome <url>` while a Capybara runs already asks that one to open the page. Chrome stays open when Capybara moves to the background and closes when it quits.

Through Chrome, a page's Network tab shows everything the browser loads, documents, scripts, style sheets, images and fonts too, with chips by kind and the dev server's modules left out unless you ask. Each request shows the headers that went over the wire, the cookies the browser sent or held back and why, the `Set-Cookie` it stored or refused, every hop of a redirect, and the CORS preflight before it; a request CORS blocked says why, and what the server answered. The Logs tab adds what the browser itself reports, such as a request CORS blocked or a failed load, each linked to its request. `capybara mcp` reads all of it, with cookie values hidden unless it runs with `--show-secrets`.

`--chrome-endpoint http://127.0.0.1:9222` also reads a browser started with `--remote-debugging-port`, and `--chrome-android [serial]`, or **Read Chrome or a WebView on an Android device…**, reads Chrome and the debuggable WebViews of an Android device through adb. `--no-chrome` turns it all off; in the desktop app, Settings › Read Pages in Chrome. Only the computer Capybara runs on sees and uses its Chrome, also with `--remote-ui`. Pages can tell the browser is driven (`navigator.webdriver`), so some sign-in pages may refuse it.
