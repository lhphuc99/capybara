// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observePerformance, type ObserveOptions, type WebVitalsLike } from '../src/index.js';

type Entry = Record<string, any>;
type Recorded = { kind: string; payload: any };

/** Stands in for the browser's observer: tests push entries of a type to the observers watching it. */
class FakeObserver {
  static supportedEntryTypes = ['event', 'layout-shift', 'long-animation-frame', 'resource', 'navigation', 'mark', 'measure', 'soft-navigation'];
  static instances: FakeObserver[] = [];
  type: string | undefined;
  options: Record<string, unknown> = {};
  constructor(private readonly callback: (list: { getEntries(): Entry[] }) => void) {
    FakeObserver.instances.push(this);
  }
  observe(options: { type: string }) {
    this.type = options.type;
    this.options = options;
  }
  disconnect() {
    this.type = undefined;
  }
  static push(type: string, ...entries: Entry[]) {
    for (const observer of FakeObserver.instances) if (observer.type === type) observer.callback({ getEntries: () => entries });
  }
}

const teardowns: Array<() => void> = [];
beforeEach(() => {
  FakeObserver.instances = [];
  vi.stubGlobal('PerformanceObserver', FakeObserver);
  vi.useFakeTimers();
  document.body.innerHTML = '';
});
afterEach(() => {
  for (const teardown of teardowns.splice(0)) teardown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(overrides: Partial<ObserveOptions> = {}, observe: typeof observePerformance = observePerformance) {
  const events: Recorded[] = [];
  let online = true;
  const stop = observe((kind, payload) => events.push({ kind, payload }), () => online, {
    threshold: 16,
    ignore: [],
    resources: true,
    devModules: false,
    react: true,
    ...overrides,
  });
  teardowns.push(stop);
  const of = (kind: string) => events.filter((event) => event.kind === kind).map((event) => event.payload);
  return {
    events,
    of,
    stop,
    offline: () => (online = false),
    online: () => (online = true),
    flush: () => vi.advanceTimersByTime(1_000),
  };
}

const event = (name: string, interactionId: number, startTime: number, duration: number, processingStart: number, processingEnd: number, target: Element | null = null) => ({
  entryType: 'event',
  name,
  interactionId,
  startTime,
  duration,
  processingStart,
  processingEnd,
  target,
});

function button(id: string, text: string) {
  const element = document.createElement('button');
  element.id = id;
  element.textContent = text;
  document.body.append(element);
  return element;
}

describe('observePerformance', () => {
  it('takes the events of one tap together, with the three phases of its slowest part', () => {
    const run = start();
    const save = button('save', 'Save');
    FakeObserver.push('event', event('pointerdown', 7, 1000, 176, 1002.6, 1002.8, save), event('pointerup', 7, 1090, 88, 1092, 1092.2, save));
    FakeObserver.push('event', event('click', 7, 1091, 88, 1092.3, 1150, save));
    run.flush();
    expect(run.of('perf.interaction')).toEqual([
      {
        id: 7,
        type: 'click',
        target: { selector: 'button#save', text: 'Save' },
        start: 1000,
        duration: 176,
        inputDelay: 2.6,
        processing: 147.4,
        presentation: 26,
      },
    ]);
  });

  it('names the React component and handler behind the element, and never reads what is typed', () => {
    const run = start();
    const save = button('save', 'Save');
    const PerfLab = () => null;
    Object.assign(save, {
      __reactFiber$x1: { tag: 5, memoizedProps: { onClick: function onSave() {} }, return: { tag: 0, type: PerfLab, return: null } },
    });
    // The gesture's first event names the target, yet the handler found is the click's.
    const field = document.createElement('input');
    field.value = 'secret text';
    document.body.append(field);
    FakeObserver.push('event', event('pointerdown', 3, 10, 48, 11, 11.5, save), event('click', 3, 11, 48, 12, 40, save), event('keydown', 4, 100, 40, 101, 120, field));
    run.flush();
    const [click, key] = run.of('perf.interaction');
    expect(click.target).toEqual({ selector: 'button#save', text: 'Save', component: 'PerfLab', handler: 'onSave' });
    expect(key.target).toEqual({ selector: 'input' });
  });

  it('leaves the time a key or button was held down out of the interaction', () => {
    const run = start();
    const save = button('save', 'Save');
    // A key held for 300 ms: its release is handled frames later. The key press itself was quick.
    FakeObserver.push('event', event('keydown', 5, 100, 24, 100.5, 110, save));
    FakeObserver.push('event', event('keyup', 5, 400, 16, 400.2, 401, save));
    // A button held for 300 ms, whose click handler is the slow part.
    FakeObserver.push('event', event('pointerdown', 6, 1000, 16, 1001, 1002, save));
    FakeObserver.push('event', event('pointerup', 6, 1300, 320, 1300.5, 1300.6, save), event('click', 6, 1300, 320, 1301, 1600, save));
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([
      { id: 5, type: 'keydown', start: 100, duration: 24, inputDelay: 0.5, processing: 9.5, presentation: 14 },
      { id: 6, type: 'click', start: 1300, duration: 320, inputDelay: 0.5, processing: 299.5, presentation: 20 },
    ]);
  });

  it('keeps the phases within the duration when a release is handled after the paint', () => {
    const run = start();
    const save = button('save', 'Save');
    // The keydown's work took 968 ms; its keyup, sent meanwhile, was handled only after the frame was painted.
    FakeObserver.push('event', event('keydown', 7, 16_465, 968, 16_465.1, 17_400, save), event('keyup', 7, 16_466, 1_104, 17_568, 17_569.3, save));
    run.flush();
    const [interaction] = run.of('perf.interaction');
    expect(interaction).toMatchObject({ id: 7, start: 16_466, duration: 1_104 });
    expect(interaction.inputDelay + interaction.processing + interaction.presentation).toBeCloseTo(interaction.duration, 1);
  });

  it('finds the click handler of a button pressed with the keyboard', () => {
    const run = start();
    const save = button('save', 'Save');
    Object.assign(save, { __reactFiber$x1: { tag: 5, memoizedProps: { onClick: function onSave() {} }, return: null } });
    // Enter on a focused button: the key press comes first, and the click it causes is part of the same interaction.
    FakeObserver.push('event', event('keydown', 9, 10, 48, 11, 40, save), event('click', 9, 12, 40, 13, 39, save), event('keyup', 9, 60, 16, 61, 62, save));
    run.flush();
    expect(run.of('perf.interaction')).toMatchObject([{ id: 9, type: 'click', target: { selector: 'button#save', text: 'Save', handler: 'onSave' } }]);
  });

  it('names a field by its label, leaving out what is in the field', () => {
    const run = start();
    document.body.innerHTML = '<label><input type="checkbox" id="fast"> Fast version</label><label>Notes <textarea id="notes">secret text</textarea></label>';
    const box = document.querySelector('#fast')!;
    const notes = document.querySelector('#notes')!;
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, box), event('keydown', 2, 100, 40, 101, 120, notes));
    run.flush();
    const [click, key] = run.of('perf.interaction');
    expect(click.target).toEqual({ selector: 'input#fast', text: 'Fast version' });
    expect(key.target).toEqual({ selector: 'textarea#notes', text: 'Notes' });
  });

  it('describes elements without an id by their place among siblings', () => {
    const run = start();
    document.body.innerHTML = '<section class="lab"><button>One</button><button class="qty-plus">Two</button></section>';
    const second = document.querySelectorAll('button')[1]!;
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, second));
    run.flush();
    expect(run.of('perf.interaction')[0].target.selector).toBe('section.lab > button.qty-plus:nth-of-type(2)');
    expect(document.querySelector(run.of('perf.interaction')[0].target.selector)).toBe(second);
  });

  it('tells a row of a long list by its place among all of them, which the browser finds without a loop in script', () => {
    const run = start();
    document.body.innerHTML = `<ul class="rows">${'<li><button>Buy</button></li>'.repeat(150)}</ul>`;
    const row = document.querySelectorAll('li')[120]!.querySelector('button')!;
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, row));
    run.flush();
    const { selector } = run.of('perf.interaction')[0].target;
    expect(selector).toBe('ul.rows > li:nth-child(121) > button');
    expect(document.querySelector(selector)).toBe(row);
  });

  it('names the control around what the pointer hit, by its text, an icon’s alt or its label', () => {
    const run = start();
    document.body.innerHTML =
      '<div class="cards"><button class="card"><div><p class="title">Analyze</p><p>Compare scans</p></div></button></div>' +
      '<div role="menu"><div role="menuitemradio" class="item"><span>Tiếng Việt</span></div></div>' +
      '<button class="icon"><img alt="Close" src="data:,"></button>' +
      '<input class="search" placeholder="Search products">';
    const hits = [document.querySelector('.title')!, document.querySelector('.item span')!, document.querySelector('.icon img')!, document.querySelector('.search')!];
    FakeObserver.push('event', ...hits.map((hit, index) => event(index === 3 ? 'keydown' : 'click', index + 1, 10 + index * 100, 48, 12 + index * 100, 40 + index * 100, hit)));
    run.flush();
    expect(run.of('perf.interaction').map((entry) => entry.target)).toEqual([
      { selector: 'div.cards:nth-of-type(1) > button.card', text: 'Analyze Compare scans' },
      { selector: 'div:nth-of-type(2) > div.item', text: 'Tiếng Việt' },
      { selector: 'button.icon', text: 'Close' },
      { selector: 'input.search', text: 'Search products' },
    ]);
  });

  it('leaves ids a library made up out of selectors', () => {
    const run = start();
    document.body.innerHTML = '<section id="menu"><button id="radix-_r_0_" class="trigger" aria-label="Change language"><span>English</span></button><button id=":r1:">Other</button></section>';
    FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('span')), event('click', 2, 110, 48, 112, 140, document.querySelectorAll('button')[1]!));
    run.flush();
    expect(run.of('perf.interaction').map((entry) => entry.target)).toEqual([
      { selector: 'section#menu > button.trigger:nth-of-type(1)', text: 'Change language' },
      { selector: 'section#menu > button:nth-of-type(2)', text: 'Other' },
    ]);
  });

  describe('with a development build of React', () => {
    const at = (path: string) => `${location.origin}${path}`;
    /** The stack React 19 keeps of where an element was created, as Chrome formats it. */
    const written = (...frames: string[]) => ({
      stack: [
        'Error: react-stack-top-frame',
        `    at exports.jsxDEV (${at('/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:247:22')})`,
        ...frames.map((frame) => `    at ${frame}`),
        `    at Object.react_stack_bottom_frame (${at('/node_modules/.vite/deps/react-dom_client.js?v=1:18509:20')})`,
      ].join('\n'),
    });

    it('names the app’s component that uses a package’s control, where it is written, and not the package’s handler', () => {
      const run = start();
      document.body.innerHTML = '<footer><a href="/faq">FAQ</a></footer>';
      // <a onClick={handleClick}> is written by the router's Link, which Footer uses.
      const footer = { tag: 0, type: function Footer() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Component (${at('/src/pages/home.tsx:72:20')})`) };
      const link = {
        tag: 11,
        type: { displayName: 'Link', render: function LinkWithRef() {} },
        memoizedProps: { to: '/faq' },
        return: footer,
        _debugOwner: footer,
        _debugStack: written(at('/src/components/footer.tsx:52:27'), 'Array.map (<anonymous>)', `Footer (${at('/src/components/footer.tsx:38:21')})`),
      };
      const anchor = { tag: 5, type: 'a', memoizedProps: { onClick: function handleClick() {} }, return: link, _debugOwner: link, _debugStack: written(`LinkWithRef (${at('/node_modules/.vite/deps/react-router.js?v=1:9000:30')})`) };
      Object.assign(document.querySelector('a')!, { __reactFiber$x1: anchor });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('a')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'footer > a',
        text: 'FAQ',
        component: 'Footer',
        source: { url: at('/src/components/footer.tsx'), line: 52, column: 27 },
      });
    });

    it('tells where a handler was given to the component that passes it on', () => {
      const run = start();
      document.body.innerHTML = '<button class="card"><p>Analyze</p></button>';
      const onPick = function onClick() {};
      const section = { tag: 0, type: function TutorialsSection() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Component (${at('/src/pages/home.tsx:42:20')})`) };
      const card = {
        tag: 0,
        type: function TutorialCard() {},
        memoizedProps: { title: 'Analyze', onClick: onPick },
        return: section,
        _debugOwner: section,
        _debugStack: written(at('/src/components/tutorials.tsx:200:53'), 'Array.map (<anonymous>)', `TutorialsSection (${at('/src/components/tutorials.tsx:200:23')})`),
      };
      const host = { tag: 5, type: 'button', memoizedProps: { onClick: onPick }, return: card, _debugOwner: card, _debugStack: written(`TutorialCard (${at('/src/components/tutorials.tsx:143:24')})`) };
      const text = { tag: 5, type: 'p', memoizedProps: {}, return: host, _debugOwner: card, _debugStack: written(`TutorialCard (${at('/src/components/tutorials.tsx:150:12')})`) };
      Object.assign(document.querySelector('p')!, { __reactFiber$x1: text });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('p')));
      run.flush();
      // The handler is in TutorialsSection's code, at the line where it uses the card.
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'button.card',
        text: 'Analyze',
        component: 'TutorialsSection',
        handler: 'onClick',
        source: { url: at('/src/components/tutorials.tsx'), line: 200, column: 53 },
      });
    });

    it('names the component a handler is written in, and not the one that uses it', () => {
      const run = start();
      document.body.innerHTML = '<div class="row"><span>Tea</span><button class="remove">Remove</button></div>';
      const list = { tag: 0, type: function Cart() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Component (${at('/src/router.tsx:9:3')})`) };
      // The row was given an onClick of its own, for the row; its button has another, written in the row.
      const openRow = function openRow() {};
      const row: Record<string, unknown> = { tag: 0, type: function CartRow() {}, memoizedProps: { onClick: openRow }, return: list, _debugOwner: list, _debugStack: written(`Cart (${at('/src/cart/Cart.tsx:20:9')})`) };
      const root = { tag: 5, type: 'div', memoizedProps: { onClick: openRow }, return: row, sibling: null, _debugOwner: row, _debugStack: written(`CartRow (${at('/src/cart/CartRow.tsx:8:5')})`) };
      row.child = root;
      const remove = { tag: 5, type: 'button', memoizedProps: { onClick: function onRemove() {} }, return: root, _debugOwner: row, _debugStack: written(`CartRow (${at('/src/cart/CartRow.tsx:12:9')})`) };
      Object.assign(document.querySelector('.remove')!, { __reactFiber$x1: remove });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('.remove')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'div.row > button.remove',
        text: 'Remove',
        component: 'CartRow',
        handler: 'onRemove',
        source: { url: at('/src/cart/CartRow.tsx'), line: 12, column: 9 },
      });
    });

    it('takes the handler a wrapper was given when the wrapper puts its own around it', () => {
      const run = start();
      document.body.innerHTML = '<button class="btn">Save</button>';
      const page = { tag: 0, type: function CartPage() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Component (${at('/src/router.tsx:9:3')})`) };
      const kit: Record<string, unknown> = { tag: 0, type: function Button() {}, memoizedProps: { onClick: function onSave() {} }, return: page, _debugOwner: page, _debugStack: written(`CartPage (${at('/src/pages/cart.tsx:42:11')})`) };
      // The kit's button adds a ripple, then calls the onClick it was given.
      const host = { tag: 5, type: 'button', memoizedProps: { onClick: function handleClick() {} }, return: kit, sibling: null, _debugOwner: kit, _debugStack: written(`Button (${at('/src/components/ui/button.tsx:30:10')})`) };
      kit.child = host;
      Object.assign(document.querySelector('button')!, { __reactFiber$x1: host });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('button')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'button.btn',
        text: 'Save',
        component: 'CartPage',
        handler: 'onSave',
        source: { url: at('/src/pages/cart.tsx'), line: 42, column: 11 },
      });
    });

    it('passes over the app’s own thin wrapper around a package’s control, to the component that uses it', () => {
      const run = start();
      document.body.innerHTML = '<header><button class="trigger" aria-label="Change language"><span>English</span></button></header>';
      const switcher = { tag: 0, type: function LanguageSwitcher() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Header (${at('/src/components/header.tsx:131:24')})`) };
      // src/components/ui/dropdown-menu.tsx, as shadcn/ui generates it: nothing but the package's trigger.
      const wrapper: Record<string, unknown> = { tag: 0, type: function DropdownMenuTrigger() {}, memoizedProps: {}, return: switcher, _debugOwner: switcher, _debugStack: written(`LanguageSwitcher (${at('/src/components/language-switcher.tsx:92:24')})`) };
      const trigger: Record<string, unknown> = { tag: 11, type: { displayName: 'DropdownMenuTrigger' }, memoizedProps: {}, return: wrapper, sibling: null, _debugOwner: wrapper, _debugStack: written(`DropdownMenuTrigger (${at('/src/components/ui/dropdown-menu.tsx:22:10')})`) };
      wrapper.child = trigger;
      const handleEvent = function handleEvent() {};
      const primitive: Record<string, unknown> = { tag: 11, type: { displayName: 'Primitive.button' }, memoizedProps: { onPointerDown: handleEvent }, return: trigger, sibling: null, _debugOwner: trigger, _debugStack: written(`DropdownMenuTrigger (${at('/node_modules/.vite/deps/@radix-ui_react-dropdown-menu.js?v=1:820:30')})`) };
      trigger.child = primitive;
      const host = { tag: 5, type: 'button', memoizedProps: { onPointerDown: handleEvent }, return: primitive, sibling: null, _debugOwner: primitive, _debugStack: written(`Primitive.button (${at('/node_modules/.vite/deps/chunk-ABC.js?v=1:40:13')})`) };
      primitive.child = host;
      const label = { tag: 5, type: 'span', memoizedProps: {}, return: host, _debugOwner: switcher, _debugStack: written(`LanguageSwitcher (${at('/src/components/language-switcher.tsx:95:11')})`) };
      Object.assign(document.querySelector('span')!, { __reactFiber$x1: label });
      FakeObserver.push('event', event('pointerdown', 1, 10, 48, 12, 40, document.querySelector('span')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'header > button.trigger',
        text: 'Change language',
        component: 'LanguageSwitcher',
        source: { url: at('/src/components/language-switcher.tsx'), line: 92, column: 24 },
      });
    });

    it('names the component that wrote an element a package cloned, not the package’s that React takes for its owner', () => {
      const run = start();
      document.body.innerHTML = '<div class="overlay"></div>';
      // <DialogPrimitive.Overlay asChild><div className="overlay" /></DialogPrimitive.Overlay>: Radix clones the div,
      // and React then says Radix's SlotClone owns it. The stack is still that of where the app wrote it.
      // The handler is Radix's too, merged into the clone from the props SlotClone was given.
      const handleEvent = function handleEvent() {};
      const clone = { tag: 11, type: { displayName: 'Primitive.div.SlotClone', render: function SlotClone() {} }, memoizedProps: { onClick: handleEvent }, return: null, _debugOwner: null, _debugStack: written(`Slot (${at('/node_modules/.vite/deps/chunk-ABC.js?v=1:60:12')})`) };
      const overlay = { tag: 5, type: 'div', memoizedProps: { onClick: handleEvent }, return: clone, _debugOwner: clone, _debugStack: written(`DialogOverlay (${at('/src/components/ui/dialog.tsx:224:24')})`) };
      Object.assign(document.querySelector('.overlay')!, { __reactFiber$x1: overlay });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('.overlay')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'div.overlay',
        component: 'DialogOverlay',
        source: { url: at('/src/components/ui/dialog.tsx'), line: 224, column: 24 },
      });
    });

    it('keeps what React knew of an element that the press took off the page', () => {
      const run = start();
      document.body.innerHTML = '<div role="menu"><div role="menuitem" class="item">Delete</div></div>';
      const item = document.querySelector('.item')!;
      const orders = { tag: 0, type: function OrdersTable() {}, memoizedProps: {}, return: null, _debugOwner: null };
      const fiber: Record<string, unknown> = { tag: 5, type: 'div', memoizedProps: { onClick: function onDelete() {} }, return: orders, _debugOwner: orders, _debugStack: written(`OrdersTable (${at('/src/orders/OrdersTable.tsx:88:15')})`) };
      Object.assign(item, { __reactFiber$x1: fiber });
      let time = 0;
      window.addEventListener('click', (pressed) => (time = pressed.timeStamp), { once: true });
      item.dispatchEvent(new Event('click', { bubbles: true }));
      // The handler closed the menu: React takes the item off the page and empties its fiber, and only then does
      // the browser report the click, without its element.
      item.remove();
      delete (item as unknown as Record<string, unknown>).__reactFiber$x1;
      Object.assign(fiber, { memoizedProps: null, return: null, _debugOwner: null });
      FakeObserver.push('event', event('click', 1, time, 320, time + 1, time + 300, null));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'div.item',
        text: 'Delete',
        component: 'OrdersTable',
        handler: 'onDelete',
        source: { url: at('/src/orders/OrdersTable.tsx'), line: 88, column: 15 },
      });
    });

    it('tells the app’s code from a package’s where scripts cannot be mapped, and gives no place then', () => {
      const run = start();
      const pay = button('pay', 'Pay');
      document.body.insertAdjacentHTML('beforeend', '<a class="nav" href="/cart">Cart</a>');
      // Next.js with webpack runs modules through eval: their positions are not in a script the server can read.
      const module = (path: string) => `webpack-internal:///(app-pages-browser)/${path}`;
      const checkout = { tag: 0, type: function Checkout() {}, memoizedProps: {}, return: null, _debugOwner: null };
      Object.assign(pay, { __reactFiber$x1: { tag: 5, type: 'button', memoizedProps: { onClick: function onPay() {} }, return: checkout, _debugOwner: checkout, _debugStack: written(`Checkout (${module('./app/checkout.tsx:31:12')})`) } });
      const link = { tag: 11, type: { displayName: 'LinkComponent' }, memoizedProps: {}, return: checkout, _debugOwner: checkout, _debugStack: written(`Checkout (${module('./app/checkout.tsx:40:9')})`) };
      Object.assign(document.querySelector('a')!, {
        __reactFiber$x1: { tag: 5, type: 'a', memoizedProps: { onClick: function onClick() {} }, return: link, _debugOwner: link, _debugStack: written(`LinkComponent (${module('./node_modules/next/dist/client/app-dir/link.js:300:20')})`) },
      });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, pay), event('click', 2, 110, 48, 112, 140, document.querySelector('a')));
      run.flush();
      expect(run.of('perf.interaction').map((entry) => entry.target)).toEqual([
        { selector: 'button#pay', text: 'Pay', component: 'Checkout', handler: 'onPay' },
        { selector: 'a.nav', text: 'Cart', component: 'Checkout' },
      ]);
    });

    it('passes over a component that only wraps the element, as a UI kit’s button does', () => {
      const run = start();
      document.body.innerHTML = '<button class="btn">Save</button>';
      const onSave = function onSave() {};
      const page = { tag: 0, type: function CartPage() {}, memoizedProps: {}, return: null, _debugOwner: null, _debugStack: written(`Component (${at('/src/router.tsx:9:3')})`) };
      const kit: Record<string, unknown> = { tag: 0, type: function Button() {}, memoizedProps: { variant: 'primary', onClick: onSave }, return: page, _debugOwner: page, _debugStack: written(`CartPage (${at('/src/pages/cart.tsx:42:11')})`) };
      const host = { tag: 5, type: 'button', memoizedProps: { className: 'btn', onClick: onSave }, return: kit, sibling: null, _debugOwner: kit, _debugStack: written(`Button (${at('/src/components/ui/button.tsx:30:10')})`) };
      kit.child = host;
      Object.assign(document.querySelector('button')!, { __reactFiber$x1: host });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('button')));
      run.flush();
      // Where CartPage uses the button is also where it gave it the handler.
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'button.btn',
        text: 'Save',
        component: 'CartPage',
        handler: 'onSave',
        source: { url: at('/src/pages/cart.tsx'), line: 42, column: 11 },
      });
    });

    it('tells a package’s chunk from the app’s own by the name Turbopack gives it', () => {
      const run = start();
      document.body.innerHTML = '<a class="nav" href="/cart">Cart</a>';
      const page = { tag: 0, type: function Page() {}, memoizedProps: {}, return: null, _debugOwner: null };
      const link = {
        tag: 11,
        type: { displayName: 'LinkComponent' },
        memoizedProps: { href: '/cart' },
        return: page,
        _debugOwner: page,
        _debugStack: written(`Page (${at('/_next/static/chunks/examples_nextjs_app_page_tsx_0abc._.js:525:223')})`),
      };
      // Long chunk names are cut from the left, which can take the "node_" of node_modules with it.
      const anchor = { tag: 5, type: 'a', memoizedProps: { onClick: function onClick() {} }, return: link, _debugOwner: link, _debugStack: written(`LinkComponent (${at('/_next/static/chunks/1q96_modules_next_dist_client_app-dir_link_js_0def._.js:300:20')})`) };
      Object.assign(document.querySelector('a')!, { __reactFiber$x1: anchor });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, document.querySelector('a')));
      run.flush();
      expect(run.of('perf.interaction')[0].target).toEqual({
        selector: 'a.nav',
        text: 'Cart',
        component: 'Page',
        source: { url: at('/_next/static/chunks/examples_nextjs_app_page_tsx_0abc._.js'), line: 525, column: 223 },
      });
    });

    it('reads Safari’s stacks, and the file and line React 18 keeps', () => {
      const run = start();
      const save = button('save', 'Save');
      const cancel = button('cancel', 'Cancel');
      // As Safari 27 gives them: no name for React's JSX function, which is the top frame, and no header line.
      const safariStack = (...frames: string[]) => ({
        stack: [`@${at('/node_modules/.vite/deps/react_jsx-dev-runtime.js:192:88')}`, ...frames, `react_stack_bottom_frame@${at('/node_modules/.vite/deps/react-dom_client.js:12865:21')}`, `renderWithHooks@${at('/node_modules/.vite/deps/react-dom_client.js:4218:37')}`].join('\n'),
      });
      const checkout = { tag: 0, type: function Checkout() {}, memoizedProps: {}, return: null, _debugOwner: null };
      Object.assign(save, { __reactFiber$x1: { tag: 5, type: 'button', memoizedProps: { onClick: function onSave() {} }, return: checkout, _debugOwner: checkout, _debugStack: safariStack(`Checkout@${at('/src/Checkout.tsx:152:29')}`) } });
      Object.assign(cancel, {
        __reactFiber$x1: { tag: 5, type: 'button', memoizedProps: { onClick: function onCancel() {} }, return: checkout, _debugOwner: checkout, _debugSource: { fileName: '/Users/me/app/src/Checkout.tsx', lineNumber: 118, columnNumber: 7 } },
      });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, save), event('click', 2, 110, 48, 112, 140, cancel));
      run.flush();
      expect(run.of('perf.interaction').map((entry) => entry.target)).toEqual([
        { selector: 'button#save', text: 'Save', component: 'Checkout', handler: 'onSave', source: { url: at('/src/Checkout.tsx'), line: 152, column: 29 } },
        { selector: 'button#cancel', text: 'Cancel', component: 'Checkout', handler: 'onCancel', source: { file: '/Users/me/app/src/Checkout.tsx', line: 118, column: 7 } },
      ]);
    });

    it('gives no place to an element a component returned in a tail call, whose frame Safari drops', () => {
      const run = start();
      const close = button('close', 'Close');
      const safariStack = (...frames: string[]) => ({
        stack: [`@${at('/node_modules/.vite/deps/react_jsx-dev-runtime.js:192:88')}`, ...frames, `react_stack_bottom_frame@${at('/node_modules/.vite/deps/react-dom_client.js:12865:21')}`].join('\n'),
      });
      // function CloseButton() { return <button onClick={onClose}>Close</button>; } used by Dialog.
      const dialog = { tag: 0, type: function Dialog() {}, memoizedProps: {}, return: null, _debugOwner: null };
      const closeButton = { tag: 0, type: function CloseButton() {}, memoizedProps: {}, return: dialog, _debugOwner: dialog, _debugStack: safariStack(`Dialog@${at('/src/Dialog.tsx:40:31')}`) };
      Object.assign(close, { __reactFiber$x1: { tag: 5, type: 'button', memoizedProps: { onClick: function onClose() {} }, return: closeButton, _debugOwner: closeButton, _debugStack: safariStack() } });
      FakeObserver.push('event', event('click', 1, 10, 48, 12, 40, close));
      run.flush();
      // The names are still the app's; the runtime's own frame is not taken for where it was written.
      expect(run.of('perf.interaction')[0].target).toEqual({ selector: 'button#close', text: 'Close', component: 'CloseButton', handler: 'onClose' });
    });
  });

  it('remembers what a press hit when the element is gone before its timing is reported', () => {
    const run = start();
    document.body.innerHTML = '<nav id="menu"><a class="item" href="/cart">Cart</a></nav>';
    const link = document.querySelector('a')!;
    let time = 0;
    window.addEventListener('pointerdown', (pressed) => (time = pressed.timeStamp), { once: true });
    link.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    // The route changed: the link left the page, and the entry comes without its element.
    link.remove();
    // A press beside an open menu lands on the page itself.
    FakeObserver.push('event', event('pointerdown', 1, time, 320, time + 1, time + 300, null), event('pointerdown', 2, time + 500, 24, time + 501, time + 502, document.body));
    run.flush();
    expect(run.of('perf.interaction').map((entry) => entry.target)).toEqual([{ selector: 'a.item', text: 'Cart' }, { selector: 'body' }]);
  });

  it('lets go of what was pressed once its timing has had the time to come', () => {
    const run = start();
    const save = button('save', 'Save');
    let time = 0;
    window.addEventListener('pointerdown', (pressed) => (time = pressed.timeStamp), { once: true });
    save.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    save.remove();
    vi.advanceTimersByTime(21_000);
    FakeObserver.push('event', event('pointerdown', 1, time, 320, time + 1, time + 300, null));
    run.flush();
    expect(run.of('perf.interaction')[0].target).toBeUndefined();
  });

  it('drops quick interactions and events outside one, and limits a batch', () => {
    const run = start({ threshold: 40 });
    // A mouseup of the same click comes without an interaction id, as do hovers: INP leaves them out too.
    FakeObserver.push('event', event('click', 1, 10, 32, 12, 20), event('mouseup', 0, 9, 120, 10, 11), event('mouseover', 0, 60, 160, 61, 90));
    run.flush();
    expect(run.of('perf.interaction')).toEqual([]);

    const burst = Array.from({ length: 25 }, (_, i) => event('keydown', 100 + i, 1_000 + i * 10, 48 + i, 1_001 + i * 10, 1_020 + i * 10));
    FakeObserver.push('event', ...burst);
    run.flush();
    const sent = run.of('perf.interaction');
    expect(sent).toHaveLength(20);
    // The slowest are kept, in time order, and the first carries how many were skipped.
    expect(sent.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, i) => 105 + i));
    expect(sent[0].skipped).toBe(5);
    expect(sent[1].skipped).toBeUndefined();
  });

  it('holds everything until Capybara is connected, then sends it in one batch', () => {
    const run = start();
    run.offline();
    FakeObserver.push('event', event('click', 1, 10, 64, 12, 40));
    FakeObserver.push('mark', { entryType: 'mark', name: 'app:boot', startTime: 410 });
    run.flush();
    run.flush();
    expect(run.events).toEqual([]);
    run.online();
    run.flush();
    // What the page is made of was read a second after it loaded, and waited too.
    expect(run.events.map((event) => event.kind)).toEqual(['perf.page', 'perf.interaction', 'perf.timing']);
  });

  it('keeps the longest scripts of a long frame, and the frames during a slow interaction first', () => {
    const run = start();
    const script = (fn: string, duration: number) => ({ invoker: 'DIV#root.onclick', invokerType: 'event-listener', sourceURL: 'http://localhost:5173/src/App.tsx', sourceFunctionName: fn, sourceCharPosition: 120, startTime: 5_000, duration, forcedStyleAndLayoutDuration: 0, pauseDuration: 0 });
    const frames: Entry[] = Array.from({ length: 12 }, (_, i) => ({ entryType: 'long-animation-frame', startTime: i * 100, duration: 60 + i, blockingDuration: 10, renderStart: 0, styleAndLayoutStart: 0, scripts: [] }));
    frames.push({ entryType: 'long-animation-frame', startTime: 5_000, duration: 55, blockingDuration: 5, renderStart: 5_050, styleAndLayoutStart: 5_052, scripts: Array.from({ length: 12 }, (_, i) => script(`f${i}`, 6 + i)) });
    FakeObserver.push('long-animation-frame', ...frames);
    FakeObserver.push('event', event('click', 9, 4_990, 240, 4_995, 5_200));
    run.flush();
    const sent = run.of('perf.frame');
    expect(sent).toHaveLength(10);
    const during = sent.find((frame) => frame.start === 5_000);
    expect(during.scripts).toHaveLength(10);
    expect(during.scripts[0]).toEqual({ invoker: 'DIV#root.onclick', invokerType: 'event-listener', url: 'http://localhost:5173/src/App.tsx', fn: 'f11', char: 120, start: 5_000, duration: 17 });
    expect(sent[0].skipped).toBe(3);
  });

  it('sends resources in batches, marks dev-server modules, leaves out dev tools, and tells hidden timing', () => {
    const run = start({ devModules: true, ignore: [{ source: '/_next/webpack-hmr', flags: '' }] });
    const resource = (name: string, initiatorType: string, extra: Entry = {}) => ({
      entryType: 'resource',
      name,
      initiatorType,
      startTime: 10,
      duration: 30,
      domainLookupStart: 0,
      domainLookupEnd: 0,
      connectStart: 0,
      connectEnd: 0,
      secureConnectionStart: 0,
      requestStart: 12,
      responseStart: 30,
      responseEnd: 40,
      transferSize: 300,
      decodedBodySize: 1_000,
      nextHopProtocol: 'http/1.1',
      ...extra,
    });
    FakeObserver.push(
      'resource',
      resource(`${location.origin}/src/main.tsx`, 'script'),
      resource('https://cdn.example.test/hero.jpg', 'img', { requestStart: 0, responseStart: 0 }),
      resource(`${location.origin}/_next/webpack-hmr?page=/`, 'other'),
      ...Array.from({ length: 120 }, (_, i) => resource(`${location.origin}/api/item/${i}`, 'fetch')),
    );
    run.flush();
    const batches = run.of('perf.resources');
    expect(batches.map((batch) => batch.entries.length)).toEqual([100, 22]);
    const [main, hero] = batches[0].entries;
    expect(main).toMatchObject({ type: 'script', dev: true, waiting: 18, download: 10, dns: 0, transfer: 300, size: 1_000 });
    expect(hero).toEqual({ url: 'https://cdn.example.test/hero.jpg', type: 'img', start: 10, duration: 30, transfer: 300, size: 1_000, protocol: 'http/1.1' });
    expect(batches.flatMap((batch) => batch.entries).some((entry) => entry.url.includes('webpack-hmr'))).toBe(false);
  });

  it('sends the page load once, route changes as they come, and leaves out React\'s own measures', () => {
    const run = start();
    const load = { entryType: 'navigation', name: 'http://localhost:5173/', navigationId: 578, type: 'navigate', activationStart: 0, requestStart: 2, responseStart: 16.9, responseEnd: 20, domInteractive: 200, domContentLoadedEventEnd: 210, loadEventEnd: 300, domainLookupStart: 1, domainLookupEnd: 1, connectStart: 1, connectEnd: 2, transferSize: 900, nextHopProtocol: 'http/1.1' };
    FakeObserver.push('navigation', load);
    FakeObserver.push('navigation', load);
    FakeObserver.push('soft-navigation', { entryType: 'soft-navigation', name: 'http://localhost:5173/?page=1', navigationId: 585, startTime: 3_300 });
    FakeObserver.push(
      'measure',
      { entryType: 'measure', name: 'products:load', startTime: 1_320, duration: 640, detail: { count: 3 } },
      { entryType: 'measure', name: 'Render', startTime: 10, duration: 2, detail: { devtools: { track: 'Scheduler ⚛' } } },
      { entryType: 'measure', name: '​App', startTime: 10, duration: 2, detail: null },
    );
    run.flush();
    expect(run.of('perf.navigation')).toEqual([
      {
        id: 578,
        type: 'navigate',
        url: 'http://localhost:5173/',
        start: 0,
        timing: { requestStart: 2, responseStart: 16.9, responseEnd: 20, domInteractive: 200, domContentLoaded: 210, load: 300, dns: 0, connect: 1, transferSize: 900, protocol: 'http/1.1' },
      },
      { id: 585, type: 'soft-navigation', url: 'http://localhost:5173/?page=1', start: 3_300 },
    ]);
    expect(run.of('perf.timing')).toEqual([{ kind: 'measure', name: 'products:load', start: 1_320, duration: 640, detail: { count: 3 } }]);
  });

  it('turns Web Vitals into compact metrics, and gives a restore from the back/forward cache its own navigation', () => {
    const reports: Record<string, (metric: any) => void> = {};
    const options: Record<string, any> = {};
    const vitals = Object.fromEntries(
      ['onLCP', 'onINP', 'onCLS', 'onFCP', 'onTTFB'].map((name) => [
        name,
        (report: (metric: any) => void, opts: object) => {
          reports[name] = report;
          options[name] = opts;
        },
      ]),
    ) as unknown as WebVitalsLike;
    const run = start({ vitals });
    expect(options.onINP).toMatchObject({ reportAllChanges: true, durationThreshold: 16, reportSoftNavs: true });
    reports.onLCP!({ name: 'LCP', value: 2900.44, rating: 'needs-improvement', id: 'v6-1', navigationId: 578, navigationType: 'navigate', attribution: { target: 'img.hero', url: 'http://localhost:5173/hero.jpg', timeToFirstByte: 300, resourceLoadDelay: 420, resourceLoadDuration: 1_900, elementRenderDelay: 280, lcpEntry: {} } });
    reports.onLCP!({ name: 'LCP', value: 2950, rating: 'needs-improvement', id: 'v6-1', navigationId: 578, navigationType: 'navigate', attribution: { timeToFirstByte: 300, resourceLoadDelay: 420, resourceLoadDuration: 1_900, elementRenderDelay: 330 } });
    reports.onCLS!({ name: 'CLS', value: 0.18234, rating: 'needs-improvement', id: 'v6-2', navigationId: 578, navigationType: 'navigate', attribution: { largestShiftTarget: 'div.promo-banner', largestShiftTime: 2_950, largestShiftValue: 0.12 } });
    run.flush();
    expect(run.of('perf.metric')).toEqual([
      { value: 2950, rating: 'needs-improvement', id: 'v6-1', navigation: 578, name: 'LCP', attribution: { ttfb: 300, loadDelay: 420, loadDuration: 1_900, renderDelay: 330 } },
      { value: 0.1823, rating: 'needs-improvement', id: 'v6-2', navigation: 578, name: 'CLS', attribution: { target: 'div.promo-banner', time: 2_950, value: 0.12 } },
    ]);

    const restore = new Event('pageshow');
    Object.defineProperty(restore, 'persisted', { value: true });
    window.dispatchEvent(restore);
    reports.onTTFB!({ name: 'TTFB', value: 0, rating: 'good', id: 'v6-3', navigationId: 578, navigationType: 'back-forward-cache', attribution: { waitingDuration: 0, cacheDuration: 0, dnsDuration: 0, connectionDuration: 0, requestDuration: 0 } });
    run.flush();
    expect(run.of('perf.navigation').at(-1)).toMatchObject({ id: -1, type: 'back-forward-cache' });
    expect(run.of('perf.metric').at(-1)).toMatchObject({ name: 'TTFB', navigation: -1 });
  });

  it('says which component of the app renders the element that painted last, taken while it is on the page', () => {
    const reports: Record<string, (metric: any) => void> = {};
    const options: Record<string, any> = {};
    const vitals = Object.fromEntries(
      ['onLCP', 'onINP', 'onCLS', 'onFCP', 'onTTFB'].map((name) => [
        name,
        (report: (metric: any) => void, opts: object) => {
          reports[name] = report;
          options[name] = opts;
        },
      ]),
    ) as unknown as WebVitalsLike;
    const run = start({ vitals });
    document.body.innerHTML = '<main><img class="h-auto w-full" src="data:,"></main>';
    const image = document.querySelector('img')!;
    const frames = (...lines: string[]) => ({ stack: ['Error: react-stack-top-frame', `    at exports.jsxDEV (${location.origin}/node_modules/.vite/deps/react_jsx-dev-runtime.js:247:22)`, ...lines.map((line) => `    at ${line}`), '    at Object.react_stack_bottom_frame (x.js:1:1)'].join('\n') });
    const home = { tag: 0, type: function Home() {}, memoizedProps: {}, return: null, _debugOwner: null };
    // The image is all that HeroSection renders: it is still the place to change how the image loads.
    const hero: Record<string, unknown> = { tag: 0, type: function HeroSection() {}, memoizedProps: {}, return: home, _debugOwner: home, _debugStack: frames(`Home (${location.origin}/src/pages/home.tsx:30:9)`) };
    const fiber = { tag: 5, type: 'img', memoizedProps: {}, return: hero, sibling: null, _debugOwner: hero, _debugStack: frames(`HeroSection (${location.origin}/src/components/hero-section.tsx:177:25)`) };
    hero.child = fiber;
    Object.assign(image, { __reactFiber$x1: fiber });
    // web-vitals asks for the element's name as the browser reports the paint, and reports the metric later.
    const target = options.onLCP.generateTarget(image);
    expect(target).toBe('main > img.h-auto.w-full');
    image.remove();
    reports.onLCP!({ name: 'LCP', value: 448, rating: 'good', id: 'v6-1', navigationId: 7, navigationType: 'navigate', attribution: { target, url: 'http://localhost:5173/hero.png', timeToFirstByte: 6, resourceLoadDelay: 376, resourceLoadDuration: 2, elementRenderDelay: 64 } });
    run.flush();
    expect(run.of('perf.metric')[0].attribution).toEqual({
      target: 'main > img.h-auto.w-full',
      component: 'HeroSection',
      source: { url: `${location.origin}/src/components/hero-section.tsx`, line: 177, column: 25 },
      url: 'http://localhost:5173/hero.png',
      ttfb: 6,
      loadDelay: 376,
      loadDuration: 2,
      renderDelay: 64,
    });
    // INP names the control around what was pressed, as its interaction does.
    document.body.innerHTML = '<button class="save"><span>Save</span></button>';
    expect(options.onINP.generateTarget(document.querySelector('span'))).toBe('button.save');
  });

  it('records layout shifts with the elements that moved, leaving out tiny ones', () => {
    const run = start();
    const banner = document.createElement('div');
    banner.className = 'promo-banner';
    document.body.append(banner);
    const rect = (y: number) => ({ x: 0, y, width: 800, height: 120 });
    FakeObserver.push(
      'layout-shift',
      { entryType: 'layout-shift', startTime: 2_950, value: 0.12, hadRecentInput: false, sources: [{ node: banner, previousRect: rect(0), currentRect: rect(120) }] },
      { entryType: 'layout-shift', startTime: 3_000, value: 0.0004, hadRecentInput: false, sources: [] },
    );
    run.flush();
    expect(run.of('perf.shift')).toEqual([
      { start: 2_950, value: 0.12, hadRecentInput: false, sources: [{ target: { selector: 'div.promo-banner' }, from: [0, 0, 800, 120], to: [0, 120, 800, 120] }] },
    ]);
  });

  it('sends every press with what was pressed, however quick: the browser times none under 16 ms', () => {
    const run = start();
    const save = button('save', 'Save');
    save.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    save.dispatchEvent(new Event('pointerup', { bubbles: true }));
    save.dispatchEvent(new Event('click', { bubbles: true }));
    const field = document.createElement('input');
    field.setAttribute('aria-label', 'Search');
    document.body.append(field);
    field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
    // A key held down repeats: it is still one press.
    field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a', repeat: true }));
    run.flush();
    expect(run.of('perf.presses')).toEqual([
      {
        presses: [
          { type: 'pointerdown', start: expect.any(Number), target: { selector: 'button#save', text: 'Save' } },
          { type: 'keydown', start: expect.any(Number), target: { selector: 'input', text: 'Search' } },
        ],
      },
    ]);
  });

  it('stops observing on teardown', () => {
    const run = start();
    run.stop();
    FakeObserver.push('event', event('click', 1, 10, 64, 12, 40));
    run.flush();
    expect(run.events).toEqual([]);
    expect(FakeObserver.instances.every((observer) => observer.type === undefined)).toBe(true);
  });

  it('runs as rebuilt from its own source, as Capybara injects it into pages', () => {
    const rebuilt = new Function(`return (${observePerformance.toString()})`)() as typeof observePerformance;
    const run = start({}, rebuilt);
    FakeObserver.push('event', event('click', 2, 10, 64, 12, 40, button('go', 'Go')));
    run.flush();
    expect(run.of('perf.interaction')[0]).toMatchObject({ id: 2, target: { selector: 'button#go', text: 'Go' } });
  });
});

