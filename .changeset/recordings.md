---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/desktop": minor
---

Record a page read through Chrome, and read the recording in Capybara. The new **Recordings** view of the Performance tab takes a trace, a CPU profile, coverage or a heap snapshot, from a reload or while you use the page, in Chrome on this computer, in Chrome on Android and in WebViews.

A trace shows what the main thread did, its long tasks with the function behind each and its line in your source, pictures of the page, and every call over time. Coverage says how much of each source file and package was used. Two heap snapshots compare: which classes grew, how many objects are new, and what still holds them. A slow interaction draws its calls over time too.

Recordings are files only you can read, kept until Capybara closes; download one to keep it.

`capybara mcp`: `record_performance` records a page and sums it up, `get_heap_summary` reads and compares heap snapshots, and `get_performance` has a `recordings` section.

A page Capybara's Chrome came to while it was still loading is no longer read as one without the SDK, which listed it twice.
