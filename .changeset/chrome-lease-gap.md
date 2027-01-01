---
"capybara-devtools": patch
"@capybara-devtools/desktop": patch
---

Fixed: a page with the SDK read through Chrome could lose a `fetch` or XHR request that began in the instant the two agreed on who records it.
