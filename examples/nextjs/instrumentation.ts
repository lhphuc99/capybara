// The server's side: its logs, errors and requests, next to those of the page. Both conditions are replaced as the app
// is built, which leaves all of this out of a production build and of the edge runtime.
export async function register() {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.register({ appName: 'Example Next.js app' });
  }
}

export async function onRequestError(...args: [error: unknown, request: unknown, context: object]) {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.onRequestError(...args);
  }
}
