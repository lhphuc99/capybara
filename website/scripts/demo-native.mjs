// A React Native app for the website's captures: its start, a few presses and what React rendered in them. Made up, with
// the numbers a development build on a simulator gives.
const ORIGIN = Date.parse('2026-09-22T09:41:00.000');

const press = (id, start, duration, [inputDelay, processing], target) => ({
  id,
  type: 'press',
  start,
  duration,
  inputDelay,
  processing,
  presentation: Math.round((duration - inputDelay - processing) * 10) / 10,
  target,
});
const at = (file, line, column = 9) => ({ file, line, column });

const APPLY = {
  selector: 'CouponForm > Pressable',
  text: 'Apply coupon',
  component: 'CouponForm',
  handler: 'onApply',
  source: at('src/checkout/CouponForm.tsx', 48),
};

const events = [];
const add = (page, kind, payload) => events.push({ seq: events.length + 1, ts: ORIGIN + page, ...(kind.startsWith('perf.') && { mono: page }), kind, payload });

add(420, 'perf.env', {
  source: 'sdk',
  build: 'development',
  timeOrigin: ORIGIN,
  entryTypes: ['mark', 'measure', 'event', 'longtask', 'resource'],
  react: { version: '19.2.3', profiling: true },
});
add(430, 'perf.navigation', { id: 1, type: 'startup', url: '', start: 0, startup: { bundle: 62, ran: 338, render: 571 } });
add(1_400, 'perf.frame', { type: 'longtask', start: 0, duration: 338 });
add(1_400, 'perf.frame', { type: 'longtask', start: 402, duration: 181 });
add(1_410, 'perf.render', { commits: [{ start: 410, duration: 148, components: [{ name: 'HomeScreen', self: 41, total: 122, count: 1, mounts: 1 }, { name: 'Text', self: 24, total: 24, count: 86, mounts: 86 }] }] });

for (const [id, page, path, duration, size] of [
  ['n1', 640, '/v1/products?page=1', 312, 41_800],
  ['n2', 660, '/v1/cart', 148, 1_920],
  ['n3', 14_380, '/v1/coupons/TEA10', 486, 640],
]) {
  add(page, 'network.request', { id, initiator: 'fetch', method: 'GET', url: `https://api.capybara.coffee${path}`, headers: {} });
  add(page + duration, 'network.response', { id, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: { kind: 'text', text: '{}', size }, duration });
}

add(6_200, 'perf.interaction', press(1, 5_210, 74, [4.1, 31], { selector: 'ProductCard > Pressable', text: 'Add to cart', component: 'ProductCard', handler: 'onAdd', source: at('src/home/ProductCard.tsx', 31) }));
add(6_210, 'perf.render', { commits: [{ start: 5_246, duration: 22, components: [{ name: 'CartBadge', self: 2.1, total: 3.4, count: 1 }, { name: 'ProductCard', self: 14.8, total: 19, count: 24, why: { sampled: 24, parent: 0, props: 24, state: 0, context: 0, changed: [{ name: 'onAdd', kind: 'function', count: 24 }] } }] }] });
add(9_900, 'perf.interaction', press(2, 8_930, 118, [6.2, 12], { selector: 'TabBar > Pressable:nth-of-type(3)', text: 'Checkout', component: 'TabBar', handler: 'openTab', source: at('src/navigation/TabBar.tsx', 22) }));
add(9_910, 'perf.frame', { type: 'longtask', start: 8_936, duration: 97 });
add(9_920, 'perf.render', { commits: [{ start: 8_952, duration: 71, components: [{ name: 'CheckoutScreen', self: 18, total: 66, count: 1, mounts: 1 }] }] });
add(15_300, 'perf.interaction', press(3, 14_372, 436, [7.9, 271], APPLY));
add(15_310, 'perf.frame', { type: 'longtask', start: 14_380, duration: 418 });
add(15_320, 'perf.timing', { kind: 'measure', name: 'coupon:validate', start: 14_384, duration: 243 });
add(15_330, 'perf.render', {
  commits: [
    {
      start: 14_654,
      duration: 129,
      components: [
        { name: 'CartRow', self: 84, total: 112, count: 140, why: { sampled: 50, parent: 0, props: 50, state: 0, context: 0, changed: [{ name: 'onRemove', kind: 'function', count: 50 }] } },
        { name: 'Text', self: 21, total: 21, count: 286 },
        { name: 'OrderTotal', self: 6.2, total: 8.1, count: 1 },
      ],
    },
  ],
});
add(
  18_000,
  'perf.samples',
  {
    source: 'hermes',
    samples: Array.from({ length: 40 }, (_, i) => ({
      t: ORIGIN + 18_000 + i * 1_000,
      values: { jsHeap: 21_400_000 + i * 62_000 + (i % 9) * 310_000, jsHeapTotal: 33_554_432, fps: i === 11 ? 41 : i === 12 ? 52 : 60 - (i % 3 === 0 ? 1 : 0) },
    })),
  },
);

export const nativeShop = {
  session: {
    id: 'demo-native',
    appName: 'Onsen Notes',
    platform: 'ios',
    sdk: { name: '@capybara-devtools/react-native', version: '0.11.1' },
    startedAt: ORIGIN,
    device: { model: 'iPhone', osVersion: 'iOS 26.0' },
    runtime: 'Hermes · RN 0.86.3',
    plugins: ['console', 'errors', 'network', 'storage', 'state', 'performance', 'app'],
  },
  events,
  answer: () => ({ until: Date.now() }),
};
