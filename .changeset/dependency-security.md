---
"capybara-devtools": patch
"@capybara-devtools/desktop": patch
---

Security updates. The desktop app moves to Electron 44.12.2, which stops trusting the compromised eMudhra intermediate certificates: the app checks for updates over HTTPS through Electron, and downloads them that way on Windows and Linux. Capybara's server moves to `ws` 8.23.2, so a client that floods it with pings can no longer exhaust its memory; the server listens on every network interface unless `--host` says otherwise. The MCP SDK moves to 1.32.2; its advisories concern HTTP transports, and Capybara's MCP server runs over stdio.
