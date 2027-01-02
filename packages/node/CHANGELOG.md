# @capybara-devtools/node

## 0.12.0

### Minor Changes

- 86c3fd3: See what the server did to answer a request. `@capybara-devtools/node`, a new package, records a Next.js server in development, and any server on Node's `http`: the requests it is asked and those it makes, its logs and its errors, each with the request it was for.
  
  A request of a page then has a **Server** tab: the page, route handler or server action that answered it, how much of the wait was the server's, and each log and request it made meanwhile, what Next.js's data cache answered included. **Around** has the server's lines in their place, the Performance tab says what the server waited for before the first byte, and each line leads to the server's own session and back. Errors and logs point at your source files.
  
  In Next.js, add `instrumentation.ts`; any other server starts with `node --import @capybara-devtools/node/register`. A production build has none of it. The setup guide (`get_setup_guide`, `capybara setup-guide`) covers the server too.
  
  `capybara mcp`: `get_request`, `get_moment` and `get_performance` tell the server's part, and `list_sessions` which server serves which page.
  
  Logs of server components, which React repeats in the browser, no longer carry React's badge as text; they are marked as the server's.

### Patch Changes

- Updated dependencies [3188d8f]
- Updated dependencies [98c9286]
- Updated dependencies [2a8e576]
- Updated dependencies [86c3fd3]
- Updated dependencies [0d380d0]
- Updated dependencies [27bd147]
  - @capybara-devtools/protocol@0.12.0
  - @capybara-devtools/core@0.12.0
