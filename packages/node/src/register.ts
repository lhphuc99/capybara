import { init } from './index.js';

// For `node --import @capybara-devtools/node/register server.js`, which needs no change to the app's code. The option
// reaches every process the app starts: one that serves nothing connects to nothing.
init();
