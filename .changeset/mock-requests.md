---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/desktop": minor
---

Requests can be mocked. **Mock** in a request's details starts a rule from the answer it got, or fails the next one, delays or blocks it in one step; the **Mocks** pane of the Network tab lists the app's rules, with an all-off switch. A rule answers without the server, changes the status, headers or body of the real answer, delays, fails or blocks, for as many requests as you say. Mocked requests are tagged, and a chip at the top of every tab says while rules are on.

Rules belong to the app and go on through reloads, from the page's first request. The SDKs apply them to `fetch` and XHR, in React Native too; a page read through Chrome has them applied to everything it loads. Only the computer Capybara runs on can set them, and a page drops them within 5 seconds of Capybara stopping. What a page loads at once grows by 2.7 KB (brotli); what answers requests is a chunk of its own, loaded once there is a rule. `init({ network: { mock: false } })` leaves it out, and a production build has it only with `mock: true`.

`capybara mcp` gets `mock_request`, `remove_mock` and `list_mocks`. A rule an assistant sets is for one request unless it asks for more.
