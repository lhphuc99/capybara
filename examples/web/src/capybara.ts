import { init } from '@capybara-devtools/web';

// Imported first by main.tsx so it is set up before anything else logs or fetches.
// VITE_CAPYBARA=1 keeps it in a production build too, e.g. to measure performance without the dev server's overhead.
// VITE_CAPYBARA_PORT matches a Capybara started with --port.
if (import.meta.env.DEV || import.meta.env.VITE_CAPYBARA === '1') {
  init({ appName: 'Example web app', allowProduction: true, port: Number(import.meta.env.VITE_CAPYBARA_PORT) || undefined });
}
