// Made-up apps and data for the website's screenshots. Nothing here comes from a real app.

const START = Date.parse('2026-10-16T09:41:00Z');

const webApp = {
  id: 'demo-web',
  appName: 'Yuzu Market',
  platform: 'web',
  sdk: { name: '@capybara-devtools/web', version: '0.1.0' },
  startedAt: START,
  url: 'http://localhost:5173/',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
};

const nativeApp = {
  id: 'demo-native',
  appName: 'Onsen Notes',
  platform: 'ios',
  sdk: { name: 'metro', version: '0.1.0' },
  startedAt: START,
  device: { model: 'iPhone 17', osVersion: '26.0', isEmulator: true },
  runtime: 'Hermes · RN 0.86.3',
};

function timeline() {
  const events = [];
  let ts = START;
  return {
    events,
    add(afterMs, kind, payload) {
      ts += afterMs;
      events.push({ seq: events.length + 1, ts, kind, payload });
    },
  };
}

const json = (value) => {
  const text = JSON.stringify(value);
  return { kind: 'text', text, size: Buffer.byteLength(text), contentType: 'application/json' };
};

/**
 * Where the web app's logs and requests were made, as the server maps them (`code.site.mapped`). The screenshots add
 * them through the server itself, as only the server maps: the stacks the app sends name no dev server to map with.
 */
export const webSites = [];

/** A frame of a mapped call site; a file under node_modules is a package's. */
function frame(name, file, line, column, extra = {}) {
  const pkg = /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file)?.[1];
  return { ...(name && { name }), file, line, column, app: !pkg, ...(pkg && { package: pkg }), ...extra };
}

const REACT_CLICK = [
  frame('executeDispatch', 'node_modules/react-dom/cjs/react-dom-client.development.js', 16368, 9),
  frame('processDispatchQueue', 'node_modules/react-dom/cjs/react-dom-client.development.js', 16418, 19),
  frame('dispatchEventForPluginEventSystem', 'node_modules/react-dom/cjs/react-dom-client.development.js', 16573, 7),
];
const QUERY_FETCH = [
  frame('fetchFn', 'node_modules/@tanstack/query-core/build/modern/query.js', 399, 11),
  frame('run', 'node_modules/@tanstack/query-core/build/modern/retryer.js', 123, 46),
  frame('start', 'node_modules/@tanstack/query-core/build/modern/retryer.js', 159, 20),
  frame('fetch', 'node_modules/@tanstack/query-core/build/modern/query.js', 485, 11),
];