describe('what the page is made of, and why it moved', () => {
  /** Lays an element out where the test says: happy-dom lays nothing out. */
  const place = (element: Element, box: { x?: number; y: number; width: number; height: number }) => {
    const rect = { x: box.x ?? 0, y: box.y, width: box.width, height: box.height, top: box.y, left: box.x ?? 0, right: (box.x ?? 0) + box.width, bottom: box.y + box.height };
    element.getBoundingClientRect = () => rect as DOMRect;
  };
  const picture = (src: string, natural?: [number, number], attributes = '') => {
    const holder = document.createElement('div');
    holder.innerHTML = `<img src="${src}" ${attributes}>`;
    const image = holder.firstElementChild as HTMLImageElement;
    document.body.append(image);
    if (natural) Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: natural[0] }, naturalHeight: { value: natural[1] } });
    return image;
  };
  /** As a browser computes it: width and height attributes become a ratio, nothing given stays `auto`. */
  const computed = () =>
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (element: Element) => ({ aspectRatio: element.hasAttribute('width') && element.hasAttribute('height') ? 'auto 3 / 2' : 'auto', position: 'static' }) as unknown as CSSStyleDeclaration,
    );
  const resources = (...entries: Array<{ name: string; responseEnd: number }>) => vi.spyOn(performance, 'getEntriesByType').mockReturnValue(entries as unknown as PerformanceEntryList);

  beforeEach(() => {
    vi.stubGlobal('requestIdleCallback', undefined);
    computed();
  });

  it('tells what the LCP element was: lazy, its priority, its size, a preload', () => {
    const reports: Record<string, (metric: any) => void> = {};
    const vitals = Object.fromEntries(['onLCP', 'onINP', 'onCLS', 'onFCP', 'onTTFB'].map((name) => [name, (report: (metric: any) => void) => (reports[name] = report)])) as unknown as WebVitalsLike;
    const run = start({ vitals });
    document.head.innerHTML = '<link rel="preload" as="image" href="http://localhost:5173/other.jpg">';
    const hero = picture('http://localhost:5173/hero.jpg', [2400, 900], 'loading="lazy" fetchpriority="low"');
    const lcp = (element: Element, url?: string, size = 270_000) =>
      reports.onLCP!({ name: 'LCP', value: 2_900, rating: 'needs-improvement', id: 'v6-1', navigationId: 1, navigationType: 'navigate', attribution: { url, timeToFirstByte: 300, resourceLoadDelay: 900, resourceLoadDuration: 1_200, elementRenderDelay: 500, lcpEntry: { element, size } } });
    lcp(hero, 'http://localhost:5173/hero.jpg');
    run.flush();
    // The painted area at the image's own ratio: 270,000 px² at 8:3.
    expect(run.of('perf.metric')[0].attribution.element).toEqual({ tag: 'img', lazy: true, priority: 'low', sized: false, natural: [2400, 900], shown: [849, 318] });

    document.head.innerHTML = '<link rel="preload" as="image" href="http://localhost:5173/hero.jpg">';
    const sized = picture('http://localhost:5173/hero.jpg', [1200, 800], 'width="600" height="400" fetchpriority="high"');
    lcp(sized, 'http://localhost:5173/hero.jpg', 240_000);
    run.flush();
    expect(run.of('perf.metric').at(-1).attribution.element).toEqual({ tag: 'img', priority: 'high', preloaded: true, natural: [1200, 800], shown: [600, 400] });

    // A CSS background: the element is not the image.
    const banner = document.createElement('section');
    document.body.append(banner);
    lcp(banner, 'http://localhost:5173/bg.jpg');
    run.flush();
    expect(run.of('perf.metric').at(-1).attribution.element).toEqual({ tag: 'section', background: true });
  });

  it('finds the image with no size that moved the page as it loaded, by about its own height', () => {
    const run = start();
    const late = picture('http://localhost:5173/late.jpg');
    place(late, { y: 0, width: 800, height: 120 });
    const sized = picture('http://localhost:5173/sized.jpg', undefined, 'width="300" height="200"');
    place(sized, { y: 0, width: 300, height: 200 });
    const banner = document.createElement('div');
    banner.className = 'promo';
    document.body.append(banner);
    resources({ name: 'http://localhost:5173/late.jpg', responseEnd: 2_700 }, { name: 'http://localhost:5173/sized.jpg', responseEnd: 2_800 }, { name: 'http://localhost:5173/old.jpg', responseEnd: 1_000 });
    const rect = (y: number) => ({ x: 0, y, width: 800, height: 100 });
    FakeObserver.push('layout-shift', { entryType: 'layout-shift', startTime: 2_900, value: 0.15, hadRecentInput: false, sources: [{ node: banner, previousRect: rect(130), currentRect: rect(250) }] });
    run.flush();
    expect(run.of('perf.shift')[0].causes).toEqual([{ kind: 'image', target: { selector: 'img:nth-of-type(1)' }, url: 'http://localhost:5173/late.jpg' }]);

    // Moved by much more than the image's height: something else pushed it.
    FakeObserver.push('layout-shift', { entryType: 'layout-shift', startTime: 2_950, value: 0.3, hadRecentInput: false, sources: [{ node: banner, previousRect: rect(130), currentRect: rect(530) }] });
    run.flush();
    expect(run.of('perf.shift').at(-1).causes).toBeUndefined();
  });

  it('names a web font that came just before, and an animation of a layout property', () => {
    const run = start();
    const banner = document.createElement('div');
    banner.id = 'banner';
    document.body.append(banner);
    place(banner, { y: 0, width: 800, height: 60 });
    resources({ name: 'http://localhost:5173/fonts/inter.woff2', responseEnd: 1_950 });
    const animations = [{ playState: 'running', effect: { target: banner, getKeyframes: () => [{ offset: 0, marginTop: '0px' }, { offset: 1, marginTop: '40px' }] } }];
    Object.defineProperty(document, 'getAnimations', { value: () => animations, configurable: true });
    const rect = (y: number) => ({ x: 0, y, width: 800, height: 60 });
    FakeObserver.push('layout-shift', { entryType: 'layout-shift', startTime: 2_000, value: 0.002, hadRecentInput: false, sources: [{ node: banner, previousRect: rect(0), currentRect: rect(2) }] });
    run.flush();
    expect(run.of('perf.shift')[0].causes).toEqual([
      { kind: 'font', url: 'http://localhost:5173/fonts/inter.woff2' },
      { kind: 'animation', target: { selector: 'div#banner' }, property: 'margin-top' },
    ]);
    // Frame after frame moving the same element, as an animation does: one entry for the run. One after input is not.
    const frames = Array.from({ length: 7 }, (_, i) => ({ entryType: 'layout-shift', startTime: 2_100 + i * 16, value: 0.002, hadRecentInput: i === 6, sources: [{ node: banner, previousRect: rect(0), currentRect: rect(2 + i) }] }));
    FakeObserver.push('layout-shift', ...frames);
    run.flush();
    expect(run.of('perf.shift').slice(1).map((shift) => [shift.count, shift.value, shift.duration, shift.sources[0].to, Boolean(shift.causes)])).toEqual([
      [6, 0.012, 80, [0, 7, 800, 60], true],
      [undefined, 0.002, undefined, [0, 8, 800, 60], false],
    ]);

    // Causes are looked for five times a second at most; the flush moved the clock a second on.
    const others = Array.from({ length: 7 }, (_, i) => {
      const element = document.createElement('p');
      document.body.append(element);
      return { entryType: 'layout-shift', startTime: 4_000 + i * 200, value: 0.002, hadRecentInput: false, sources: [{ node: element, previousRect: rect(0), currentRect: rect(2) }] };
    });
    FakeObserver.push('layout-shift', ...others);
    run.flush();
    expect(run.of('perf.shift').slice(3).map((shift) => Boolean(shift.causes))).toEqual([true, true, true, true, true, false, false]);
    delete (document as { getAnimations?: unknown }).getAnimations;
  });

  it('reads the page once after it loaded: viewport, elements, the images worth a word, web fonts', () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1">';
    const big = picture('http://localhost:5173/big.jpg', [2400, 1600], 'width="300" height="200"');
    place(big, { y: 100, width: 300, height: 200 });
    const fine = picture('http://localhost:5173/fine.jpg', [300, 200], 'width="300" height="200"');
    place(fine, { y: 100, width: 300, height: 200 });
    const below = picture('http://localhost:5173/below.jpg', [400, 300], 'width="400" height="300"');
    place(below, { y: 5_000, width: 400, height: 300 });
    const loose = picture('http://localhost:5173/loose.jpg', [400, 300]);
    place(loose, { y: 400, width: 400, height: 300 });
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: [
        { family: '"Inter"', display: 'block', status: 'loaded' },
        { family: 'Unused', display: 'swap', status: 'unloaded' },
      ],
    });
    const run = start();
    run.flush();
    expect(run.of('perf.page')).toEqual([]);
    run.flush();
    expect(run.of('perf.page')).toEqual([
      {
        navigation: 0,
        dpr: 1,
        viewport: 'width=device-width, initial-scale=1',
        elements: document.getElementsByTagName('*').length,
        images: [
          { target: { selector: 'img:nth-of-type(1)' }, url: 'http://localhost:5173/big.jpg', natural: [2400, 1600], shown: [300, 200] },
          { target: { selector: 'img:nth-of-type(3)' }, url: 'http://localhost:5173/below.jpg', natural: [400, 300], shown: [400, 300], offscreen: true },
          { target: { selector: 'img:nth-of-type(4)' }, url: 'http://localhost:5173/loose.jpg', natural: [400, 300], shown: [400, 300], sized: false },
        ],
        fonts: [{ family: 'Inter', display: 'block', status: 'loaded' }],
      },
    ]);
    delete (document as { fonts?: unknown }).fonts;

    // A viewer asks again, at most once every 10 s.
    expect(run.stop.inspect?.()).toBe(true);
    expect(run.stop.inspect?.()).toBe(false);
    run.flush();
    expect(run.of('perf.page')).toHaveLength(2);
    vi.advanceTimersByTime(10_000);
    expect(run.stop.inspect?.()).toBe(true);
  });

  it('stops reading images at 300, and says the list is of the part read', () => {
    for (let i = 0; i < 305; i++) place(picture(`http://localhost:5173/p${i}.jpg`, [100, 100], 'width="100" height="100"'), { y: 0, width: 100, height: 100 });
    const run = start();
    run.flush();
    run.flush();
    expect(run.of('perf.page')[0]).toMatchObject({ partial: true });
    expect(run.of('perf.page')[0].images).toBeUndefined();
  });

  it('says why going back did not restore the page, and how long redirects took', () => {
    const run = start();
    FakeObserver.push('navigation', {
      entryType: 'navigation',
      name: 'http://localhost:5173/',
      navigationId: 9,
      type: 'back_forward',
      activationStart: 0,
      redirectStart: 1,
      redirectEnd: 41,
      requestStart: 50,
      responseStart: 60,
      notRestoredReasons: { reasons: [{ reason: 'unload-listener' }], children: [{ reasons: [{ reason: 'masked' }, { reason: 'unload-listener' }], children: [] }] },
    });
    run.flush();
    expect(run.of('perf.navigation')[0]).toMatchObject({ id: 9, type: 'back-forward', notRestored: ['unload-listener', 'masked'], timing: { redirect: 40 } });
  });

  it('keeps how a file was encoded and where it came from, where the browser says', () => {
    const run = start();
    const resource = (name: string, extra: Entry) => ({ entryType: 'resource', name, initiatorType: 'script', startTime: 10, duration: 20, requestStart: 0, transferSize: 300, decodedBodySize: 1_000, ...extra });
    FakeObserver.push('resource', resource('https://cdn.example.test/a.js', { contentEncoding: 'br', deliveryType: 'cache' }), resource('https://cdn.example.test/b.js', { contentEncoding: '' }), resource('https://cdn.example.test/c.js', {}));
    run.flush();
    expect(run.of('perf.resources')[0].entries.map((entry: Entry) => [entry.encoding, entry.delivery])).toEqual([
      ['br', 'cache'],
      ['', undefined],
      [undefined, undefined],
    ]);
  });
});
