---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
---

The Storage tab reads a page's IndexedDB, Cache Storage and service workers through the web SDK, in any browser, on a phone or in a WebView. Each object store is listed under its database, 100 records at a time with the store's total and **Load more**. Keys keep their type (a number, a date, a key of two fields), and a value JSON keeps unchanged is edited as JSON, while one holding a Date, a Map or a Blob is shown as such and not edited. Each read or write opens the database and closes it at once, so the app's own upgrades are never held back, and no database is created; one the app is upgrading is given up after 2 s. **Delete database** and **Delete cache** delete a whole store after asking. A cache lists its responses by method and URL with their status and type, and shows a response's headers and body (JSON as a tree, other text up to 128 KiB, anything else by its type and size); a response can be removed and a service worker unregistered.

The readers load the first time the Storage tab lists the stores, in a chunk of their own, so a page loads about 0.6 KB more (brotli) for all this. `init({ storage: { indexedDB: false, cacheStorage: false, serviceWorkers: false } })` leaves them out, and `indexedDB: { names }` names the databases of a browser that cannot list them. Through MCP, `get_storage` lists the stores by group and reads a big one a page at a time (`after`); `set_storage` will not write over a value JSON would change, and `remove_storage` removes a cached response or unregisters a service worker.
