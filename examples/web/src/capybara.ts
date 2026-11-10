import { init } from '@capybara-devtools/web';

// Imported first by main.tsx so it is set up before anything else logs or fetches.
// VITE_CAPYBARA=1 keeps it in a production build too, e.g. to measure performance without the dev server's overhead.
// VITE_CAPYBARA_PORT matches a Capybara started with --port. VITE_CAPYBARA_PERFORMANCE=0 turns the Performance tab's
// measuring off, to compare the page with and without it.
if (import.meta.env.DEV || import.meta.env.VITE_CAPYBARA === '1') {
  init({
    appName: 'Example web app',
    allowProduction: true,
    port: Number(import.meta.env.VITE_CAPYBARA_PORT) || undefined,
    performance: import.meta.env.VITE_CAPYBARA_PERFORMANCE !== '0',
  });
}
