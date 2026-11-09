import { init, watchSWR } from '@capybara-devtools/web';
import { SWRConfig } from 'swr';

// Next.js runs this file in the browser before the app's own code, so early logs and requests are kept.
// NEXT_PUBLIC_CAPYBARA=1 keeps it in a production build too, e.g. to measure performance without the dev server's
// overhead; NEXT_PUBLIC_CAPYBARA_PORT matches a Capybara started with --port.
if (process.env.NODE_ENV === 'development' || process.env.NEXT_PUBLIC_CAPYBARA === '1') {
  init({ appName: 'Example Next.js app', allowProduction: true, port: Number(process.env.NEXT_PUBLIC_CAPYBARA_PORT) || undefined });
  // SWR's default cache. The SWRConfig in app/providers.tsx keeps it, since it gives no provider of its own.
  watchSWR(SWRConfig);
}