function webEvents() {
  const { events, add } = timeline();
  const site = 'http://localhost:5173';
  const request = (id, method, url, extra = {}) =>
    add(40, 'network.request', { id, initiator: 'fetch', method, url, headers: { accept: 'application/json' }, ...extra });
  /** Defines a call site, as the SDK does before the first event that names it, and keeps its mapping. */
  const callSite = (frames, via) => {
    const id = webSites.length + 1;
    add(0, 'code.site', { id, stack: frames.map((one) => `    at ${one.name ?? 'anonymous'} (${one.file}:${one.line}:${one.column})`).join('\n') });
    const at = via ? undefined : frames.find((one) => one.app);
    webSites.push({ id, ...(at && { at }), ...(via && { via }), frames });
    return id;
  };

  const boot = callSite([frame(undefined, 'src/main.tsx', 12, 9)]);
  add(0, 'log', { level: 'info', source: 'console', args: ['Yuzu Market 2.3.0 · development build'], site: boot });
  const products = callSite([frame('fetchProducts', 'src/api/products.ts', 18, 10), frame('queryFn', 'src/hooks/useProducts.ts', 9, 24), ...QUERY_FETCH]);
  request('r1', 'GET', `${site}/api/products?category=tea`, { site: products });
  add(84, 'network.response', {
    id: 'r1',
    status: 200,
    statusText: 'OK',
    duration: 84,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': 'req_7f3a9c' },
    body: json({
      items: [
        { id: 'tea-yuzu-01', name: 'Yuzu green tea', price: 12.5, currency: 'USD', stock: 42, tags: ['citrus', 'green'] },
        { id: 'tea-hojicha-02', name: 'Roasted hojicha', price: 9, currency: 'USD', stock: 0, tags: ['roasted'] },
        { id: 'snack-mochi-03', name: 'Yuzu mochi, 6 pieces', price: 7.25, currency: 'USD', stock: 18, tags: ['sweet'] },
      ],
      page: 1,
      total: 3,
    }),
  });
  const ok = (id, duration, value, status = 200, statusText = 'OK') =>
    add(duration, 'network.response', { id, status, statusText, duration, headers: { 'content-type': 'application/json' }, body: json(value) });
  const image = (id, file, size, duration) => {
    add(15, 'network.request', { id, initiator: 'image', method: 'GET', url: `https://images.example.com/products/${file}`, headers: {} });
    add(duration, 'network.response', {
      id,
      status: 200,
      statusText: 'OK',
      duration,
      headers: { 'content-type': 'image/webp', 'content-length': String(size) },
      body: { kind: 'binary', size, contentType: 'image/webp', summary: 'WebP image' },
    });
  };

  request('r2', 'GET', `${site}/api/me`, { site: callSite([frame('getMe', 'src/api/session.ts', 7, 10), frame('loadSession', 'src/App.tsx', 22, 5)]) });
  ok('r2', 31, { id: 'u_1042', name: 'Ada', plan: 'pro', cart: { items: 2 } });
  request('r2b', 'GET', `${site}/api/categories`, { site: callSite([frame('getCategories', 'src/api/catalog.ts', 5, 10), frame('queryFn', 'src/hooks/useCategories.ts', 6, 24), ...QUERY_FETCH]) });
  ok('r2b', 22, [{ id: 'tea', name: 'Tea' }, { id: 'snacks', name: 'Snacks' }, { id: 'bath', name: 'Bath' }]);
  image('r3', 'yuzu-tea.webp', 48213, 122);
  image('r3b', 'hojicha.webp', 39876, 97);
  image('r3c', 'yuzu-mochi.webp', 52110, 131);
  add(30, 'ws.connect', { id: 'w1', url: 'ws://localhost:5173/api/live', site: callSite([frame('connectLive', 'src/live/prices.ts', 9, 18), frame('PriceTicker', 'src/components/PriceTicker.tsx', 14, 5)]) });
  add(14, 'ws.open', { id: 'w1', duration: 14 });
  add(5, 'ws.message', { id: 'w1', direction: 'sent', data: { kind: 'text', text: '{"type":"subscribe","channel":"prices"}' } });
  add(210, 'ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: '{"type":"price","sku":"tea-yuzu-01","price":11.9}' } });
  const addToCart = [frame('addToCart', 'src/cart/useCart.ts', 31, 12), frame('onClick', 'src/components/ProductCard.tsx', 57, 22), ...REACT_CLICK];
  add(40, 'network.request', {
    id: 'r4',
    initiator: 'fetch',
    method: 'POST',
    url: `${site}/api/cart`,
    headers: { 'content-type': 'application/json' },
    body: json({ sku: 'tea-yuzu-01', qty: 1 }),
    site: callSite(addToCart),
  });
  ok('r4', 58, { cartId: 'c_88', items: 3 }, 201, 'Created');
  request('r4b', 'GET', `${site}/api/shipping/rates?country=JP`, { site: callSite([frame('getRates', 'src/checkout/shipping.ts', 14, 10), frame('ShippingOptions', 'src/checkout/ShippingOptions.tsx', 21, 7)]) });
  ok('r4b', 64, { currency: 'USD', rates: [{ id: 'standard', price: 6 }, { id: 'express', price: 14 }] });
  add(10, 'network.request', {
    id: 'r4c',
    initiator: 'fetch',
    method: 'POST',
    url: `${site}/api/events`,
    headers: { 'content-type': 'application/json' },
    body: json({ name: 'add_to_cart', sku: 'tea-yuzu-01' }),
    site: callSite([frame('track', 'src/analytics.ts', 22, 5), ...addToCart]),
  });
  add(18, 'network.response', { id: 'r4c', status: 204, statusText: 'No Content', duration: 18, headers: {} });
  const rewards = [frame('loadRewards', 'src/api/rewards.ts', 12, 9), frame('RewardsBadge', 'src/components/RewardsBadge.tsx', 8, 5)];
  request('r5', 'GET', 'http://localhost:4000/api/rewards?user=u_1042', { site: callSite(rewards) });
  add(6, 'network.error', { id: 'r5', message: 'Failed to fetch', duration: 6, cause: 'cross-origin' });
  add(3, 'log', {
    level: 'error',
    source: 'console',
    site: callSite([frame('RewardsBadge', 'src/components/RewardsBadge.tsx', 15, 13)]),
    args: [
      'Could not load rewards',
      { $t: 'error', name: 'TypeError', message: 'Failed to fetch', stack: 'TypeError: Failed to fetch\n    at loadRewards (src/api/rewards.ts:12:9)\n    at RewardsBadge (src/components/RewardsBadge.tsx:8:5)' },
    ],
  });
  request('r6', 'GET', `${site}/api/recommendations`, { site: callSite([frame('getRecommendations', 'src/api/recommendations.ts', 11, 10), frame('Recommendations', 'src/components/Recommendations.tsx', 19, 9)]) });
  add(1520, 'network.response', {
    id: 'r6',
    status: 500,
    statusText: 'Internal Server Error',
    duration: 1520,
    headers: { 'content-type': 'application/json' },
    body: json({ error: 'Upstream timeout' }),
  });
  add(4, 'log', {
    level: 'warn',
    source: 'console',
    args: ['Recommendations unavailable, showing best sellers'],
    site: callSite([frame('Recommendations', 'src/components/Recommendations.tsx', 31, 15)]),
  });
  request('r7', 'GET', `${site}/api/products/tea-yuzu-01/reviews`);
  ok('r7', 47, { rating: 4.8, count: 126 });
  request('r8', 'GET', `${site}/api/search?q=yuzu`);
  ok('r8', 73, { query: 'yuzu', results: 9 });
  add(12, 'ws.message', { id: 'w1', direction: 'received', data: { kind: 'text', text: '{"type":"price","sku":"snack-mochi-03","price":6.9}' } });
  add(30, 'network.request', {
    id: 'r9',
    initiator: 'xhr',
    method: 'PUT',
    url: `${site}/api/cart/items/tea-yuzu-01`,
    headers: { 'content-type': 'application/json' },
    body: json({ qty: 2 }),
    // Sent by axios after its interceptors ran: no frame of the app's own is left on the stack.
    site: callSite([frame('dispatchXhrRequest', 'node_modules/axios/lib/adapters/xhr.js', 82, 15), frame('xhr', 'node_modules/axios/lib/adapters/xhr.js', 19, 12)], 'axios'),
  });
  ok('r9', 52, { cartId: 'c_88', items: 4 });
  request('r10', 'GET', `${site}/api/products/snack-mochi-03`);
  ok('r10', 29, { id: 'snack-mochi-03', name: 'Yuzu mochi, 6 pieces', price: 7.25, stock: 18 });

  // An answer streamed as server-sent events, as the Anthropic Messages API sends them, a few words a part, as the
  // SDK passes them on (at most one part each 100 ms).
  add(40, 'network.request', {
    id: 'r11',
    initiator: 'fetch',
    method: 'POST',
    url: `${site}/api/assistant`,
    site: callSite([frame('askAssistant', 'src/assistant/ask.ts', 21, 26), frame('onSubmit', 'src/assistant/AssistantPanel.tsx', 44, 7), ...REACT_CLICK]),
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: json({ question: 'Which tea goes with yuzu mochi?' }),
  });
  const streamHeaders = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' };
  add(212, 'network.response', { id: 'r11', status: 200, statusText: 'OK', duration: 212, headers: streamHeaders, streaming: true });
  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let streamed = 0;
  const part = (afterMs, text) => {
    streamed += Buffer.byteLength(text);
    add(afterMs, 'network.chunk', { id: 'r11', text, size: Buffer.byteLength(text) });
  };
  part(
    3,
    sse('message_start', { type: 'message_start', message: { id: 'msg_01', model: 'demo-model', role: 'assistant' } }) +
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
      sse('ping', { type: 'ping' }),
  );
  const words = 'Roasted hojicha. Its toasty, mellow taste sets off the citrus of the yuzu, and it has little caffeine, so it suits an afternoon snack.'.split(' ');
  for (let i = 0; i < words.length; i += 3) {
    const deltas = words.slice(i, i + 3).map((word, j) => sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `${i + j ? ' ' : ''}${word}` } }));
    part(i % 2 ? 118 : 101, deltas.join(''));
  }
  part(
    104,
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }) +
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 31 } }) +
      sse('message_stop', { type: 'message_stop' }),
  );
  add(1, 'network.response', {
    id: 'r11',
    status: 200,
    statusText: 'OK',
    duration: 212,
    headers: streamHeaders,
    body: { kind: 'stream', contentType: streamHeaders['content-type'], size: streamed, summary: 'Event stream' },
  });
  return events;
}

