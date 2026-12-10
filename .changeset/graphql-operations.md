---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

Requests to a GraphQL or JSON-RPC API say which operation they run. In the Network tab, `POST /graphql` reads `/graphql query GetUser`, a batch names each of its operations (`query GetCart, mutation AddItem`), and a JSON-RPC call shows its method, such as `tools/call` for an MCP server. The names are read from the request as it was sent (its `operationName`, its query, a persisted query's hash, a GET's query string, an upload's `operations`), so they work with any client and with requests recorded before the update, and the filter matches them. An answer that holds GraphQL `errors` or a JSON-RPC `error` under status 200 no longer passes for a success: its status turns amber, the row says how many errors it holds, the **Failed** filter includes it, and the Response tab lists the errors above the body. The Request tab of a GraphQL request shows the query and its variables apart, and the Headers tab of any request with a query string lists its parameters, decoded. Messages of a GraphQL WebSocket (`graphql-transport-ws`, `graphql-ws`) start with their type, operation and id, such as `subscribe OnMessage #1` and `next #1`, so the messages of one subscription can be filtered. For AI assistants, `get_network` shows the operation in brackets, matches it with `url` and counts these answers under `errors`; `get_request` prints the operation and its errors; `get_websocket` labels the messages of GraphQL sockets.
