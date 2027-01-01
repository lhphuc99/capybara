// A made-up Next.js shop for the website's screenshots: a page, and the server that answers it. Nothing here comes from
// a real app.
import { checkout } from './demo-checkout.mjs';

const START = Date.parse('2026-10-16T09:41:00Z');
const SITE = 'http://localhost:3000';
const webApp = checkout.session;

function timeline() {
  const events = [];
  return { events, at: (ms, kind, payload) => events.push({ seq: 0, ts: START + ms, kind, payload }) };
}
const inOrder = (events) => events.sort((a, b) => a.ts - b.ts).map((event, index) => ({ ...event, seq: index + 1 }));
const json = (value) => ({ kind: 'text', text: JSON.stringify(value), size: JSON.stringify(value).length, contentType: 'application/json' });

function pageEvents() {
  const { events, at } = timeline();
  const request = (ms, id, method, url, server, { status = 200, duration, body }) => {
    at(ms, 'network.request', { id, initiator: 'fetch', method, url: `${SITE}${url}`, headers: { accept: method === 'POST' ? 'text/x-component' : '*/*' } });
    at(ms + duration, 'network.response', { id, status, statusText: status === 200 ? 'OK' : 'Conflict', duration, headers: { 'content-type': 'application/json', 'server-timing': `capy;desc="${server}"` }, ...(body && { body: json(body) }) });
  };
  request(1_200, 'p1', 'GET', '/teas?_rsc=1ksj', 's1', { duration: 64 });
  request(2_400, 'p2', 'GET', '/api/search?q=yuzu', 's2', { duration: 38, body: [{ id: 'tea-yuzu-01' }] });
  request(4_100, 'p3', 'GET', '/teas/yuzu?_rsc=9a2f', 's3', { duration: 71 });
  request(7_300, 'p4', 'POST', '/checkout', 's4', { duration: 486 });
  request(9_900, 'p5', 'GET', '/orders?_rsc=77c1', 's5', { duration: 52 });
  return inOrder(events);
}

function serverEvents() {
  const { events, at } = timeline();
  const asked = (ms, id, method, url, handler, duration, status = 200) => {
    at(ms, 'network.request', { id, initiator: 'other', method, url: `${SITE}${url}`, headers: {}, incoming: true });
    at(ms, 'network.server', { id, handler });
    at(ms + duration, 'network.response', { id, status, headers: {}, duration, headersAt: duration });
  };
  const made = (ms, id, during, method, url, duration, status, cache) => {
    at(ms, 'network.request', { id, initiator: 'fetch', method, url, headers: {}, during });
    at(ms + duration, 'network.server', { id, cache: { status: cache } });
    at(ms + duration, 'network.response', { id, status, statusText: { 200: 'OK', 409: 'Conflict' }[status], headers: {}, duration });
  };
  const log = (ms, during, level, ...args) => at(ms, 'log', { level, source: 'console', args, during });
  asked(1_203, 's1', 'GET', '/teas', { kind: 'rsc', route: '/teas', file: 'app/teas/page.tsx' }, 58);
  made(1_210, 's1a', 's1', 'GET', 'https://cms.example.com/teas', 2, 200, 'hit');
  asked(2_402, 's2', 'GET', '/api/search?q=yuzu', { kind: 'route', route: '/api/search', file: 'app/api/search/route.ts' }, 33);
  asked(4_103, 's3', 'GET', '/teas/yuzu', { kind: 'rsc', route: '/teas/[slug]', file: 'app/teas/[slug]/page.tsx' }, 64);
  asked(7_303, 's4', 'POST', '/checkout', { kind: 'action', name: 'placeOrder', route: '/checkout', file: 'app/checkout/actions.ts' }, 478);
  log(7_306, 's4', 'log', 'Placing an order', { cart: 'c_88', items: 3 });
  made(7_309, 's4a', 's4', 'GET', 'https://cms.example.com/rates/JP', 3, 200, 'hit');
  made(7_314, 's4b', 's4', 'GET', 'https://stock.example.com/yuzu-01', 408, 409, 'skip');
  log(7_724, 's4', 'warn', 'Out of stock, sending it next week');
  made(7_729, 's4c', 's4', 'POST', 'https://pay.example.com/v1/intents', 47, 200, 'skip');
  log(7_779, 's4', 'log', 'Order placed', { id: 'o_2291', total: 42.5 });
  asked(9_903, 's5', 'GET', '/orders', { kind: 'rsc', route: '/orders', file: 'app/orders/page.tsx' }, 46);
  return inOrder(events);
}

export const shopPage = { session: { ...webApp, id: 'demo-next', url: `${SITE}/checkout`, startedAt: START }, events: pageEvents(), sites: [] };
export const shopServer = {
  session: { id: 'demo-next-server', appName: webApp.appName, platform: 'node', sdk: { name: '@capybara-devtools/node', version: webApp.sdk.version }, startedAt: START - 2_000, runtime: 'Node 24.9.0', serves: [SITE] },
  events: serverEvents(),
};