/** The React Native app's events and where its logs were made, as Metro's debugger reports them without the SDK. */
function nativeEvents() {
  const { events, add } = timeline();
  const sites = [];
  const callSite = (frames, via) => {
    const id = sites.length + 1;
    add(0, 'code.site', { id, stack: frames.map((one) => `    at ${one.name ?? 'anonymous'} (${one.file}:${one.line}:${one.column})`).join('\n') });
    const at = via ? undefined : frames.find((one) => one.app);
    sites.push({ id, ...(at && { at }), ...(via && { via }), frames });
    return id;
  };
  const log = (afterMs, level, frames, ...args) => {
    const site = frames && callSite(...frames);
    add(afterMs, 'log', { level, source: 'console', args, ...(site && { site }) });
  };
  const RENDERER = 'node_modules/react-native/Libraries/Renderer/implementations/ReactFabric-dev.js';
  log(0, 'info', [[frame('runApplication', 'node_modules/react-native/Libraries/ReactNative/AppRegistryImpl.js', 101, 13)], 'react-native'], 'Running "OnsenNotes" with {"rootTag":1,"initialProps":{}}');
  log(180, 'log', [[frame('loadNotes', 'src/store/notes.ts', 34, 13), frame('NotesProvider', 'src/store/NotesProvider.tsx', 21, 7)]], 'Notes loaded', {
    count: 12,
    lastSync: { $t: 'date', v: '2026-10-16T09:40:12.000Z' },
    folders: ['Inbox', 'Trips', 'Recipes'],
  });
  log(40, 'debug', [[frame('logQueue', 'src/sync/queue.ts', 52, 11), frame('startSync', 'src/sync/sync.ts', 18, 5)]], 'Sync queue', {
    $t: 'map',
    size: 2,
    entries: [
      ['note-42', { op: 'update', title: 'Hakone weekend' }],
      ['note-43', { op: 'create', title: 'Yuzu bath' }],
    ],
  });
  add(30, 'network.request', { id: 'n1', initiator: 'other', method: 'GET', url: 'https://api.example.com/v1/notes?since=2026-10-15', headers: { accept: 'application/json' } });
  add(212, 'network.response', {
    id: 'n1',
    status: 200,
    statusText: 'OK',
    duration: 212,
    headers: { 'content-type': 'application/json' },
    body: json({ notes: [{ id: 'note-42', title: 'Hakone weekend' }], next: null }),
  });
  log(25, 'debug', [[frame('upload', 'src/sync/upload.ts', 17, 9), frame('startSync', 'src/sync/sync.ts', 24, 11)]], '[sync] uploading 2 changes');
  log(70, 'log', [[frame('onStateChange', 'src/navigation/RootNavigator.tsx', 63, 13)]], 'Navigated to', { screen: 'NoteDetail', params: { id: 'note-42' } });
  log(
    90,
    'warn',
    [[frame('_updateCellsToRender', 'node_modules/@react-native/virtualized-lists/Lists/VirtualizedList.js', 1512, 17)], '@react-native/virtualized-lists'],
    'VirtualizedList: You have a large list that is slow to update',
    { dt: 812, prevDt: 655, contentLength: 18400 },
  );
  log(120, 'error', [[frame('componentDidCatch', 'src/components/ErrorBoundary.tsx', 24, 13), frame('callComponentDidCatch', RENDERER, 12034, 25), frame('commitRoot', RENDERER, 13530, 9)]], {
    $t: 'error',
    name: 'TypeError',
    message: "Cannot read property 'title' of undefined",
    stack:
      "TypeError: Cannot read property 'title' of undefined\n    at NoteCard (src/components/NoteCard.tsx:18:22)\n    at NotesList (src/screens/NotesList.tsx:41:9)\n    at App (src/App.tsx:27:7)",
  });
  log(400, 'log', [[frame('saveDraft', 'src/screens/NoteEditor.tsx', 88, 9)]], 'Draft saved', { id: 'note-44', words: 128, folder: 'Trips' });
  log(60, 'info', [[frame('finishSync', 'src/sync/sync.ts', 61, 7)]], 'Sync finished in 214 ms');
  log(35, 'debug', [[frame('reportCache', 'src/images/cache.ts', 40, 5)]], 'Image cache', { hits: 46, misses: 4, sizeMB: 12.6 });
  log(120, 'log', [[frame('onSearch', 'src/screens/SearchScreen.tsx', 27, 11)]], 'Search', { query: 'yuzu', results: 3 });
  return { events, sites };
}

const settings = { theme: 'system', fontSize: 16, sync: { enabled: true, wifiOnly: false }, language: 'en' };

const storage = {
  adapters: [
    { id: 'asyncStorage', label: 'AsyncStorage', readOnly: false, canClear: true },
    { id: 'mmkv', label: 'MMKV', readOnly: false, canClear: true },
  ],
  values: {
    asyncStorage: {
      '@onboarding/done': 'true',
      'recent-searches': JSON.stringify(['ryokan', 'hot spring', 'yuzu bath']),
      settings: JSON.stringify(settings),
      'draft:note-44': 'Packing list: towel, yukata, sandals, yuzu soap',
    },
    mmkv: {
      'user.session': JSON.stringify({ userId: 'u_1042', name: 'Ada', token: 'demo-token-not-real', expiresAt: '2026-11-15T09:41:00Z' }),
      'notes.lastSync': '2026-10-16T09:40:12.000Z',
      'feature.flags': JSON.stringify({ newEditor: true, sharedFolders: false }),
      'app.launchCount': '27',
    },
  },
};

/** Answers the UI's storage commands the way an app with the SDK does. */
function answerStorage(method, params) {
  const entry = (key, value) => ({ key, value, size: Buffer.byteLength(value), truncated: false });
  const values = storage.values[params?.adapter] ?? {};
  switch (method) {
    case 'list':
      return storage.adapters;
    case 'entries':
      return { entries: Object.entries(values).map(([key, value]) => entry(key, value)), total: Object.keys(values).length };
    case 'get':
      return params.key in values ? entry(params.key, values[params.key]) : null;
    default:
      throw new Error('The demo app is read-only');
  }
}

/** The web app's stores: what the page keeps itself, its IndexedDB database, a cache of its service worker. */
const IDB = { readOnly: false, canClear: true, paged: true, canAdd: false, group: 'IndexedDB · yuzu-market' };
const DROP_DB = { label: 'Delete database', warning: 'Delete the database yuzu-market with every store in it? The app loses what it kept there, until it creates the database again.' };
const webStorage = {
  adapters: [
    { id: 'localStorage', label: 'Local Storage', readOnly: false, canClear: true },
    { id: 'sessionStorage', label: 'Session Storage', readOnly: false, canClear: true },
    { id: 'cookies', label: 'Cookies', readOnly: false, canClear: true },
    { id: 'idb:["yuzu-market","cart"]', label: 'cart', ...IDB, drop: DROP_DB, note: 'version 3 · key path userId' },
    { id: 'idb:["yuzu-market","orders"]', label: 'orders', ...IDB, drop: DROP_DB, note: 'version 3 · key path day + number' },
    { id: 'idb:["yuzu-market","products"]', label: 'products', ...IDB, drop: DROP_DB, note: 'version 3 · key path id · indexes byCategory, byName' },
    {
      id: 'cache:yuzu-assets-v4',
      label: 'yuzu-assets-v4',
      group: 'Cache Storage',
      readOnly: true,
      canClear: false,
      paged: true,
      removable: true,
      columns: [
        { id: 'status', label: 'Status' },
        { id: 'type', label: 'Type' },
      ],
    },
    { id: 'serviceWorkers', label: 'Service workers', readOnly: true, canClear: false, paged: true, removable: true },
  ],
  entries: {
    localStorage: [
      ['theme', 'dark'],
      ['recentSearches', JSON.stringify(['yuzu', 'hojicha', 'mochi'])],
    ],
    'idb:["yuzu-market","products"]': [
      ['n:1', '1', { id: 1, name: 'Yuzu green tea', category: 'tea', price: 12.5, stock: 42, tags: ['citrus', 'green'] }],
      ['n:2', '2', { id: 2, name: 'Hojicha', category: 'tea', price: 9, stock: 18, tags: ['roasted'] }],
      ['n:3', '3', { id: 3, name: 'Yuzu mochi', category: 'snack', price: 7.25, stock: 64, tags: ['citrus', 'sweet'] }],
      ['n:4', '4', { id: 4, name: 'Matcha tin', category: 'tea', price: 24, stock: 7, tags: ['ceremonial'] }],
      ['n:5', '5', { id: 5, name: 'Sakura cookies', category: 'snack', price: 6.5, stock: 120, tags: ['seasonal'] }],
    ],
    'idb:["yuzu-market","orders"]': [['a:["s:2026-12-10","n:7"]', '["2026-12-10", 7]', { day: '2026-12-10', number: 7, items: [1, 3], total: 19.75 }]],
    'idb:["yuzu-market","cart"]': [['s:u_1042', 'u_1042', { userId: 'u_1042', items: [{ id: 1, qty: 1 }, { id: 3, qty: 2 }] }]],
  },
};

