---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/desktop": minor
---

The tabs are linked. A log entry, a request, a WebSocket, a state change or an interaction has **Around**: what every tab recorded within 1, 2 or 10 seconds of it, oldest first, each with how long before or after it came. It tells the order, never a cause, and marks what ran during an interaction or a request. Each line leads to its entry in its own tab; **Back** or `Alt+←` returns to where you were. Tabs now keep their filter, scroll position and open entries while another is shown, and say so when a filter hides the entry a link led to. The Performance tab's Timeline has lanes for state changes and errors, and marks failed requests.

`capybara mcp` gets `get_moment`, the same list around a log, request, state change, interaction or time.

Performance entries now carry the page's own clock reading (`mono`), so they stay in place beside the logs after the computer slept, and an XHR says when its headers arrived (`headersAt`), as `fetch` does, so its answer is listed before the code it woke.

Also fixed: a component opened from the Performance overview showed nothing when Renders was on Commits; times in the Performance tab were off after the computer slept; and Next.js 16.4's hot reload socket (`/_next/hmr`) was recorded as the app's own.
