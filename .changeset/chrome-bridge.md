---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": patch
"@capybara-devtools/desktop": minor
---

Capybara reads pages that run without the SDK through a Chrome of its own. `capybara --chrome http://localhost:5173`, or **Open in Chrome…** in the top bar, opens the page in a Chrome window with a profile of Capybara's, which leaves your own Chrome, its tabs and its logins alone. Each page load of a tab on this computer's dev servers becomes a session named `Chrome 158 · no SDK`, with its logs, uncaught errors, requests and Web Vitals, measured as the SDK measures them; a page that runs the SDK keeps its own session. The app menu tells what Chrome reads, reads another of its tabs, and closes it, and `reload_app` reloads such a page. `capybara --chrome <url>` while a Capybara runs already asks that one to open the page. Chrome stays open when Capybara moves to the background and closes when it quits.

`--chrome-endpoint http://127.0.0.1:9222` also reads a browser started with `--remote-debugging-port`, and `--chrome-android [serial]`, or **Read Chrome or a WebView on an Android device…**, reads Chrome and the debuggable WebViews of an Android device through adb. `--no-chrome` turns it all off; in the desktop app, Settings › Read Pages in Chrome. Only the computer Capybara runs on sees and uses its Chrome, also with `--remote-ui`. Pages can tell the browser is driven (`navigator.webdriver`), so some sign-in pages may refuse it.
