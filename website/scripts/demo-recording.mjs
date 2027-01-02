// A trace of the demo shop for the Recordings scene: a press of "Add to cart" that works totals out the slow way, then
// renders, as Chrome would sample it every millisecond. Made here rather than recorded, so captures repeat exactly.

const ORIGIN = 'http://localhost:5173';
const RESOURCES = [`${ORIGIN}/node_modules/.vite/deps/react-dom_client.js`, `${ORIGIN}/src/cart/useCart.ts`, `${ORIGIN}/src/catalog/ProductRow.tsx`, `${ORIGIN}/src/cart/totals.ts`, `${ORIGIN}/src/lib/analytics.ts`, `${ORIGIN}/src/catalog/price.ts`];
const START = 7_920;
const LENGTH = 1_600;

const call = (name, resource, line, from, to, children = []) => ({ name, resource, line, from, to, children });
const react = (name, line, from, to, children) => call(name, 0, line, from, to, children);

/** Each row of the cart priced again, a little longer or shorter than the one before. */
function prices(from, to) {
  const calls = [];
  let at = from;
  for (let i = 0; at < to - 6; i++) {
    const length = 9 + ((i * 7) % 11);
    const end = Math.min(to, at + length);
    calls.push(call('lineTotal', 3, 21, at, end, [call('formatPrice', 5, 5, at + 1, end - 2, [call('format', undefined, undefined, at + 2, end - 3)])]));
    at = end + 1;
  }
  return calls;
}

function rows(from, to) {
  const calls = [];
  for (let at = from, i = 0; at < to - 4; i++) {
    const end = Math.min(to, at + 5 + ((i * 5) % 8));
    calls.push(react('beginWork', 9_012, at, end, [react('renderWithHooks', 5_529, at, end, [call('ProductRow', 2, 9, at, end - 1, [call('formatPrice', 5, 5, at + 1, end - 2)])])]));
    at = end;
  }
  return calls;
}

const CALLS = [
  call('track', 4, 8, 214, 228, [call('sendBeacon', undefined, undefined, 218, 226)]),
  react('dispatchDiscreteEvent', 16_411, 492, 952, [
    react('dispatchEvent', 16_449, 492, 952, [
      react('executeDispatch', 12_610, 494, 742, [call('onAddToCart', 1, 31, 494, 742, [call('applyCoupons', 1, 54, 498, 560, [call('matches', 1, 68, 502, 556)]), call('recalculateTotals', 3, 8, 562, 740, prices(563, 739))])]),
      react('performSyncWorkOnRoot', 14_802, 744, 950, [react('renderRootSync', 14_211, 746, 900, [react('workLoopSync', 14_240, 746, 900, rows(747, 899))]), react('commitRoot', 14_560, 902, 948, [react('commitMutationEffects', 11_470, 906, 944)])]),
    ]),
  ]),
  call('saveCart', 1, 83, 1_240, 1_262, [call('stringify', undefined, undefined, 1_243, 1_260)]),
];

/** The samples of those calls, and the trace's summary, as the server makes them. */
export function demoRecording() {
  const frames = [];
  const stacks = [];
  const known = new Map();
  const index = (list, key, make) => known.get(key) ?? known.set(key, list.push(make()) - 1).get(key);
  const times = [];
  const stackOf = [];
  for (let at = 0; at < LENGTH; at++) {
    let stack = -1;
    for (let level = CALLS; ; ) {
      const found = level.find((one) => one.from <= at && at < one.to);
      if (!found) break;
      const frame = index(frames, `f ${found.name} ${found.resource}`, () => ({ name: found.name, ...(found.resource !== undefined && { resource: found.resource, line: found.line, column: 10 }) }));
      const parent = stack;
      stack = index(stacks, `s ${parent} ${frame}`, () => ({ frame, ...(parent >= 0 && { parent }) }));
      level = found.children;
    }
    times.push(at);
    stackOf.push(stack);
  }
  const at = (file, line, name) => ({ file, line, column: 10, name });
  const own = (name, self, total, file, line, resource) => ({ name, kind: 'app', url: RESOURCES[resource], line, column: 10, at: at(file, line, name), self, total });
  return {
    view: {
      profile: { start: START, end: START + LENGTH, interval: 1, resources: RESOURCES, frames, stacks, times, stackOf },
      tasks: [[212, 18], [490, 528], [1_238, 26], ...[30, 96, 150, 320, 388, 1_080, 1_130, 1_330, 1_420, 1_500].map((start, i) => [start, 2 + (i % 4)])],
      work: { gc: [[610, 5], [702, 6], [822, 5]], style: [[954, 14]], layout: [[968, 32]], paint: [[1_001, 15], [1_264, 3]] },
    },
    payload: {
      kind: 'trace',
      state: 'done',
      start: START,
      duration: LENGTH,
      size: 6_420_000,
      file: 'capybara-trace.json',
      trace: {
        work: { script: 486, style: 14, layout: 32, paint: 18, gc: 16, other: 22 },
        tasks: [{ start: START + 490, duration: 528, work: { script: 444, gc: 16, style: 14, layout: 32, paint: 15, other: 7 }, top: own('formatPrice', 121, 224, 'src/catalog/price.ts', 5, 5) }],
        longTasks: 1,
        gc: { count: 3, duration: 16 },
        layouts: 1,
        styles: 1,
        script: 486,
        samples: LENGTH,
        interval: 1,
        functions: [own('formatPrice', 121, 224, 'src/catalog/price.ts', 5, 5)],
      },
    },
  };
}
