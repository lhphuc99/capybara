---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

**Clear** in the Logs and Network tabs now clears only that tab: logs stay when you clear the requests, and the other way round, as the State and Performance tabs already did. To clear everything recorded for an app at once, use **Clear everything recorded for …** in the app menu. WebSocket connections still open stay through either, without their messages, so the next messages they get are still recorded; this now holds for every viewer and for `capybara mcp`, not only the UI that cleared.

A web page, or a React Native app, that runs the SDK can be reloaded from Capybara: **Reload page** in the Performance tab, beside Set baseline, and the `reload_app` tool for AI assistants, which waits for the page to connect again and reads the new session from then on. With it, an assistant can take a baseline, change the code, reload and compare the Web Vitals without anyone pressing a key. `clear_session` takes `logs` and `network` as scopes, and refuses them, clearing nothing, on a Capybara too old to clear them on their own.
