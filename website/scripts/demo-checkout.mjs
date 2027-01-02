// The demo shop again, with one chain of related events at the end of its history, for the scene that shows what
// happened around an error: pressing "Place order" dispatches an action, which posts the order, which the server
// refuses with 401, which rejects the action, which logs.
import { apps } from './demo-data.mjs';

const base = apps.web;
const START = Date.parse('2026-10-16T09:41:00Z');
const site = 'http://localhost:5173';
const json = (value) => {
  const text = JSON.stringify(value);
  return { kind: 'text', text, size: Buffer.byteLength(text), contentType: 'application/json' };
};

const sites = [...base.sites];
const extra = [];
/** `at` is ms after the page began to load. */
const add = (at, kind, payload) => extra.push({ ts: START + at, kind, payload });
const frame = (name, file, line, column) => ({ ...(name && { name }), file, line, column, app: !file.startsWith('node_modules/'), ...(file.startsWith('node_modules/') && { package: file.split('/')[1] }) });
const callSite = (at, frames) => {
  const id = sites.length + 1;
  add(at, 'code.site', { id, stack: frames.map((one) => `    at ${one.name ?? 'anonymous'} (${one.file}:${one.line}:${one.column})`).join('\n') });
  sites.push({ id, at: frames.find((one) => one.app), frames });
  return id;
};
const log = (at, level, frames, ...args) => add(at, 'log', { level, source: 'console', args, site: callSite(at, frames) });
const request = (at, id, method, url, duration, [status, statusText], body, frames, sent) => {
  add(at, 'network.request', { id, initiator: 'fetch', method, url: `${site}${url}`, headers: { accept: 'application/json', ...(sent && { 'content-type': 'application/json' }) }, ...(sent && { body: json(sent) }), site: callSite(at, frames) });
  add(at + duration, 'network.response', { id, status, statusText, duration, headers: { 'content-type': 'application/json' }, body: json(body) });
};
const change = (at, rev, action, ops) => add(at, 'state.change', { store: 'redux:1', rev, cause: 'action', action: { type: action }, ops });
const set = (path, prev, value) => ({ op: 'set', path, prev, value });

const CLICK = [frame('placeOrder', 'src/checkout/placeOrder.ts', 24, 20), frame('onSubmit', 'src/checkout/CheckoutForm.tsx', 41, 7), frame('executeDispatch', 'node_modules/react-dom/cjs/react-dom-client.development.js', 16368, 9)];

log(5_240, 'debug', [frame('usePrices', 'src/live/prices.ts', 27, 11)], 'Prices refreshed', { changed: 2 });
log(8_420, 'log', [frame('addToCart', 'src/cart/useCart.ts', 36, 11)], 'Added to cart', { sku: 'snack-mochi-03', qty: 2 });
log(12_310, 'info', [frame('openCheckout', 'src/checkout/openCheckout.ts', 12, 11)], 'Checkout opened', { items: 3, total: 27 });
request(12_330, 'r18', 'GET', '/api/addresses', 38, [200, 'OK'], [{ id: 'a_1', city: 'Hakone' }], [frame('getAddresses', 'src/checkout/address.ts', 8, 10)]);
log(13_905, 'warn', [frame('validateAddress', 'src/checkout/address.ts', 31, 13)], 'Address has no phone number, the courier may ask for one', { id: 'a_1' });
add(15_318, 'ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: '{"type":"price","sku":"tea-yuzu-01","price":12.1}' } });

add(16_204 + 96, 'perf.interaction', {
  id: 70,
  type: 'click',
  target: { selector: 'button#place-order', text: 'Place order', component: 'CheckoutForm', handler: 'onSubmit', source: { file: 'src/checkout/CheckoutForm.tsx', line: 58, column: 9 } },
  start: 16_204,
  duration: 96,
  inputDelay: 3,
  processing: 61,
  presentation: 32,
});
change(16_210, 9, 'checkout/submit/pending', [set(['checkout', 'status'], 'idle', 'pending')]);
request(16_214, 'r20', 'POST', '/api/orders', 157, [401, 'Unauthorized'], { error: 'token_expired', message: 'Sign in again' }, CLICK, { items: [{ sku: 'tea-yuzu-01', qty: 1 }, { sku: 'snack-mochi-03', qty: 2 }], address: 'a_1' });
change(16_374, 10, 'checkout/submit/rejected', [set(['checkout', 'status'], 'pending', 'failed'), { op: 'add', path: ['checkout', 'error'], value: 'Unauthorized' }]);
log(16_378, 'error', [frame('placeOrder', 'src/checkout/placeOrder.ts', 33, 13), ...CLICK.slice(1)], 'Checkout failed', {
  $t: 'error',
  name: 'Error',
  message: 'Unauthorized',
  stack: 'Error: Unauthorized\n    at placeOrder (src/checkout/placeOrder.ts:29:11)\n    at onSubmit (src/checkout/CheckoutForm.tsx:41:7)',
});
request(16_420, 'r21', 'GET', '/api/session', 43, [200, 'OK'], { signedIn: false }, [frame('refreshSession', 'src/api/session.ts', 19, 10)]);
log(16_470, 'info', [frame('refreshSession', 'src/api/session.ts', 24, 11)], 'Session ended, showing sign in');
for (const [at, price] of [[17_240, 11.9], [17_310, 11.8], [17_395, 11.9]]) {
  add(at, 'ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: `{"type":"price","sku":"tea-yuzu-01","price":${price}}` } });
}

add(16_660, 'perf.timing', { kind: 'mark', name: 'sign-in:shown', start: 16_640 });
add(17_970, 'perf.interaction', { id: 74, type: 'click', target: { selector: 'input#email', text: 'Email', component: 'SignIn' }, start: 17_900, duration: 40, inputDelay: 2, processing: 14, presentation: 24 });

const own = { sampled: 1, parent: 0, props: 0, state: 1, context: 0 };
add(16_700, 'perf.render', {
  commits: [
    { start: 16_232, duration: 12, components: [{ name: 'CheckoutForm', self: 9, total: 12, count: 1, why: own }] },
    { start: 16_391, duration: 9, components: [{ name: 'CheckoutForm', self: 4, total: 9, count: 1, why: own }, { name: 'ErrorBanner', self: 3, total: 3, count: 1, mounts: 1 }] },
  ],
});
add(16_320, 'perf.frame', { type: 'loaf', start: 16_206, duration: 88, blocking: 38, renderStart: 16_268, styleStart: 16_274, scripts: [{ invoker: 'BUTTON#place-order.onclick', invokerType: 'event-listener', fn: 'dispatchDiscreteEvent', url: `${site}/node_modules/.vite/deps/react-dom_client.js?v=8c1f2a`, start: 16_207, duration: 58 }] });
const resource = (url, start, duration, status) => ({ url: `${site}${url}`, type: 'fetch', start, duration, dns: 0, connect: 0, waiting: duration - 4, download: 4, transfer: 300, size: 80, protocol: 'http/1.1', status });
add(16_800, 'perf.resources', { entries: [resource('/api/addresses', 12_331, 37, 200), resource('/api/orders', 16_215, 156, 401), resource('/api/session', 16_421, 42, 200)] });

const events = [...base.events.map(({ seq, ...event }) => event), ...extra].sort((a, b) => a.ts - b.ts).map((event, index) => ({ ...event, seq: index + 1 }));

export const checkout = { ...base, events, sites };
