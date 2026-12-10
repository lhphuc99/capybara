---
"@capybara-devtools/web": minor
"capybara-devtools": minor
---

A Vite plugin sets up Capybara in one line: `import capybara from '@capybara-devtools/web/vite'`, then `plugins: [react(), capybara({ appName: 'My app' })]`. While the dev server runs, it puts `init()` in the page before the app's own scripts, so logs, requests and stores made while the app loads are all recorded and no file has to be imported first; it sends `Document-Policy: js-profiling`, so Chrome samples which functions ran in a slow interaction; and `vite build` leaves the SDK out. Options: `appName`, `port`, `host`, `enabled`, other plain options of `init()` as `init`, a file of the project that calls `init()` itself as `setup` (for options that are functions, such as `sanitizeState`), `profile: false` to leave the header out, `build: true` to keep the SDK in `vite build` and `vite preview` to measure a production build, and `entry` for frameworks that render pages on a server and serve no index.html. The setup guide (`capybara setup-guide`, `get_setup_guide`) now adds the plugin to Vite apps.