function answerWebStorage(method, params) {
  const rows = webStorage.entries[params?.adapter] ?? [];
  // A row of the page's own stores is a key and its text; one of IndexedDB a typed key, how it reads, and the record.
  const entry = ([key, second, record]) => {
    const value = record === undefined ? second : JSON.stringify(record);
    return { key, ...(record !== undefined && { keyLabel: second }), value, size: Buffer.byteLength(value), truncated: false };
  };
  switch (method) {
    case 'list':
      return webStorage.adapters;
    case 'entries':
      return { entries: rows.map(entry), total: rows.length };
    case 'get': {
      const row = rows.find(([key]) => key === params.key);
      return row ? entry(row) : null;
    }
    default:
      throw new Error('The demo app is read-only');
  }
}

const stateStores = [
  { id: 'redux:1', library: 'redux', label: 'shop', via: 'shim', actions: true },
  { id: 'zustand:1', library: 'zustand', label: 'ui', via: 'shim', actions: true },
  {
    id: 'tanstack-query:1',
    library: 'tanstack-query',
    label: 'QueryClient',
    via: 'client',
    actions: false,
    ops: ['refetch', 'invalidate', 'reset', 'cancel', 'remove'],
  },
  { id: 'swr:1', library: 'swr', label: 'default', via: 'cache', actions: false, ops: ['revalidate', 'clear', 'reset'] },
  { id: 'context:1', library: 'context', label: 'AuthProvider', via: 'fiber', actions: false },
];

const shopState = {
  user: { status: 'signedIn', profile: { id: 'u_1042', name: 'Ada', plan: 'pro' } },
  products: { filter: 'tea', sort: 'price' },
  cart: {
    items: [
      { id: 'tea-yuzu-01', qty: 1, price: 12.5 },
      { id: 'snack-mochi-03', qty: 2, price: 7.25 },
    ],
    total: 27,
    updatedAt: '2026-10-16T09:41:14.280Z',
  },
  checkout: { step: 'cart' },
};

const set = (path, prev, value) => ({ op: 'set', path, prev, value });
const add = (path, value) => ({ op: 'add', path, value });

// [ms after the previous change, change]
const shopChanges = [
  [9_000, { cause: 'init', action: { type: '@@INIT' }, ops: [] }],
  [520, { action: { type: 'user/login/pending' }, ops: [set(['user', 'status'], 'idle', 'pending')] }],
  [
    570,
    {
      action: { type: 'user/login/fulfilled', payload: { payload: { id: 'u_1042', name: 'Ada' } } },
      ops: [set(['user', 'status'], 'pending', 'signedIn'), add(['user', 'profile'], { id: 'u_1042', name: 'Ada', plan: 'pro' })],
    },
  ],
  [640, { action: { type: 'products/setFilter', payload: { payload: 'tea' } }, ops: [set(['products', 'filter'], 'all', 'tea')] }],
  [
    510,
    {
      action: { type: 'cart/addItem', payload: { payload: { id: 'tea-yuzu-01', qty: 1 } } },
      ops: [add(['cart', 'items', 0], { id: 'tea-yuzu-01', qty: 1, price: 12.5 }), set(['cart', 'total'], 0, 12.5)],
    },
  ],
  [2_520, { action: { type: 'products/setSort', payload: { payload: 'price' } }, ops: [set(['products', 'sort'], 'popular', 'price')] }],
  [
    520,
    {
      action: { type: 'cart/addItem', payload: { payload: { id: 'snack-mochi-03', qty: 2 } } },
      ops: [
        add(['cart', 'items', 1], { id: 'snack-mochi-03', qty: 2, price: 7.25 }),
        set(['cart', 'total'], 12.5, 27),
        set(['cart', 'updatedAt'], '2026-10-16T09:41:11.240Z', '2026-10-16T09:41:14.280Z'),
      ],
    },
  ],
  [590, { action: { type: 'checkout/start' }, ops: [set(['checkout', 'step'], 'idle', 'cart')] }],
];

const query = (key, extra) => ({ key, label: key, kind: 'query', status: 'success', fetching: false, active: true, ...extra });
const queries = [
  query('["products","tea"]', { stale: false, observers: 2, updatedAt: START + 12_010, preview: '{items, page, total}' }),
  query('["user",1042]', { stale: true, observers: 1, updatedAt: START + 10_312, preview: '{id, name, plan}' }),
  query('["user",1]', { status: 'error', observers: 1, updatedAt: START + 15_774, error: 'Request failed with status code 404' }),
];

function stateEvents() {
  const { events, add: emit } = timeline();
  for (const store of stateStores) emit(0, 'state.store', { store });
  shopChanges.forEach(([afterMs, change], index) => {
    emit(afterMs, 'state.change', { store: 'redux:1', rev: index + 1, cause: 'action', ...change });
  });
  emit(800, 'state.entries', { store: 'tanstack-query:1', upserts: queries, removed: [], reset: true });
  return events;
}

/** Answers the UI's state commands the way an app with the SDK does. */
function answerState(method, params) {
  switch (method) {
    case 'stores':
      return stateStores;
    case 'get': {
      let value = params.store === 'redux:1' ? shopState : {};
      for (const key of params.path ?? []) value = value?.[key];
      return { rev: shopChanges.length, pending: false, value: value ?? null, truncated: false };
    }
    case 'entries':
      return params.store === 'tanstack-query:1' ? { entries: queries, total: queries.length } : { entries: [], total: 0 };
    case 'entry': {
      const summary = queries.find((entry) => entry.key === params.key);
      return summary ? { summary, data: null, truncated: false } : null;
    }
    default:
      throw new Error('The demo app is read-only');
  }
}

