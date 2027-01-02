---
"capybara-devtools": minor
"@capybara-devtools/web": minor
"@capybara-devtools/core": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

**Lighthouse** in the Recordings of the Performance tab scores a page's performance, accessibility, best practices and SEO, and lists what to fix with the elements and files it is about. It loads the page in a browser of its own, out of sight, as on a phone on slow 4G or on a desktop computer, and for a page read through Chrome, signed in as you are there. A second run says what each score was before.

Lighthouse is not part of Capybara: the first run asks, then downloads the packages this version was released with, each checked by its checksum. It takes no npm, so it works in the desktop app too.

`capybara mcp`: `run_lighthouse` does the same for AI assistants.
