# @capybara-devtools/node

Node.js SDK for [Capybara](https://github.com/lhphuc99/capybara#readme): sends a development server's logs, errors and requests to the Capybara UI on your computer, each with the request it was for, next to those of the pages it serves. Made for Next.js, and for any server on Node's `http`: Express, Fastify, Hono, Vite's SSR.

```bash
npm install @capybara-devtools/node
```

## Next.js

In `instrumentation.ts`, next to your `next.config.ts` (in `src/` if you have one):

```ts
export async function register() {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.register({ appName: 'My Next.js app' });
  }
}

export async function onRequestError(...args: [error: unknown, request: unknown, context: object]) {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const capybara = await import('@capybara-devtools/node/next');
    capybara.onRequestError(...args);
  }
}
```

Keep both conditions: Next.js replaces them as it builds, which leaves the SDK out of a production build and of the edge runtime, where it cannot run. The page's own side takes [`@capybara-devtools/web`](https://www.npmjs.com/package/@capybara-devtools/web) in `instrumentation-client.ts`.

Each request the server is asked says what answered it: a page, its RSC payload, a prefetch, a route handler, or which server action, by its function and file. The server's `fetch` calls say what the data cache did with them, those it answered itself included. This comes from Next.js's own internals and was checked with Next.js 16.4; where a version has them otherwise, that detail is left out.

`withCapybara`, from `@capybara-devtools/node/next-config`, wraps your config so that development pages are served with the header that lets Chrome say which functions ran in a slow interaction.

## Any Node server

Start it with the SDK, with no change to its code:

```bash
node --import @capybara-devtools/node/register server.js
```

or call it yourself, before the modules that log or make requests:

```ts
import { init } from '@capybara-devtools/node';

init({ appName: 'Orders API' });
```

It connects with the first request your server is asked, says nothing when Capybara is not running, and never keeps your process from ending. With `NODE_ENV=production` it does nothing, unless you pass `allowProduction: true`.

| Option | |
| --- | --- |
| `appName` | Shown in the session picker. Default: the name in your `package.json` |
| `host`, `port` | Where Capybara runs. Default `127.0.0.1`, and `CAPYBARA_PORT` or 7357 |
| `eager` | Connect at once instead of with the first request: for a script or a worker |
| `ignore` | Requests not to record, by part of their address or a pattern |
| `logs`, `network` | `false` turns either off; `network: { redactHeaders: ['x-key'] }` hides headers |
| `link` | `false` leaves `Server-Timing` of your answers alone. See below |

`reportError(error, context)` hands over an error your framework caught.

## What it does to your server

It listens to what Node itself tells of its requests (`node:diagnostics_channel`), and wraps `console` and each answer's `writeHead`, to add an id to its `Server-Timing` header beside your own metrics. By that id Capybara finds, from a request of a page, what the server did to answer it. `fetch` and `http` are not wrapped.

Node does not tell of bodies, so those of a server's own requests are not recorded. Nor is the edge runtime. Needs Node 22 or later; inside Next.js, 20.10 or later.

Documentation: [github.com/lhphuc99/capybara](https://github.com/lhphuc99/capybara#nextjs-and-node-servers)