// What the Performance tab shows for the web app: a development build of the shop, a slow hero image, a slow
// "Add to cart" and a promo banner that pushes the page down. Times named `start` are ms after the page began to load.
/**
 * The same shop as a production build, opened in Capybara's Chrome: no SDK in the page, so the session is the
 * browser's, with every request it made and what it alone knows of each: the headers on the wire and the cookies.
 */
const chromePage = {
  id: 'demo-chrome',
  appName: 'Yuzu Market',
  platform: 'web',
  sdk: { name: 'chrome', version: '0.11.0' },
  startedAt: START,
  url: 'http://localhost:4173/account',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  runtime: 'Chrome 158 · no SDK',
  plugins: ['console', 'errors', 'network', 'performance', 'storage', 'app'],
};

function chromeEvents() {
  const { events, add } = timeline();
  const site = 'http://localhost:4173';
  const sent = (extra = {}) => ({
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'en-US,en;q=0.9',
    Connection: 'keep-alive',
    Host: 'localhost:4173',
    Referer: `${site}/account`,
    'User-Agent': chromePage.userAgent,
    ...extra,
  });
  /** A file the page loads, as Chrome reports it: what it was loaded as, its priority, the headers on the wire. */
  const load = (id, resource, url, priority, type, size, duration, after = 3) => {
    add(after, 'network.request', { id, initiator: resource === 'image' ? 'image' : 'other', method: 'GET', url, headers: {}, resource, priority });
    add(1, 'network.extra', { id, requestHeaders: sent({ 'Sec-Fetch-Dest': resource === 'stylesheet' ? 'style' : resource }) });
    add(duration, 'network.response', {
      id,
      status: 200,
      statusText: 'OK',
      duration,
      headers: { 'content-type': type, 'content-length': String(size), 'cache-control': 'public, max-age=31536000, immutable' },
    });
  };
  const okJson = (id, duration, value, headers = {}) =>
    add(duration, 'network.response', { id, status: 200, statusText: 'OK', duration, headers: { 'content-type': 'application/json; charset=utf-8', ...headers }, body: json(value) });

  add(0, 'network.request', { id: 'c1', initiator: 'other', method: 'GET', url: `${site}/account`, headers: {}, resource: 'document', priority: 'VeryHigh' });
  add(1, 'network.extra', { id: 'c1', requestHeaders: sent({ Accept: 'text/html,application/xhtml+xml', 'Sec-Fetch-Dest': 'document', Cookie: 'session=s%3A9f2c41d8; cart_id=c_88' }) });
  add(9, 'network.response', { id: 'c1', status: 200, statusText: 'OK', duration: 9, headers: { 'content-type': 'text/html', 'content-length': '1184' } });
  load('c2', 'stylesheet', `${site}/assets/index-B7xq2c.css`, 'VeryHigh', 'text/css', 18_406, 4);
  load('c3', 'script', `${site}/assets/index-D9f3kA.js`, 'High', 'text/javascript', 214_532, 11);
  load('c4', 'font', `${site}/assets/inter-latin-400.woff2`, 'VeryHigh', 'font/woff2', 23_664, 6, 18);
  load('c5', 'font', `${site}/assets/inter-latin-600.woff2`, 'VeryHigh', 'font/woff2', 24_120, 6);
  load('c6', 'manifest', `${site}/manifest.webmanifest`, 'Medium', 'application/manifest+json', 412, 3);

  add(12, 'network.request', { id: 'c7', initiator: 'fetch', method: 'GET', url: `${site}/api/account`, headers: { accept: 'application/json' }, resource: 'fetch', priority: 'High' });
  add(1, 'network.extra', {
    id: 'c7',
    requestHeaders: sent({ Accept: 'application/json', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin', Cookie: 'session=s%3A9f2c41d8; cart_id=c_88' }),
    cookies: [
      { name: 'session', value: 's%3A9f2c41d8', domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Lax' },
      { name: 'cart_id', value: 'c_88', domain: 'localhost', path: '/', sameSite: 'Lax' },
      { name: 'checkout_step', value: 'shipping', domain: 'localhost', path: '/checkout', sameSite: 'Lax', blocked: ['NotOnPath'] },
    ],
  });
  add(38, 'network.extra', {
    id: 'c7',
    responseHeaders: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': 'session=s%3A4b81e0c7; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600\npromo=spring; Domain=yuzu-market.example; Path=/',
      'X-Request-Id': 'req_51c0aa',
    },
    setCookies: [
      { line: 'session=s%3A4b81e0c7; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600', name: 'session' },
      { line: 'promo=spring; Domain=yuzu-market.example; Path=/', name: 'promo', blocked: ['InvalidDomain'] },
    ],
  });
  okJson('c7', 2, { id: 'u_1042', name: 'Ada', plan: 'pro', email: 'ada@example.com', cart: { id: 'c_88', items: 2 } }, { 'cache-control': 'no-store' });

  add(6, 'network.request', { id: 'c8', initiator: 'xhr', method: 'GET', url: `${site}/api/cart/c_88`, headers: { accept: 'application/json' }, resource: 'xhr', priority: 'High' });
  add(1, 'network.extra', { id: 'c8', requestHeaders: sent({ Accept: 'application/json', 'Sec-Fetch-Dest': 'empty', Cookie: 'session=s%3A4b81e0c7; cart_id=c_88' }) });
  okJson('c8', 27, { id: 'c_88', items: [{ sku: 'tea-yuzu-01', qty: 1 }, { sku: 'snack-mochi-03', qty: 1 }], total: 19.75 });

  add(4, 'network.request', { id: 'c9', initiator: 'fetch', method: 'GET', url: `${site}/api/orders`, headers: { accept: 'application/json' }, resource: 'fetch', priority: 'High' });
  add(19, 'network.redirect', {
    id: 'c9',
    hop: {
      url: `${site}/api/orders`,
      method: 'GET',
      status: 308,
      statusText: 'Permanent Redirect',
      location: '/api/v2/orders',
      requestHeaders: sent({ Accept: 'application/json', Cookie: 'session=s%3A4b81e0c7; cart_id=c_88' }),
      responseHeaders: { Location: '/api/v2/orders', 'Content-Length': '0' },
      duration: 19,
    },
  });
  okJson('c9', 41, { orders: [{ id: 'o_3310', total: 31.5, status: 'shipped' }], page: 1 });

  for (const [id, file, size, priority, duration] of [
    ['c10', 'yuzu-tea.webp', 48_213, 'High', 64],
    ['c11', 'hojicha.webp', 39_876, 'Low', 71],
    ['c12', 'yuzu-mochi.webp', 52_110, 'Low', 80],
  ]) {
    add(5, 'network.request', { id, initiator: 'image', method: 'GET', url: `${site}/images/${file}`, headers: {}, resource: 'image', priority });
    add(1, 'network.extra', { id, requestHeaders: sent({ Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8', 'Sec-Fetch-Dest': 'image' }) });
    add(duration, 'network.response', { id, status: 200, statusText: 'OK', duration, headers: { 'content-type': 'image/webp', 'content-length': String(size) } });
  }

  add(8, 'network.request', { id: 'c13', initiator: 'fetch', method: 'GET', url: 'http://localhost:4000/api/rewards', headers: { accept: 'application/json' }, resource: 'fetch', priority: 'High' });
  add(1, 'network.extra', { id: 'c13', requestHeaders: sent({ Host: 'localhost:4000', Origin: site, Accept: 'application/json', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-site' }) });
  add(22, 'network.extra', { id: 'c13', status: 200, responseHeaders: { 'Content-Type': 'application/json', 'Content-Length': '14' } });
  add(1, 'network.error', { id: 'c13', message: 'Blocked by CORS: the answer has no Access-Control-Allow-Origin', duration: 23, cause: 'cross-origin', corsError: 'MissingAllowOriginHeader', netError: 'net::ERR_FAILED' });
  add(0, 'log', {
    level: 'error',
    source: 'browser',
    args: [
      "Access to fetch at 'http://localhost:4000/api/rewards' from origin 'http://localhost:4173' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.",
    ],
    request: 'c13',
  });

  add(20, 'ws.connect', { id: 'c14', url: 'ws://localhost:4173/api/live' });
  add(9, 'ws.open', { id: 'c14', duration: 9 });
  add(4, 'ws.message', { id: 'c14', direction: 'sent', data: { kind: 'text', text: '{"type":"subscribe","channel":"orders"}' } });
  add(160, 'ws.message', { id: 'c14', direction: 'received', data: { kind: 'text', text: '{"type":"order","id":"o_3310","status":"shipped"}' } });

  add(30, 'network.request', { id: 'c15', initiator: 'beacon', method: 'POST', url: `${site}/api/analytics`, headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: { kind: 'text', text: '{"event":"view","page":"/account"}', size: 34, contentType: 'text/plain;charset=UTF-8' }, resource: 'other', priority: 'VeryLow' });
  add(12, 'network.response', { id: 'c15', status: 204, statusText: 'No Content', duration: 12, headers: {} });
  return { events };
}

function perfEvents() {
  const site = 'http://localhost:5173';
  const events = [];
  const at = (start, kind, payload) => events.push({ ts: START + Math.round(start) + 40, kind, payload });
  const interaction = (id, start, type, target, [inputDelay, processing, presentation]) =>
    at(start + inputDelay + processing + presentation, 'perf.interaction', { id, type, target, start, duration: inputDelay + processing + presentation, inputDelay, processing, presentation });
  const script = (fn, url, invoker, start, duration, extra = {}) => ({ invoker, invokerType: 'event-listener', fn, url, start, duration, ...extra });
  const reactDom = `${site}/node_modules/.vite/deps/react-dom_client.js?v=8c1f2a`;

  at(0, 'perf.env', {
    source: 'sdk',
    build: 'development',
    timeOrigin: START,
    entryTypes: ['event', 'first-input', 'largest-contentful-paint', 'layout-shift', 'long-animation-frame', 'longtask', 'mark', 'measure', 'navigation', 'paint', 'resource'],
    react: { version: '19.2.3', profiling: true },
    profiler: { state: 'on', interval: 10 },
  });
  at(310, 'perf.navigation', { id: 0, type: 'navigate', url: `${site}/`, start: 0, timing: { requestStart: 4, responseStart: 300, responseEnd: 306, domInteractive: 690, domContentLoaded: 1_020, load: 3_060, transferSize: 1_840, protocol: 'http/1.1' } });
  at(310, 'perf.metric', { name: 'TTFB', value: 300, rating: 'good', id: 'v5-ttfb', navigation: 0, attribution: { waiting: 2, cache: 0, dns: 0, connection: 1, request: 297 } });
  at(1_200, 'perf.metric', { name: 'FCP', value: 1_200, rating: 'good', id: 'v5-fcp', navigation: 0, attribution: { ttfb: 300, toFcp: 900 } });
  at(2_900, 'perf.metric', {
    name: 'LCP',
    value: 2_900,
    rating: 'needs-improvement',
    id: 'v5-lcp',
    navigation: 0,
    attribution: {
      target: 'main.home > img.hero',
      component: 'Hero',
      source: { file: 'src/home/Hero.tsx', line: 12, column: 7 },
      url: `${site}/images/hero.jpg`,
      element: { tag: 'img', natural: [2400, 1350], shown: [1200, 675] },
      ttfb: 300,
      loadDelay: 420,
      loadDuration: 1_900,
      renderDelay: 280,
    },
  });
  at(4_100, 'perf.page', { navigation: 0, dpr: 2, viewport: 'width=device-width, initial-scale=1', elements: 1_184 });

  const modules = ['@vite/client', 'src/main.tsx', 'node_modules/.vite/deps/react.js', 'node_modules/.vite/deps/react-dom_client.js', 'src/App.tsx', 'src/routes.tsx'];
  for (let i = 0; modules.length < 118; i++) modules.push(`src/${['components', 'cart', 'catalog', 'hooks', 'styles'][i % 5]}/module-${i}.tsx`);
  const dev = modules.map((path, i) => ({ url: `${site}/${path}`, type: 'script', start: 40 + i * 6, duration: 8 + (i % 7) * 3, dev: true }));
  at(1_000, 'perf.resources', {
    entries: [
      ...dev,
      { url: `${site}/fonts/inter-var.woff2`, type: 'css', start: 360, duration: 128, dns: 0, connect: 0, waiting: 22, download: 106, transfer: 90_200, size: 90_112, protocol: 'http/1.1', status: 200 },
      { url: `${site}/images/hero.jpg`, type: 'img', start: 720, duration: 1_900, dns: 0, connect: 0, waiting: 180, download: 1_720, transfer: 1_468_006, size: 1_467_700, protocol: 'http/1.1', status: 200 },
      { url: `${site}/api/me`, type: 'fetch', start: 1_300, duration: 31, dns: 0, connect: 0, waiting: 26, download: 5, transfer: 412, size: 128, protocol: 'http/1.1', status: 200 },
      { url: 'https://api.example.dev/v1/products?category=tea', type: 'fetch', start: 1_320, duration: 648, dns: 18, connect: 67, tls: 36, waiting: 486, download: 74, transfer: 3_480, size: 9_210, protocol: 'h2', status: 200 },
      { url: `${site}/images/products/tea-01.webp`, type: 'img', start: 1_980, duration: 122, dns: 0, connect: 0, waiting: 30, download: 92, transfer: 47_100, size: 46_800, protocol: 'http/1.1', status: 200 },
    ],
  });
  at(9_000, 'perf.resources', {
    entries: [{ url: `${site}/api/save`, type: 'fetch', start: 8_790, duration: 1_210, dns: 0, connect: 0, waiting: 1_190, download: 20, transfer: 230, size: 64, protocol: 'http/1.1', status: 200 }],
  });

  at(412, 'perf.timing', { kind: 'mark', name: 'app:boot', start: 412 });
  at(1_960, 'perf.timing', { kind: 'measure', name: 'products:load', start: 1_320, duration: 640 });
  at(9_630, 'perf.timing', { kind: 'measure', name: 'save', start: 8_410, duration: 1_220, detail: { items: 3 } });

  const banner = { selector: 'main.home > div.promo-banner', component: 'PromoBanner' };
  at(2_951, 'perf.shift', { start: 2_951, value: 0.12, hadRecentInput: false, sources: [{ target: banner, from: [0, 64, 1280, 0], to: [0, 64, 1280, 96] }, { target: { selector: 'main.home > section.list', component: 'ProductList' }, from: [0, 64, 1280, 900], to: [0, 160, 1280, 900] }] });
  const thumb = { selector: 'section.list > img.product-thumb:nth-of-type(2)', component: 'ProductCard', source: { file: 'src/catalog/ProductCard.tsx', line: 22, column: 9 } };
  at(3_402, 'perf.shift', {
    start: 3_402,
    value: 0.05,
    hadRecentInput: false,
    sources: [{ target: { selector: 'section.list > div.product-card:nth-of-type(3)' }, from: [0, 400, 1_280, 200], to: [0, 610, 1_280, 200] }],
    causes: [{ kind: 'image', target: thumb, url: `${site}/images/products/tea-02.webp` }],
  });
  at(3_918, 'perf.shift', { start: 3_918, value: 0.01, hadRecentInput: false, sources: [{ target: { selector: 'footer.site-footer' }, from: [0, 1_400, 1_280, 120], to: [0, 1_412, 1_280, 120] }] });
  at(6_140, 'perf.shift', { start: 6_140, value: 0.03, hadRecentInput: true, sources: [{ target: { selector: 'section.list', component: 'ProductList' }, from: [0, 160, 1_280, 900], to: [0, 220, 1_280, 900] }] });
  at(3_920, 'perf.metric', { name: 'CLS', value: 0.18, rating: 'needs-improvement', id: 'v5-cls', navigation: 0, attribution: { target: 'main.home > div.promo-banner', time: 2_951, value: 0.12, loadState: 'complete' } });

  // Where the handler was given to the button: a file and line, as React's development build knows them.
  const save = { selector: 'button#save', text: 'Add to cart', component: 'ProductCard', handler: 'onAddToCart', source: { file: 'src/catalog/ProductCard.tsx', line: 48, column: 11 } };
  const search = { selector: 'input#search', text: 'Search teas', component: 'SearchBox', handler: 'onChange' };
  const cart = { selector: 'nav.top > a.nav-link:nth-of-type(3)', text: 'Cart', component: 'NavBar', handler: 'onClick' };
  const products = { selector: 'nav.top > a.nav-link:nth-of-type(2)', text: 'Products', component: 'NavBar', handler: 'onClick' };
  interaction(41, 8_412, 'click', save, [12, 360, 48]);
  interaction(23, 6_130, 'keydown', search, [6, 178, 48]);
  interaction(52, 10_611, 'click', cart, [5, 121, 42]);
  interaction(14, 3_512, 'click', products, [4, 92, 32]);
  interaction(60, 12_288, 'click', { selector: 'button#checkout', text: 'Checkout', component: 'CartPanel', handler: 'onCheckout' }, [3, 79, 30]);
  interaction(17, 4_215, 'click', { selector: 'section.filters > button.filter-chip:nth-of-type(2)', text: 'Green tea', component: 'FilterChips', handler: 'onToggle' }, [3, 61, 32]);
  interaction(20, 5_311, 'keydown', search, [2, 54, 32]);
  interaction(56, 11_230, 'click', { selector: 'div.qty > button.qty-plus', text: '+', component: 'Quantity', handler: 'onIncrement' }, [2, 50, 28]);
  interaction(19, 5_020, 'keydown', search, [2, 44, 26]);
  interaction(58, 11_902, 'click', { selector: 'div.qty > button.qty-plus', text: '+', component: 'Quantity', handler: 'onIncrement' }, [3, 42, 27]);
  interaction(30, 6_874, 'click', { selector: 'section.list > div.product-card:nth-of-type(1)', component: 'ProductCard', handler: 'onOpen' }, [2, 36, 26]);
  interaction(9, 2_104, 'click', { selector: 'button.menu-toggle', text: 'Menu', component: 'NavBar', handler: 'onToggle' }, [6, 34, 16]);
  interaction(47, 9_840, 'click', { selector: 'div.toast > button.toast-close', text: 'Close', component: 'Toast', handler: 'onClose' }, [2, 22, 24]);
  interaction(33, 7_402, 'click', { selector: 'input#qty', text: 'Quantity', component: 'Quantity' }, [1, 18, 21]);
  // The page's sampled call stacks during "Add to cart": totals worked out the slow way, then React's render.
  const app = (file) => `${site}/src/${file}`;
  const resources = [reactDom, app('cart/useCart.ts'), app('cart/totals.ts'), app('catalog/price.ts'), app('catalog/ProductList.tsx'), app('catalog/ProductRow.tsx')];
  const frames = [
    { name: 'dispatchDiscreteEvent', resource: 0, line: 6_602, column: 30 },
    { name: 'onAddToCart', resource: 1, line: 31, column: 24 },
    { name: 'recalculateTotals', resource: 2, line: 8, column: 26 },
    { name: 'formatPrice', resource: 3, line: 5, column: 20 },
    { name: 'renderWithHooks', resource: 0, line: 4_120, column: 25 },
    { name: 'ProductList', resource: 4, line: 14, column: 21 },
    { name: 'ProductRow', resource: 5, line: 9, column: 20 },
    { name: 'performWorkUntilDeadline', resource: 0, line: 412, column: 40 },
  ];
  const stacks = [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 1 }, { frame: 3, parent: 2 }, { frame: 7 }, { frame: 4, parent: 4 }, { frame: 5, parent: 5 }, { frame: 6, parent: 6 }];
  const ran = [-1, -1, 1, 2, 2, 3, 2, 2, 3, 2, 2, 3, 2, 3, 2, 0, 4, 5, 7, 7, 6, 7, 7, 7, 6, 7, 7, 7, 6, 7, 7, 7, 6, 7, 7, 5, 4, 7, -1, -1, -1, -1];
  at(9_400, 'perf.profile', { start: 8_392, end: 8_852, interval: 10, resources, frames, stacks, times: ran.map((_, i) => 12 + i * 10), stackOf: ran });

  at(9_000, 'perf.metric', {
    name: 'INP',
    value: 420,
    rating: 'needs-improvement',
    id: 'v5-inp',
    navigation: 0,
    attribution: { target: 'button#save', type: 'pointer', time: 8_412, inputDelay: 12, processing: 360, presentation: 48, loadState: 'complete' },
  });

  const frame = (start, duration, blocking, scripts, render = 40) =>
    at(start + duration, 'perf.frame', { type: 'loaf', start, duration, blocking, renderStart: start + duration - render, styleStart: start + duration - render + 6, scripts });
  frame(8_422, 410, 360, [
    script('dispatchDiscreteEvent', reactDom, 'DIV#root.onclick', 8_424, 288, { char: 412_330, forcedLayout: 14 }),
    script('onAddToCart', `${site}/src/cart/useCart.ts`, 'Promise.then', 8_714, 64, { invokerType: 'resolve-promise', char: 1_288 }),
  ]);
  frame(212, 260, 210, [script('', `${site}/src/main.tsx`, 'SCRIPT[type=module]', 214, 236, { invokerType: 'classic-script' })]);
  frame(6_134, 228, 178, [script('dispatchDiscreteEvent', reactDom, 'INPUT#search.onkeydown', 6_136, 182, { char: 412_330 })]);
  frame(10_615, 158, 108, [script('dispatchDiscreteEvent', reactDom, 'A.onclick', 10_616, 124, { char: 412_330 })]);
  frame(1_960, 132, 82, [script('', `${site}/src/catalog/api.ts`, 'Response.json.then', 1_961, 90, { invokerType: 'resolve-promise', char: 640 })]);
  frame(3_520, 118, 68, [script('dispatchDiscreteEvent', reactDom, 'A.onclick', 3_521, 94, { char: 412_330 })]);
  frame(1_402, 96, 46, [script('loadCategories', `${site}/src/catalog/api.ts`, 'TimerHandler:setTimeout', 1_403, 60, { invokerType: 'user-callback', char: 2_112 })]);
  frame(12_296, 96, 46, [script('dispatchDiscreteEvent', reactDom, 'BUTTON#checkout.onclick', 12_297, 80, { char: 412_330 })]);
  frame(4_220, 82, 32, [script('dispatchDiscreteEvent', reactDom, 'BUTTON.onclick', 4_221, 64, { char: 412_330 })]);

  const commit = (start, duration, components) => at(start + duration + 400, 'perf.render', { commits: [{ start, duration, components }] });
  const time = (name, self, total, count, mounts, why) => ({ name, self, total, count, ...(mounts && { mounts }), ...(why && { why }) });
  // Why a component rendered again, as the SDK sums it up over the updates it looked at (at most 50 a commit).
  const parent = (by, sampled = 1) => ({ sampled, parent: sampled, props: 0, state: 0, context: 0, by });
  const own = { sampled: 1, parent: 0, props: 0, state: 1, context: 0 };
  const prop = (name, kind, sampled = 1) => ({ sampled, parent: 0, props: sampled, state: 0, context: 0, changed: [{ name, kind, count: sampled }] });
  commit(640, 48, [time('App', 6, 48, 1, 1), time('ProductList', 22, 30, 1, 1), time('ProductCard', 12, 14, 24, 24), time('NavBar', 4, 4, 1, 1)]);
  commit(1_990, 64, [time('ProductList', 28, 58, 1), time('ProductRow', 16, 24, 1_200, 1_200), time('PriceTag', 4, 4, 1_200, 1_200), time('App', 2, 64, 1)]);
  commit(3_530, 70, [time('ProductList', 28, 66, 1, 0, prop('filter', 'value')), time('FilterChips', 6, 6, 1, 0, own), time('App', 3, 70, 1, 0, own)]);
  commit(4_230, 46, [time('FilterChips', 9, 9, 1, 0, own), time('ProductList', 22, 34, 1, 0, prop('filter', 'value')), time('App', 2, 46, 1, 0, own)]);
  for (const [start, duration] of [[5_026, 30], [5_316, 38], [6_142, 152]]) {
    commit(start, duration, [time('SearchBox', 7, 7, 1, 0, own), time('ProductList', duration - 14, duration - 9, 1, 0, prop('query', 'value')), time('App', 2, duration, 1, 0, own)]);
  }
  commit(8_452, 236, [
    time('ProductList', 180, 228, 1, 0, own),
    time('ProductRow', 36, 48, 1_200, 0, prop('onSelect', 'function', 50)),
    time('PriceTag', 12, 12, 1_200, 0, parent('ProductRow', 50)),
    time('Toolbar', 4, 4, 1, 0, parent('App')),
    time('App', 2, 236, 1, 0, own),
  ]);
  commit(10_630, 96, [time('CartPanel', 58, 84, 1, 1), time('CartLine', 22, 26, 3, 3), time('App', 2, 96, 1)]);
  const cartContext = { sampled: 1, parent: 0, props: 0, state: 0, context: 1 };
  commit(11_236, 44, [time('Quantity', 6, 6, 1, 0, own), time('CartPanel', 30, 38, 1, 0, cartContext), time('App', 1, 44, 1, 0, parent('CartProvider'))]);
  commit(11_908, 40, [time('Quantity', 5, 5, 1, 0, own), time('CartPanel', 28, 35, 1, 0, cartContext), time('App', 1, 40, 1, 0, parent('CartProvider'))]);
  commit(12_300, 70, [time('Checkout', 44, 66, 1, 1), time('App', 2, 70, 1)]);

  // A minute of samples while the monitor was open: the heap steps up when the cart opens.
  const samples = [];
  for (let i = 0; i < 60; i++) {
    const t = START + 13_000 + i * 1_000;
    const wobble = Math.sin(i * 1.7) * 0.4;
    samples.push({
      t,
      values: {
        jsHeap: Math.round((i < 41 ? 47 + i * 0.07 + wobble : 51.4 + (i - 41) * 0.05 + wobble) * 1_048_576),
        jsHeapTotal: 64 * 1_048_576,
        domNodes: i < 41 ? 4_820 : 9_640,
        fps: i === 41 ? 3 : i === 42 ? 22 : Math.round(58 + Math.sin(i) * 1.5),
      },
    });
  }
  events.push({ ts: START + 74_000, kind: 'perf.samples', payload: { source: 'page', samples } });
  return events;
}

function answerPerformance(method) {
  if (method === 'monitor') return { until: Date.now() + 15_000 };
  if (method === 'highlight') return { found: true };
  return null;
}

export const apps = {
  // One web app across the screenshots, so its State tab is filled in on every one of them.
  web: {
    session: {
      ...webApp,
      sdk: { name: '@capybara-devtools/web', version: '0.3.0' },
      plugins: ['console', 'errors', 'network', 'websocket', 'storage', 'state', 'performance'],
    },
    events: [...webEvents(), ...stateEvents(), ...perfEvents()].sort((a, b) => a.ts - b.ts).map((event, index) => ({ ...event, seq: index + 1 })),
    sites: webSites,
    answer: (method, params, plugin) =>
      plugin === 'state' ? answerState(method, params) : plugin === 'performance' ? answerPerformance(method) : plugin === 'storage' ? answerWebStorage(method, params) : null,
  },
  chrome: { session: chromePage, ...chromeEvents() },
  native: { session: nativeApp, ...nativeEvents() },
  nativeWithSdk: {
    session: { ...nativeApp, id: 'demo-native-sdk', sdk: { name: '@capybara-devtools/react-native', version: '0.1.0' } },
    ...nativeEvents(),
    answer: answerStorage,
  },
};
