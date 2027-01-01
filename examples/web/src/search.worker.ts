import { initWorker } from '@capybara-devtools/web/worker';

// First, before anything else the worker does. It adds to the session of the page that made it. An app only needs
// `initWorker()`: these follow what vite.config.ts does with VITE_CAPYBARA for the page.
initWorker({ enabled: import.meta.env.VITE_CAPYBARA !== '0', allowProduction: import.meta.env.VITE_CAPYBARA === '1' });

const words = ['ada', 'alan', 'grace', 'tea', 'mug', 'kettle'];
const rows = Array.from({ length: 60_000 }, (_, i) => `${words[i % words.length]} ${i}`);

function search(query: string): number {
  let found = 0;
  // Slow on purpose: on the page, this would hold it up.
  const end = performance.now() + 300;
  while (performance.now() < end) found = rows.filter((row) => row.includes(query)).length;
  return found;
}

async function countUsers() {
  const users = (await fetch('/api/users').then((response) => response.json())) as unknown[];
  console.log('The worker got the users', users);
  self.postMessage({ found: users.length });
}

function onRequest(event: MessageEvent<{ type: 'search' | 'fetch' | 'throw' | 'reject'; query?: string }>) {
  switch (event.data.type) {
    case 'search': {
      const found = search(event.data.query ?? 'ada');
      console.log('Searched in the worker', { query: event.data.query, found });
      self.postMessage({ found });
      break;
    }
    case 'fetch':
      void countUsers();
      break;
    case 'throw':
      throw new Error('Thrown in the worker');
    case 'reject':
      void Promise.reject(new Error('Rejected in the worker'));
  }
}

self.addEventListener('message', onRequest);
