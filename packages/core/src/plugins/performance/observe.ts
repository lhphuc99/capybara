import type { CodePlace, EventPayloads, PerfLcpElement, PerfPageImage, PerfShiftCause, PerfTarget } from '@capybara-devtools/protocol';
import type { FrameworkReader } from './frameworks.js';

export type PerfCollectorKind =
  | 'perf.navigation'
  | 'perf.metric'
  | 'perf.interaction'
  | 'perf.shift'
  | 'perf.frame'
  | 'perf.resources'
  | 'perf.timing'
  | 'perf.page'
  | 'perf.presses';

export type PerfEmit = <K extends PerfCollectorKind>(kind: K, payload: EventPayloads[K]) => void;

/** Stops the collector; `inspect` reads what the page is made of again, at most once every 10 s. */
export type PerfCollector = (() => void) & { inspect?: () => boolean };

type Report = (metric: any) => void;

/** The attribution build of web-vitals, imported by the SDK or loaded beside an injected collector. */
export interface WebVitalsLike {
  onLCP(report: Report, options?: object): void;
  onINP(report: Report, options?: object): void;
  onCLS(report: Report, options?: object): void;
  onFCP(report: Report, options?: object): void;
  onTTFB(report: Report, options?: object): void;
}

export interface ObserveOptions {
  /** Interactions shorter than this many ms are not sent. Event Timing reports none under 16. */
  threshold: number;
  /** URLs left out of resources: dev tools' own traffic, as patterns. */
  ignore: Array<{ source: string; flags: string }>;
  resources: boolean;
  /** Marks the modules a dev server serves one by one (Vite), so the UI can hide them. */
  devModules: boolean;
  vitals?: WebVitalsLike;
  /** For a mark's or measure's `detail`; a JSON round trip without it. */
  serialize?: (value: unknown) => unknown;
  /** Read React's fiber of an interaction's target for its component and handler. */
  react: boolean;
  /** What reads other frameworks (`readFrameworks`); empty until the page has one. */
  readers?: readonly FrameworkReader[];
}

/**
 * Observes the page's performance entries and Web Vitals and emits them as `perf.*` events, in batches once a
 * second. Callbacks only file entries; what costs (selectors, payloads) waits for the batch, so measuring adds as
 * little as it can to the interactions it measures. Self-contained: Capybara also injects it into pages without the
 * SDK through `toString()`, so it must not reference anything outside its own body.
 */
export function observePerformance(emit: PerfEmit, isConnected: () => boolean, options: ObserveOptions): PerfCollector {
  // As in @capybara-devtools/protocol (PERF_MAX_*), which this function cannot import.
  const MAX_SCRIPTS = 10;
  const MAX_URL = 512;
  const MAX_RESOURCES = 100;
  const MAX_DETAIL = 1_024;
  const FLUSH_MS = 1_000;
  /** Sent per batch; the rest are counted as skipped. */
  const PER_BATCH = { interactions: 20, frames: 10, shifts: 20, timings: 100 };
  /** Held while Capybara is not connected yet, oldest dropped first. */
  const WAITING = { resources: 2_000, other: 200 };
  /** Interactions remembered, so late entries of one still join it. */
  const REMEMBERED = 200;
  /** An interaction this slow keeps the long frames during it, past the batch's limit. */
  const SLOW = 200;
  /** Likely causes of a layout shift: at most this many, looked for at most this often a second. */
  const MAX_CAUSES = 3;
  const CAUSE_LOOKS = 5;
  /** Shifts at most this far apart that move the same elements are one run. */
  const RUN_GAP_MS = 100;
  /** Reading the page after load: images read, and time it may take, before it stops. */
  const PAGE_IMAGES = 300;
  const PAGE_BUDGET_MS = 5;
  const MAX_PAGE_IMAGES = 10;
  const MAX_PAGE_FONTS = 20;
  const INSPECT_EVERY_MS = 10_000;
  const MAX_NOT_RESTORED = 10;

  const scope = globalThis as any;
  const perf = scope.performance;
  const Observer = scope.PerformanceObserver;
  if (!perf || typeof Observer !== 'function') return () => {};
  const supported: string[] = Array.isArray(Observer.supportedEntryTypes) ? Observer.supportedEntryTypes : [];

  const round = (value: number) => Math.round(value * 10) / 10;
  const cutUrl = (url: string) => (url.length > MAX_URL ? url.slice(0, MAX_URL) : url);
  const ignored = options.ignore.map((pattern) => new RegExp(pattern.source, pattern.flags));
  const isIgnored = (url: string) =>
    ignored.some((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(url);
    });
  const pageOrigin = scope.location?.origin as string | undefined;

  // ---------------------------------------------------------------------------
  // Elements
  // ---------------------------------------------------------------------------

  const escapeIdent = (value: string) =>
    typeof scope.CSS?.escape === 'function' ? (scope.CSS.escape(value) as string) : value.replace(/[^\w-]/g, (c) => `\\${c}`);

  /** Ids a library made up (React's useId, Radix, Headless UI, MUI): they change between runs and name nothing. */
  const GENERATED_ID = /^(?:radix-|headlessui-|mui-|react-aria|rc[-_])|[:«»]|_r_\w*_?$|\d{4,}/i;

  /** Siblings past which an element's place is told by `:nth-child`. */
  const LONG_LIST = 100;
  /** Up to four levels, up to an id, with `:nth-of-type` where siblings share the tag, so it finds the element again. */
  const selectorOf = (node: any): string | undefined => {
    let element = node && node.nodeType === 1 ? node : (node?.parentElement ?? null);
    const parts: string[] = [];
    while (element && element.nodeType === 1 && parts.length < 4) {
      const tag = String(element.localName || element.nodeName || '').toLowerCase();
      if (!tag) break;
      if (tag === 'html' || tag === 'body') {
        // A press on the page itself, outside every element (beside an open menu), still has a target.
        if (parts.length === 0) parts.push(tag);
        break;
      }
      if (element.id && !GENERATED_ID.test(element.id)) {
        parts.unshift(`${tag}#${escapeIdent(element.id)}`);
        break;
      }
      let part = tag;
      // Utility classes such as Tailwind's `md:flex` would need escaping and say little.
      const classes = [...(element.classList ?? [])].filter((name: string) => /^[a-zA-Z_][\w-]*$/.test(name)).slice(0, 2);
      if (classes.length > 0) part += `.${classes.join('.')}`;
      const parent = element.parentElement;
      if (parent && parent.children.length > LONG_LIST) {
        // A long list's rows: the browser finds the place natively, where a loop over thousands of rows in script
        // costs a frame.
        part += `:nth-child(${Array.prototype.indexOf.call(parent.children, element) + 1})`;
      } else if (parent) {
        let same = 0;
        let index = 0;
        for (const child of parent.children) {
          if (child.localName !== element.localName) continue;
          same++;
          if (child === element) index = same;
        }
        if (same > 1) part += `:nth-of-type(${index})`;
      }
      parts.unshift(part);
      element = parent;
    }
    return parts.length > 0 ? parts.join(' > ').slice(0, 160) : undefined;
  };

  const clip = (text: unknown) => {
    const trimmed = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    return trimmed ? (trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed) : undefined;
  };
  const FIELD = /^(?:input|textarea|select)$/;
  /**
   * What a person presses: a click lands on the text or icon inside it. Also the only elements whose text is read:
   * other elements' text, and what is typed into fields, can be personal.
   */
  const CONTROL =
    'button, a, summary, label, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [role="treeitem"]';
  /** An element's text, its parts a space apart, without what a field inside it holds (a textarea's text). */
  const ownText = (root: any): string => {
    let text = '';
    const walk = (node: any) => {
      for (const child of node.childNodes ?? []) {
        // A label's worth is all that is kept.
        if (text.length > 120) return;
        if (child.nodeType === 3) text += ` ${child.nodeValue}`;
        else if (child.nodeType === 1 && !FIELD.test(child.localName)) walk(child);
      }
    };
    walk(root);
    return text;
  };
  const textOf = (element: any): string | undefined => {
    if (!element?.closest) return undefined;
    if (FIELD.test(element.localName)) {
      if (/^(?:submit|button|reset)$/i.test(element.type ?? '')) return clip(element.value);
      // The field's label, never what is in it.
      const label = element.labels?.[0];
      return clip(element.getAttribute('aria-label')) ?? (label ? clip(ownText(label)) : undefined) ?? clip(element.getAttribute('placeholder'));
    }
    const control = element.closest(CONTROL);
    if (!control) return undefined;
    // An icon button has no text of its own.
    return clip(control.getAttribute('aria-label')) ?? clip(ownText(control)) ?? clip(control.querySelector?.('img[alt]')?.getAttribute('alt')) ?? clip(control.getAttribute('title'));
  };

  // One gesture fires several events, the first often pointerdown: look for the handler of the whole gesture,
  // the one people write first.
  const POINTER = ['onClick', 'onPointerDown', 'onPointerUp', 'onMouseDown', 'onMouseUp', 'onTouchStart', 'onTouchEnd', 'onClickCapture'];
  const KEYBOARD = ['onKeyDown', 'onChange', 'onInput', 'onKeyUp', 'onKeyPress', 'onBeforeInput'];
  const HANDLERS: Record<string, string[]> = {
    click: POINTER,
    pointerdown: POINTER,
    pointerup: POINTER,
    mousedown: POINTER,
    mouseup: POINTER,
    auxclick: ['onAuxClick', ...POINTER],
    contextmenu: ['onContextMenu', ...POINTER],
    keydown: KEYBOARD,
    keyup: KEYBOARD,
    keypress: KEYBOARD,
    input: KEYBOARD,
    beforeinput: KEYBOARD,
  };
  /** Function, class, forwardRef and memo components. */
  const COMPONENTS = [0, 1, 11, 14, 15];
  const HOST = 5;
  const fiberOf = (element: any): any => {
    // Own keys only: `for in` would go through the hundreds of properties an element inherits when React put
    // none on it. React 17 and later; 16 used `__reactInternalInstance$`.
    for (const key of Object.keys(element)) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) return element[key];
    }
    return undefined;
  };
  const componentName = (fiber: any): string | undefined => {
    const kind = fiber?.type;
    if (!kind || typeof kind === 'string') return undefined;
    return kind.displayName || kind.name || kind.render?.displayName || kind.render?.name || kind.type?.displayName || kind.type?.name || undefined;
  };
  /** The component whose render wrote this fiber's element; a development build's. Server components' are not fibers. */
  const ownerOf = (fiber: any): any => (typeof fiber?._debugOwner?.tag === 'number' ? fiber._debugOwner : undefined);
  /** Whether `fiber` is all that `owner` renders. Either may be the other copy React keeps of the same fiber. */
  const rendersOnly = (owner: any, fiber: any): boolean => {
    const child = owner.child ?? owner.alternate?.child;
    return Boolean(child) && (child === fiber || child === fiber.alternate) && !child.sibling;
  };

  /**
   * What React knows of an element, taken when it is pressed: React empties the fibers of what a press takes off
   * the page (a menu's item, a dialog's button, a link that changes the route) before the browser reports the
   * press. Only references are taken, as this runs inside the interaction; names and places are worked out after.
   */
  interface Rendered {
    /** What handles the press, and the prop it was found under. */
    handler?: (...args: unknown[]) => unknown;
    prop?: string;
    /**
     * The element with the handler, else the one hit; then the component that wrote it, the one that wrote that, and
     * so on. Each with the props it had, and whether it is all that the next one renders.
     */
    chain: Array<{ fiber: any; props: any; only: boolean }>;
    /** The nearest component above the element, for builds that do not say who wrote what. */
    nearest?: any;
  }
  /** Of an element React did not make: what reads the framework that did, and what it took. */
  interface Foreign {
    reader: FrameworkReader;
    taken: unknown;
  }
  const readOf = (element: any, type: string): Rendered | Foreign | undefined => {
    const rendered = renderedOf(element, type);
    if (rendered || !element || typeof element !== 'object') return rendered;
    for (const reader of options.readers ?? []) {
      const taken = reader.take(element, type);
      if (taken !== undefined) return { reader, taken };
    }
    return undefined;
  };
  const renderedOf = (element: any, type: string): Rendered | undefined => {
    if (!options.react || !element || typeof element !== 'object') return undefined;
    const first = fiberOf(element);
    if (!first) return undefined;
    // Shifted elements ran no handler; only their component is looked for.
    const names = HANDLERS[type] ?? [];
    let handler: Rendered['handler'];
    let prop: string | undefined;
    let host: any;
    let nearest: any;
    for (let fiber = first, depth = 0; fiber && depth < 60 && !((handler || names.length === 0) && nearest); depth++, fiber = fiber.return) {
      if (!handler && fiber.tag === HOST) {
        const props = fiber.memoizedProps;
        for (const name of names) {
          if (typeof props?.[name] !== 'function') continue;
          handler = props[name];
          prop = name;
          host = fiber;
          break;
        }
      } else if (!nearest && COMPONENTS.includes(fiber.tag)) {
        nearest = fiber;
      }
    }
    const chain: Rendered['chain'] = [];
    for (let fiber = host ?? first; fiber && chain.length < 30; ) {
      const owner = ownerOf(fiber);
      chain.push({ fiber, props: fiber.memoizedProps, only: owner !== undefined && rendersOnly(owner, fiber) });
      fiber = owner;
    }
    return { handler, prop, chain, nearest };
  };

  /** The frames between where React records an element and the code that wrote it. */
  const JSX_RUNTIME = /(?:^|[.\s])(?:jsxDEV|jsxs?|jsxDEVImpl|createElement|cloneElement)$/;
  /** A function's name in a stack frame, without what engines put around it; a class component's is its `render`. */
  const frameName = (name: string): string | undefined => {
    const plain = name.replace(/^(?:async |new )/, '').replace(/^(?:Object|Module)\./, '').replace(/\.render$/, '');
    return /^[A-Za-z_$][\w$]*$/.test(plain) ? plain : undefined;
  };
  /**
   * Where a fiber's element was written, and by which component. React's development builds keep it: 19 as the
   * stack of the element's creation, with positions in the scripts as served; 18 as the source file and line.
   */
  const writtenAt = (fiber: any): { place: CodePlace; by?: string } | undefined => {
    const source = fiber?._debugSource;
    if (source && typeof source.fileName === 'string' && source.lineNumber > 0) {
      return { place: { file: source.fileName, line: source.lineNumber, column: source.columnNumber > 0 ? source.columnNumber : 1 } };
    }
    const stack = fiber?._debugStack?.stack;
    if (typeof stack !== 'string') return undefined;
    let place: CodePlace | undefined;
    let last: string | undefined;
    let top = true;
    for (const line of stack.split('\n').slice(0, 14)) {
      // Chrome: `at name (url:1:2)` or `at url:1:2`. Safari and Firefox: `name@url:1:2`.
      const frame = /^\s*at (?:(.*?) \()?(\S+?):(\d+):(\d+)\)?$/.exec(line) ?? /^(.*?)@(\S+?):(\d+):(\d+)$/.exec(line);
      if (!frame) continue;
      const name = frame[1] ?? '';
      // React calls a component's render from this frame: the one before it is the component. With no frame
      // before it React made the element itself, or the component returned it in a tail call, whose frame Safari
      // drops: then nothing says where it was written.
      if (/react[_-]stack[_-]bottom[_-]frame/.test(name)) return place && { place, by: last };
      // The top frame is the JSX function that made the record. Chrome names it; Safari gives it no name.
      const runtime = !place && (JSX_RUNTIME.test(name) || (top && name === '' && PACKAGE_URL.test(frame[2]!)));
      top = false;
      if (runtime) continue;
      place ??= { url: cutUrl(frame[2]!), line: Number(frame[3]), column: Number(frame[4]) };
      last = frameName(name);
    }
    // Written outside a render, or deeper in calls than the stack React keeps.
    return place && { place };
  };
  /** The name of the function a component is, which stacks have; `componentName` prefers the name it was given to show. */
  const functionName = (fiber: any): string | undefined => {
    const kind = fiber?.type;
    return (typeof kind === 'function' ? kind.name : kind?.render?.name || kind?.type?.name) || undefined;
  };
  /**
   * Packages as dev servers serve them: under node_modules (Vite, webpack), in chunks named after it (Turbopack,
   * which cuts long names down to `…next_dist_…`), and the dev server's own modules.
   */
  const PACKAGE_URL = /node_modules|next_dist_|turbopack|\/@(?:vite|react-refresh|id)\//i;
  /**
   * Whether a place is in a package rather than in the app's own code. A chunk named by a hash alone can hold
   * either, so whoever shows the place checks again where it maps to.
   */
  const inPackage = (place: CodePlace): boolean => ('file' in place ? /[\\/]node_modules[\\/]/.test(place.file) : PACKAGE_URL.test(place.url));
  /** A place whose source file the server can find: a file already, or a script of the page's own dev server. */
  const findable = (place: CodePlace): boolean => 'file' in place || place.url.startsWith(`${pageOrigin}/`);
  const hands = (props: any, handler: unknown): boolean => props !== null && typeof props === 'object' && Object.values(props).includes(handler);

  /**
   * The names and the place of what was taken from React. Development builds of React know who wrote each element,
   * which tells the app's code from a package's: a UI library's button is written by the library's component and
   * runs the library's handler, and neither says where in the app to look.
   */
  const describe = (read: Rendered | Foreign | undefined, pressed = true): Pick<PerfTarget, 'component' | 'handler' | 'source'> => {
    if (read && 'reader' in read) return read.reader.describe(read.taken);
    const rendered = read;
    const found: Pick<PerfTarget, 'component' | 'handler' | 'source'> = {};
    if (!rendered) return found;
    const { chain } = rendered;
    const nearest = componentName(rendered.nearest);
    if (nearest) found.component = nearest;
    /**
     * The component whose code a place is in: the one that wrote `chain[index]`, which is the next of the chain,
     * unless the stack names another. It does for an element a package cloned (Radix's `asChild`): React then
     * takes the package's component for its owner, though the app wrote it.
     */
    const authorOf = (index: number, by: string | undefined): { name?: string; owner: boolean } => {
      const owner = chain[index + 1]?.fiber;
      if (by && by !== functionName(owner)) return { name: by, owner: false };
      return { name: componentName(owner) ?? by, owner: owner !== undefined };
    };
    const settle = (name: string | undefined, place: CodePlace) => {
      if (name) found.component = name;
      if (findable(place)) found.source = place;
    };

    let { handler } = rendered;
    if (handler && chain.length > 0) {
      // The handler was written where the highest component that was handed it is used. A component hands the
      // same function on, or, when the element is all it renders, wraps the one it was given under the same prop.
      let at = 0;
      for (; at + 1 < chain.length && at < 12; at++) {
        const props = chain[at + 1]!.props;
        if (hands(props, handler)) continue;
        const given = chain[at]!.only && rendered.prop ? props?.[rendered.prop] : undefined;
        if (typeof given !== 'function') break;
        handler = given;
      }
      found.handler = handler!.name || 'anonymous';
      const written = writtenAt(chain[at]!.fiber);
      // Nothing tells whose code it is: a production build, or a React that keeps no such record.
      if (!written) return found;
      if (!inPackage(written.place)) {
        settle(authorOf(at, written.by).name, written.place);
        return found;
      }
      // A package's own handler (a menu's trigger, a router's link) says nothing about the app.
      delete found.handler;
    }
    // Else the first place in the app's own code, going up through who wrote what.
    for (let index = 0; index < chain.length; index++) {
      let written = writtenAt(chain[index]!.fiber);
      if (!written || inPackage(written.place)) continue;
      let author = authorOf(index, written.by);
      // A component that renders nothing but this, as the app's own wrapper around a UI kit's control, names less
      // than the component that uses it. Not for an element that painted or moved: that one is changed where it
      // is written.
      for (let hops = 0; pressed && hops < 4 && author.owner && chain[index]!.only; hops++) {
        const above = writtenAt(chain[index + 1]!.fiber);
        if (!above || inPackage(above.place)) break;
        index++;
        written = above;
        author = authorOf(index, written.by);
      }
      settle(author.name, written.place);
      break;
    }
    return found;
  };

  const elementOf = (node: any): any => (node?.nodeType === 1 ? node : node?.parentElement);
  /** An interaction is named by the control, not by the text or icon inside it that the pointer hit. */
  const controlOf = (node: any): any => {
    const element = elementOf(node);
    return element?.closest?.(CONTROL) ?? element;
  };
  /**
   * Whether the page gave an image, video or iframe its size, so it has its room before it loads: width and height
   * attributes (which become a ratio, `auto 300 / 200`), an `aspect-ratio`, or both sizes inline. A size set by a
   * stylesheet class reads as none.
   */
  const hasSize = (element: any): boolean => {
    if (element.hasAttribute?.('width') && element.hasAttribute?.('height')) return true;
    if (element.style?.width && element.style?.height) return true;
    // Last, as it can make the browser work out styles: an aspect-ratio from a stylesheet.
    try {
      return scope.getComputedStyle(element).aspectRatio !== 'auto';
    } catch {
      return true;
    }
  };

  const lazyOf = (element: any): boolean => String(element.loading || element.getAttribute?.('loading') || '').toLowerCase() === 'lazy';

  /** `rendered` is what was taken from the framework when the element was pressed; without it, it is read now. */
  const targetOf = (node: any, type: string, rendered?: Rendered | Foreign): PerfTarget | undefined => {
    const hit = elementOf(node);
    const element = type === 'shift' ? hit : controlOf(hit);
    const selector = selectorOf(element);
    if (!selector) return undefined;
    // A handler can sit on an element inside the control, so React is read from what was hit.
    const target: PerfTarget = { selector, ...describe(rendered ?? readOf(hit, type), type !== 'shift') };
    const text = textOf(element);
    if (text) target.text = text;
    return target;
  };

  // ---------------------------------------------------------------------------
  // Queues, filed by observers and sent in batches
  // ---------------------------------------------------------------------------

  /** One event of an interaction, as Event Timing reports it. */
  interface InteractionEvent {
    start: number;
    duration: number;
    processingStart: number;
    processingEnd: number;
  }
  interface Interaction {
    id: number;
    type: string;
    rank: number;
    target?: PerfTarget;
    /** A tap has pointerdown, pointerup and click; a key press keydown and keyup. */
    events: InteractionEvent[];
    changed: boolean;
  }
  /** Events kept per interaction, the longest ones: a key held down repeats. */
  const MAX_EVENTS = 8;
  /** Which event names an interaction: what it is to the person, over what began it. */
  const RANK: Record<string, number> = { click: 6, keydown: 5, pointerup: 4, keyup: 3, pointerdown: 2, input: 1 };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sentNavigation = false;
  let restoreId = 0;
  let restored = 0;
  /** The navigation the page is in now, which what it is made of belongs to. */
  let current = 0;
  let page: EventPayloads['perf.page'] | undefined;
  const interactions = new Map<number, Interaction>();
  const navigations: Array<EventPayloads['perf.navigation']> = [];
  const metrics = new Map<string, EventPayloads['perf.metric']>();
  let shifts: Array<EventPayloads['perf.shift']> = [];
  let frames: Array<EventPayloads['perf.frame'] & { type: 'loaf' }> = [];
  let timings: Array<EventPayloads['perf.timing']> = [];
  let resources: Array<EventPayloads['perf.resources']['entries'][number]> = [];
  const skipped = { interactions: 0, frames: 0, shifts: 0, timings: 0, resources: 0, presses: 0 };
  const observers: any[] = [];

  const schedule = () => {
    if (!stopped && timer === undefined) timer = setTimeout(flush, FLUSH_MS);
  };

  const observe = (type: string, handle: (entries: any[]) => void, extra: Record<string, unknown> = {}) => {
    if (!supported.includes(type)) return;
    try {
      const observer = new Observer((list: any) => {
        if (stopped) return;
        try {
          handle(list.getEntries());
          schedule();
        } catch {
          // never surface SDK failures to the app
        }
      });
      observer.observe({ type, buffered: true, ...extra });
      observers.push(observer);
    } catch {
      // an entry type the browser lists but refuses
    }
  };

  /**
   * What the latest presses hit. By the time the browser reports an event's timing, its element can be gone from
   * the page (a menu item that closed its menu, a link that changed the route): the entry then names none, and
   * React has emptied its fibers.
   */
  interface Press {
    type: string;
    time: number;
    target: any;
    rendered?: Rendered | Foreign;
  }
  const pressed: Press[] = [];
  const PRESSES = ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup'];
  const MAX_PRESSES = 24;
  /** Longer than an interaction takes to be reported, which is once its frame is painted. */
  const KEEP_PRESS_MS = 10_000;
  let sweep: ReturnType<typeof setTimeout> | undefined;
  /** Lets go of the elements, so that what a press took off the page can be collected. */
  const forget = () => {
    sweep = undefined;
    const stale = perf.now() - KEEP_PRESS_MS;
    while (pressed.length > 0 && pressed[0]!.time < stale) pressed.shift();
    if (pressed.length > 0 && !stopped) sweep = setTimeout(forget, KEEP_PRESS_MS);
  };
  /** Presses to send, a press by where it began: the browser times none under 16 ms, a baseline needs them all. */
  let starts: Press[] = [];
  const remember = (event: any) => {
    if (stopped) return;
    try {
      const target = event.target;
      const last = pressed[pressed.length - 1];
      // The events of one press hit the same element and look for the same handlers.
      const same = last !== undefined && last.target === target && HANDLERS[last.type] === HANDLERS[event.type];
      const press = { type: event.type, time: event.timeStamp, target, rendered: same ? last.rendered : readOf(elementOf(target), event.type) };
      pressed.push(press);
      if (pressed.length > MAX_PRESSES) pressed.shift();
      if (sweep === undefined) sweep = setTimeout(forget, KEEP_PRESS_MS);
      if ((event.type === 'pointerdown' || event.type === 'keydown') && !event.repeat) {
        starts.push(press);
        if (starts.length > WAITING.other) {
          skipped.presses += starts.length - WAITING.other;
          starts = starts.slice(-WAITING.other);
        }
        schedule();
      }
    } catch {
      // never surface SDK failures to the app
    }
  };
  for (const name of PRESSES) scope.addEventListener?.(name, remember, { capture: true, passive: true });
  /** An entry starts at its event's time stamp. */
  const pressedAt = (type: string, time: number): Press | undefined => {
    for (let index = pressed.length - 1; index >= 0; index--) {
      const press = pressed[index]!;
      if (press.type === type && Math.abs(press.time - time) < 2) return press;
    }
    return undefined;
  };

  observe(
    'event',
    (entries) => {
      for (const entry of entries) {
        // INP counts taps, clicks and key presses; the other events of a gesture (mouseup…) come without an id.
        const id = entry.interactionId as number;
        if (!id) continue;
        let item = interactions.get(id);
        if (!item) {
          item = { id, type: entry.name, rank: RANK[entry.name] ?? 0, events: [], changed: true };
          interactions.set(id, item);
          if (interactions.size > REMEMBERED) interactions.delete(interactions.keys().next().value!);
        } else if ((RANK[entry.name] ?? 0) > item.rank) {
          item.type = entry.name;
          item.rank = RANK[entry.name] ?? 0;
        }
        const part = { start: entry.startTime, duration: entry.duration, processingStart: entry.processingStart, processingEnd: entry.processingEnd };
        if (item.events.length < MAX_EVENTS) {
          item.events.push(part);
          item.changed = true;
        } else {
          let shortest = 0;
          for (let i = 1; i < item.events.length; i++) if (item.events[i]!.duration < item.events[shortest]!.duration) shortest = i;
          if (part.duration > item.events[shortest]!.duration) {
            item.events[shortest] = part;
            item.changed = true;
          }
        }
        const press = pressedAt(entry.name, entry.startTime);
        const node = entry.target ?? press?.target;
        // The element may leave the page before the batch, so it is described now.
        if (!item.target && node) item.target = targetOf(node, entry.name, press?.rendered);
        // Enter or Space on a button runs its click handler, which the names looked for at the key press miss.
        else if (entry.name === 'click' && item.target && !item.target.handler && node) {
          const react = describe(press?.rendered ?? readOf(elementOf(node), 'click'));
          if (react.handler) Object.assign(item.target, react);
        }
      }
    },
    { durationThreshold: Math.max(16, options.threshold) },
  );

  // ---------------------------------------------------------------------------
  // Why the page moved: the browser tells what moved, the page what had just changed
  // ---------------------------------------------------------------------------

  /** Web fonts as they finished loading: the event comes after the shift a font made, and is matched afterwards. */
  const fontsLoaded: Array<{ family: string; at: number }> = [];
  const onFontsLoaded = (event: any) => {
    for (const face of event.fontfaces ?? []) fontsLoaded.push({ family: String(face.family ?? '').replace(/^["']|["']$/g, ''), at: perf.now() });
    if (fontsLoaded.length > 10) fontsLoaded.splice(0, fontsLoaded.length - 10);
  };
  scope.document?.fonts?.addEventListener?.('loadingdone', onFontsLoaded);
  const FONT_FILE = /\.(?:woff2?|ttf|otf)(?:[?#]|$)/i;
  /** Keyframe properties that change layout, as `getKeyframes()` names them. */
  const LAYOUT_PROPERTY = /^(?:top|left|right|bottom|inset|(?:min|max)?(?:width|height)|margin|padding|fontSize|lineHeight|border\w*Width)/i;
  let looks: number[] = [];

  /**
   * What likely moved the page, looked for as the shift arrives, while the page is as the shift left it: media with
   * no size given that finished loading in the 500 ms before, above what moved, by about its own height; a web font
   * that finished then; an animation of a layout property on or above what moved.
   */
  const causesOf = (entry: any): PerfShiftCause[] | undefined => {
    const now = perf.now();
    // An animation moves the page a little every frame: a few looks a second say enough.
    looks = looks.filter((time) => now - time < 1_000);
    if (looks.length >= CAUSE_LOOKS) return undefined;
    looks.push(now);
    const moved = [...(entry.sources ?? [])].filter((source: any) => source.previousRect && source.currentRect);
    if (moved.length === 0) return undefined;
    const top = Math.min(...moved.map((source: any) => source.previousRect.y));
    const down = Math.max(0, ...moved.map((source: any) => source.currentRect.y - source.previousRect.y));
    const across = Math.max(0, ...moved.map((source: any) => source.currentRect.x - source.previousRect.x));
    const start = entry.startTime;
    const causes: PerfShiftCause[] = [];
    const media: Array<{ cause: PerfShiftCause; width: number; height: number }> = [];
    let elements: any[] | undefined;
    for (const resource of perf.getEntriesByType?.('resource') ?? []) {
      if (resource.responseEnd > start + 1 || resource.responseEnd < start - 500) continue;
      const url = String(resource.name);
      if (FONT_FILE.test(url)) {
        if (causes.some((cause) => cause.kind === 'font')) continue;
        const family = fontsLoaded.find((font) => font.at >= start - 500)?.family;
        causes.push({ kind: 'font', url: cutUrl(url), ...(family && { family }) });
        continue;
      }
      elements ??= [...(scope.document?.querySelectorAll?.('img,iframe,video') ?? [])].slice(0, 200);
      const element = elements.find((item) => (item.currentSrc || item.src) === url);
      if (!element || hasSize(element)) continue;
      const position = scope.getComputedStyle?.(element)?.position;
      if (position === 'fixed' || position === 'absolute') continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || box.top > top + 1) continue;
      const kind = element.localName === 'img' ? 'image' : (element.localName as 'iframe' | 'video');
      const target = targetOf(element, 'shift');
      media.push({ cause: { kind, ...(target && { target }), url: cutUrl(url) }, width: box.width, height: box.height });
    }
    // It pushed what moved by about its own height, or with the others by their heights together.
    const near = (distance: number, size: number) => size > 0 && Math.abs(distance - size) <= size * 0.15;
    const together = media.reduce((total, item) => total + item.height, 0);
    for (const item of media) if (near(down, item.height) || near(down, together) || near(across, item.width)) causes.push(item.cause);
    for (const animation of (scope.document?.getAnimations?.() ?? []).slice(0, 20)) {
      const element = animation.effect?.target;
      if (!element || animation.playState !== 'running') continue;
      const property = (animation.effect.getKeyframes?.() ?? []).flatMap((frame: any) => Object.keys(frame)).find((key: string) => LAYOUT_PROPERTY.test(key));
      if (!property) continue;
      const holds = moved.some((source: any) => source.node && (element === source.node || element.contains?.(source.node)));
      if (!holds && element.getBoundingClientRect().top > top + 1) continue;
      const target = targetOf(element, 'shift');
      causes.push({ kind: 'animation', ...(target && { target }), property: property.replace(/[A-Z]/g, (letter: string) => `-${letter.toLowerCase()}`) });
    }
    return causes.length > 0 ? causes.slice(0, MAX_CAUSES) : undefined;
  };

  observe('layout-shift', (entries) => {
    for (const entry of entries) {
      if (entry.value < 0.001) continue;
      const rect = (box: any) => (box ? ([round(box.x), round(box.y), round(box.width), round(box.height)] as [number, number, number, number]) : undefined);
      let causes: PerfShiftCause[] | undefined;
      try {
        // A shift right after input is the page answering it, and counts for nothing.
        if (!entry.hadRecentInput) causes = causesOf(entry);
      } catch {
        causes = undefined;
      }
      const shift: EventPayloads['perf.shift'] = {
        start: round(entry.startTime),
        value: Math.round(entry.value * 10_000) / 10_000,
        hadRecentInput: Boolean(entry.hadRecentInput),
        sources: (entry.sources ?? []).slice(0, 3).map((source: any) => ({
          target: source.node ? targetOf(source.node, 'shift') : undefined,
          from: rect(source.previousRect),
          to: rect(source.currentRect),
        })),
        ...(causes && { causes }),
      };
      // An animation moves the same elements a little every frame: one entry for the run, while it is not sent.
      const last = shifts.at(-1);
      const moved = (one: EventPayloads['perf.shift']) => one.sources.map((source) => source.target?.selector ?? '').join('|');
      if (last && last.hadRecentInput === shift.hadRecentInput && shift.start - (last.start + (last.duration ?? 0)) <= RUN_GAP_MS && moved(last) === moved(shift)) {
        last.value = Math.round((last.value + shift.value) * 10_000) / 10_000;
        last.count = (last.count ?? 1) + 1;
        last.duration = round(shift.start - last.start);
        shift.sources.forEach((source, index) => {
          if (last.sources[index]) last.sources[index].to = source.to;
        });
        for (const cause of shift.causes ?? []) {
          const known = (last.causes ??= []).some((one) => one.kind === cause.kind && one.url === cause.url && one.target?.selector === cause.target?.selector && one.property === cause.property);
          if (!known && last.causes.length < MAX_CAUSES) last.causes.push(cause);
        }
      } else {
        shifts.push(shift);
      }
    }
    if (shifts.length > WAITING.other) shifts = shifts.slice(-WAITING.other);
  });

  observe('long-animation-frame', (entries) => {
    for (const entry of entries) {
      const scripts = [...(entry.scripts ?? [])]
        .sort((a: any, b: any) => b.duration - a.duration)
        .slice(0, MAX_SCRIPTS)
        .map((script: any) => ({
          invoker: String(script.invoker ?? ''),
          invokerType: String(script.invokerType ?? ''),
          ...(script.sourceURL && { url: cutUrl(script.sourceURL) }),
          ...(script.sourceFunctionName && { fn: script.sourceFunctionName }),
          ...(script.sourceCharPosition >= 0 && { char: script.sourceCharPosition }),
          start: round(script.startTime),
          duration: round(script.duration),
          ...(script.forcedStyleAndLayoutDuration > 0 && { forcedLayout: round(script.forcedStyleAndLayoutDuration) }),
          ...(script.pauseDuration > 0 && { pause: round(script.pauseDuration) }),
        }));
      frames.push({
        type: 'loaf',
        start: round(entry.startTime),
        duration: round(entry.duration),
        blocking: round(entry.blockingDuration ?? 0),
        ...(entry.renderStart > 0 && { renderStart: round(entry.renderStart) }),
        ...(entry.styleAndLayoutStart > 0 && { styleStart: round(entry.styleAndLayoutStart) }),
        scripts,
      });
    }
    if (frames.length > WAITING.other) frames = frames.slice(-WAITING.other);
  });

  if (options.resources) {
    observe('resource', (entries) => {
      for (const entry of entries) {
        const url = String(entry.name);
        if (isIgnored(url)) continue;
        // Steps are 0 when the server did not allow timing (another origin without Timing-Allow-Origin).
        const steps = entry.requestStart > 0;
        const type = String(entry.initiatorType || 'other');
        let dev = false;
        if (options.devModules && (type === 'script' || type === 'other' || type === 'link' || type === 'css')) {
          try {
            dev = new URL(url, scope.location?.href).origin === pageOrigin;
          } catch {
            dev = false;
          }
        }
        resources.push({
          url: cutUrl(url),
          type,
          start: round(entry.startTime),
          duration: round(entry.duration),
          ...(steps && {
            dns: round(entry.domainLookupEnd - entry.domainLookupStart),
            connect: round(entry.connectEnd - entry.connectStart),
            ...(entry.secureConnectionStart > 0 && { tls: round(entry.connectEnd - entry.secureConnectionStart) }),
            waiting: round(entry.responseStart - entry.requestStart),
            download: round(entry.responseEnd - entry.responseStart),
            ...(entry.workerStart > 0 && { worker: round(Math.max(0, entry.fetchStart - Math.max(entry.workerStart, entry.startTime))) }),
          }),
          ...(typeof entry.transferSize === 'number' && { transfer: entry.transferSize }),
          ...(typeof entry.decodedBodySize === 'number' && entry.decodedBodySize > 0 && { size: entry.decodedBodySize }),
          ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }),
          ...(entry.responseStatus > 0 && { status: entry.responseStatus }),
          ...(entry.renderBlockingStatus === 'blocking' && { renderBlocking: true }),
          // Empty when the file came as it is; missing where the browser does not say.
          ...(typeof entry.contentEncoding === 'string' && { encoding: entry.contentEncoding }),
          ...(entry.deliveryType && { delivery: String(entry.deliveryType) }),
          ...(dev && { dev: true }),
        });
      }
      if (resources.length > WAITING.resources) {
        skipped.resources += resources.length - WAITING.resources;
        resources = resources.slice(-WAITING.resources);
      }
    });
  }

  observe('navigation', (entries) => {
    // Chrome reports the page load's entry twice to a buffered observer.
    const entry = entries[0];
    if (!entry || sentNavigation) return;
    sentNavigation = true;
    const at = (value: number) => (value > 0 ? round(value) : undefined);
    const type = entry.activationStart > 0 ? 'prerender' : String(entry.type || 'navigate').replace(/_/g, '-');
    // Why going back did not restore the page from the back/forward cache, the frames in it included.
    const reasons: string[] = [];
    const collect = (node: any, depth: number) => {
      if (!node || depth > 5) return;
      for (const item of node.reasons ?? []) {
        const reason = typeof item === 'string' ? item : item?.reason;
        if (typeof reason === 'string' && !reasons.includes(reason) && reasons.length < MAX_NOT_RESTORED) reasons.push(reason);
      }
      for (const child of node.children ?? []) collect(child, depth + 1);
    };
    if (type === 'back-forward') collect(entry.notRestoredReasons, 0);
    // By it Capybara finds what the server did, where @capybara-devtools/node runs in it. The last is the one asked.
    const serverId = (entry.serverTiming ?? []).filter((metric: any) => metric.name === 'capy').at(-1)?.description;
    current = entry.navigationId || 0;
    navigations.push({
      id: entry.navigationId || 0,
      type: type as EventPayloads['perf.navigation']['type'],
      url: cutUrl(String(entry.name || scope.location?.href || '')),
      start: 0,
      ...(reasons.length > 0 && { notRestored: reasons }),
      ...(serverId && { serverId }),
      timing: {
        requestStart: at(entry.requestStart),
        responseStart: at(entry.responseStart),
        responseEnd: at(entry.responseEnd),
        domInteractive: at(entry.domInteractive),
        domContentLoaded: at(entry.domContentLoadedEventEnd),
        load: at(entry.loadEventEnd),
        ...(entry.requestStart > 0 && {
          dns: round(entry.domainLookupEnd - entry.domainLookupStart),
          connect: round(entry.connectEnd - entry.connectStart),
        }),
        ...(entry.redirectEnd > 0 && { redirect: round(entry.redirectEnd - entry.redirectStart) }),
        ...(typeof entry.transferSize === 'number' && { transferSize: entry.transferSize }),
        ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }),
      },
    });
  });

  observe('soft-navigation', (entries) => {
    for (const entry of entries) {
      current = entry.navigationId || 0;
      navigations.push({ id: current, type: 'soft-navigation', url: cutUrl(String(entry.name)), start: round(entry.startTime) });
    }
  });

  const serializeDetail = (detail: unknown) => {
    if (detail === undefined || detail === null) return undefined;
    try {
      const value = options.serialize ? options.serialize(detail) : JSON.parse(JSON.stringify(detail));
      return JSON.stringify(value).length > MAX_DETAIL ? { $t: 'limit' as const, name: 'detail' } : value;
    } catch {
      return undefined;
    }
  };
  const onTiming = (entries: any[]) => {
    for (const entry of entries) {
      const name = String(entry.name);
      // React's performance tracks: measures for DevTools, named with a zero-width space.
      if (name.startsWith('​') || (entry.detail && typeof entry.detail === 'object' && 'devtools' in entry.detail)) continue;
      const detail = serializeDetail(entry.detail);
      timings.push({
        kind: entry.entryType === 'measure' ? 'measure' : 'mark',
        name: name.slice(0, 200),
        start: round(entry.startTime),
        ...(entry.entryType === 'measure' && { duration: round(entry.duration) }),
        ...(detail !== undefined && { detail: detail as never }),
      });
    }
    if (timings.length > WAITING.other) timings = timings.slice(-WAITING.other);
  };
  observe('mark', onTiming);
  observe('measure', onTiming);

  const onPageShow = (event: any) => {
    if (!event.persisted || stopped) return;
    // web-vitals reports a restore under the page load's navigationId; it gets its own here, so both stay.
    restoreId--;
    restored = restoreId;
    current = restoreId;
    navigations.push({ id: restoreId, type: 'back-forward-cache', url: cutUrl(String(scope.location?.href ?? '')), start: round(event.timeStamp) });
    schedule();
  };
  // web-vitals sends its final CLS and INP when the page is hidden; they leave in the same moment.
  const onHidden = () => {
    if (scope.document?.visibilityState === 'hidden') flush();
  };
  scope.addEventListener?.('pageshow', onPageShow, true);
  scope.document?.addEventListener?.('visibilitychange', onHidden, true);

  // ---------------------------------------------------------------------------
  // What the page is made of, read once after it loaded and when a viewer asks
  // ---------------------------------------------------------------------------

  /**
   * The images worth a word (larger than shown, far out of view and not lazy, given no size), web fonts, the viewport
   * tag and the number of elements. Stops at its time budget or at the images it reads, and says so.
   */
  const readPage = () => {
    const document = scope.document;
    if (!document) return;
    const began = perf.now();
    const dpr = Number(scope.devicePixelRatio) || 1;
    const width = Number(scope.innerWidth) || 0;
    const height = Number(scope.innerHeight) || 0;
    const scrolled = Number(scope.scrollY) || 0;
    const facts: EventPayloads['perf.page'] = {
      navigation: current,
      dpr,
      viewport: document.querySelector?.('meta[name="viewport"]')?.getAttribute?.('content') ?? null,
      ...(scope.matchMedia?.('(pointer: coarse)')?.matches && { touch: true as const }),
      elements: document.getElementsByTagName?.('*')?.length ?? 0,
    };
    const found: Array<{ element: any; image: PerfPageImage; excess: number }> = [];
    let read = 0;
    for (const element of document.getElementsByTagName?.('img') ?? []) {
      if (read >= PAGE_IMAGES || perf.now() - began > PAGE_BUDGET_MS) {
        facts.partial = true;
        break;
      }
      read++;
      const url = String(element.currentSrc || element.src || '');
      if (!element.complete || !element.naturalWidth || !url || url.startsWith('data:') || /\.svg(?:[?#]|$)/i.test(url)) continue;
      const box = element.getBoundingClientRect();
      const shown: [number, number] = [Math.round(box.width), Math.round(box.height)];
      const natural: [number, number] = [element.naturalWidth, element.naturalHeight];
      const needed = shown[0] * shown[1] * dpr * dpr;
      const oversized = needed > 0 && natural[0] * natural[1] >= 2 * needed;
      const offscreen = box.top + scrolled > height * 3 || box.left > width + 100 || box.right < -100;
      const sized = hasSize(element);
      if (!oversized && !(offscreen && !element.hasAttribute('loading')) && sized) continue;
      found.push({
        element,
        image: {
          url: cutUrl(url),
          natural,
          shown,
          ...(lazyOf(element) && { lazy: true as const }),
          ...(offscreen && { offscreen: true as const }),
          ...((element.hasAttribute('srcset') || element.parentElement?.localName === 'picture') && { responsive: true as const }),
          ...(!sized && { sized: false as const }),
        },
        excess: Math.max(0, natural[0] * natural[1] - needed),
      });
    }
    // The worst first: the most pixels sent past what the screen shows.
    const images = found.sort((a, b) => b.excess - a.excess).slice(0, MAX_PAGE_IMAGES);
    if (images.length > 0) {
      facts.images = images.map(({ element, image }) => {
        const target = targetOf(element, 'shift');
        return target ? { target, ...image } : image;
      });
    }
    const fonts = [];
    for (const face of document.fonts ?? []) {
      if (fonts.length >= MAX_PAGE_FONTS) break;
      // A face no text uses is never loaded, and costs nothing.
      if (face.status === 'unloaded') continue;
      fonts.push({ family: String(face.family ?? '').replace(/^["']|["']$/g, ''), display: String(face.display || 'auto'), status: String(face.status ?? '') });
    }
    if (fonts.length > 0) facts.fonts = fonts;
    page = facts;
    schedule();
  };
  let pageTimer: ReturnType<typeof setTimeout> | undefined;
  let lastInspect = Number.NEGATIVE_INFINITY;
  const readSoon = () => {
    if (stopped) return;
    const run = () => {
      pageTimer = undefined;
      if (stopped) return;
      try {
        readPage();
      } catch {
        // never surface SDK failures to the app
      }
    };
    // A second after load, when the page is idle: an image the page shows after load is in by then.
    pageTimer = setTimeout(() => {
      if (typeof scope.requestIdleCallback === 'function') scope.requestIdleCallback(run, { timeout: 2_000 });
      else run();
    }, 1_000);
  };
  if (scope.document?.readyState === 'complete') readSoon();
  else scope.addEventListener?.('load', readSoon, { once: true });
  const inspect = (): boolean => {
    const now = perf.now();
    if (stopped || now - lastInspect < INSPECT_EVERY_MS) return false;
    lastInspect = now;
    try {
      readPage();
      return true;
    } catch {
      return false;
    }
  };

  // ---------------------------------------------------------------------------
  // Web Vitals
  // ---------------------------------------------------------------------------

  /**
   * What React knows of the elements LCP named, by their selector. Taken when the browser names one, which is while
   * it is on the page; the metric can be reported after a route change took it away.
   */
  const painted = new Map<string, Pick<PerfTarget, 'component' | 'source'>>();
  const paintedTarget = (node: unknown): string | undefined => {
    const selector = selectorOf(node);
    if (selector) {
      const { component, source } = describe(readOf(elementOf(node), 'shift'), false);
      painted.delete(selector);
      painted.set(selector, { ...(component && { component }), ...(source && { source }) });
      // A page names a few as it loads, and a few more with each route.
      if (painted.size > 20) painted.delete(painted.keys().next().value!);
    }
    return selector;
  };

  /** The LCP element as the page has it now, while the browser names it: read only, no layout. */
  const lcpElement = (entry: any, url: string | undefined): PerfLcpElement | undefined => {
    const element = entry?.element;
    if (element?.nodeType !== 1) return undefined;
    const tag = String(element.localName || '').toLowerCase();
    const facts: PerfLcpElement = { tag };
    if (url && tag !== 'img' && tag !== 'image' && tag !== 'video') facts.background = true;
    if (tag === 'img') {
      if (lazyOf(element)) facts.lazy = true;
      const priority = String(element.fetchPriority || element.getAttribute?.('fetchpriority') || '').toLowerCase();
      if (priority === 'high' || priority === 'low') facts.priority = priority;
      if (!hasSize(element)) facts.sized = false;
      const width = element.naturalWidth;
      const height = element.naturalHeight;
      if (width > 0 && height > 0) {
        facts.natural = [width, height];
        // The area the browser painted, at the image's own ratio.
        if (entry.size > 0) {
          const across = Math.sqrt((entry.size * width) / height);
          facts.shown = [Math.round(across), Math.round(entry.size / across)];
        }
      }
    }
    if (url) {
      for (const link of scope.document?.querySelectorAll?.('link[rel="preload"][as="image"]') ?? []) {
        if (link.href === url) facts.preloaded = true;
      }
    }
    return facts;
  };

  const metricOf = (metric: any): EventPayloads['perf.metric'] | undefined => {
    const a = metric.attribution ?? {};
    const navigation = metric.navigationType === 'back-forward-cache' && restored ? restored : metric.navigationId || 0;
    const value = metric.name === 'CLS' ? Math.round(metric.value * 10_000) / 10_000 : round(metric.value);
    const base = { value, rating: metric.rating, id: String(metric.id), navigation };
    switch (metric.name) {
      case 'LCP': {
        const element = lcpElement(a.lcpEntry, a.url);
        return {
          ...base,
          name: 'LCP',
          attribution: {
            ...(a.target && { target: a.target, ...painted.get(a.target) }),
            ...(a.url && { url: cutUrl(a.url) }),
            ...(element && { element }),
            ttfb: round(a.timeToFirstByte ?? 0),
            loadDelay: round(a.resourceLoadDelay ?? 0),
            loadDuration: round(a.resourceLoadDuration ?? 0),
            renderDelay: round(a.elementRenderDelay ?? 0),
          },
        };
      }
      case 'INP': {
        const longest = a.longestScript;
        return {
          ...base,
          name: 'INP',
          attribution: {
            ...(a.interactionTarget && { target: a.interactionTarget }),
            ...(a.interactionType && { type: a.interactionType }),
            ...(typeof a.interactionTime === 'number' && { time: round(a.interactionTime) }),
            inputDelay: round(a.inputDelay ?? 0),
            processing: round(a.processingDuration ?? 0),
            presentation: round(a.presentationDelay ?? 0),
            ...(a.loadState && { loadState: a.loadState }),
            ...(longest?.entry && {
              longestScript: {
                invoker: String(longest.entry.invoker ?? ''),
                ...(longest.entry.sourceURL && { url: cutUrl(longest.entry.sourceURL) }),
                ...(longest.entry.sourceFunctionName && { fn: longest.entry.sourceFunctionName }),
                ...(longest.entry.sourceCharPosition >= 0 && { char: longest.entry.sourceCharPosition }),
                duration: round(longest.entry.duration),
                ...(longest.subpart && { subpart: longest.subpart }),
              },
            }),
            ...(typeof a.totalScriptDuration === 'number' && { scriptTime: round(a.totalScriptDuration) }),
            ...(typeof a.totalStyleAndLayoutDuration === 'number' && { layoutTime: round(a.totalStyleAndLayoutDuration) }),
            ...(typeof a.totalPaintDuration === 'number' && { paintTime: round(a.totalPaintDuration) }),
          },
        };
      }
      case 'CLS':
        return {
          ...base,
          name: 'CLS',
          attribution: {
            ...(a.largestShiftTarget && { target: a.largestShiftTarget }),
            ...(typeof a.largestShiftTime === 'number' && { time: round(a.largestShiftTime) }),
            ...(typeof a.largestShiftValue === 'number' && { value: Math.round(a.largestShiftValue * 10_000) / 10_000 }),
            ...(a.loadState && { loadState: a.loadState }),
          },
        };
      case 'FCP':
        return { ...base, name: 'FCP', attribution: { ttfb: round(a.timeToFirstByte ?? 0), toFcp: round(a.firstByteToFCP ?? 0), ...(a.loadState && { loadState: a.loadState }) } };
      case 'TTFB':
        return {
          ...base,
          name: 'TTFB',
          attribution: {
            waiting: round(a.waitingDuration ?? 0),
            cache: round(a.cacheDuration ?? 0),
            dns: round(a.dnsDuration ?? 0),
            connection: round(a.connectionDuration ?? 0),
            request: round(a.requestDuration ?? 0),
          },
        };
      default:
        return undefined;
    }
  };

  const vitals = options.vitals;
  if (vitals) {
    const report = (metric: any) => {
      if (stopped) return;
      try {
        const payload = metricOf(metric);
        if (!payload) return;
        // Only the latest value of each metric matters; a burst of updates goes out once.
        metrics.set(`${payload.navigation} ${payload.name}`, payload);
        schedule();
      } catch {
        // never surface SDK failures to the app
      }
    };
    const shared = { reportAllChanges: true, generateTarget: selectorOf, reportSoftNavs: supported.includes('soft-navigation') };
    try {
      vitals.onTTFB(report, shared);
      vitals.onFCP(report, shared);
      vitals.onLCP(report, { ...shared, generateTarget: paintedTarget });
      vitals.onCLS(report, shared);
      // INP names the control, as the interaction it points at does.
      vitals.onINP(report, { ...shared, generateTarget: (node: unknown) => selectorOf(controlOf(node)), durationThreshold: Math.max(16, options.threshold) });
    } catch {
      // a web-vitals that does not run in this browser
    }
  }

  // ---------------------------------------------------------------------------
  // Batches
  // ---------------------------------------------------------------------------

  /**
   * An interaction as INP measures it: its longest event, with the events painted in the same frame. Events of
   * other frames stay out: a key or button held down has its release handled frames later, and that wait is not
   * time the page took.
   */
  function measure(events: InteractionEvent[]) {
    let longest = events[0]!;
    for (const part of events) {
      if (part.duration > longest.duration || (part.duration === longest.duration && part.start < longest.start)) longest = part;
    }
    const painted = longest.start + longest.duration;
    let processingStart = longest.processingStart;
    let processingEnd = longest.processingEnd;
    for (const part of events) {
      // Durations are rounded to 8 ms, so the events of one frame can seem to end that far apart.
      if (Math.abs(part.start + part.duration - painted) > 8) continue;
      processingStart = Math.min(processingStart, part.processingStart);
      processingEnd = Math.max(processingEnd, part.processingEnd);
    }
    // Clamped so the three phases add up to the duration, whatever the rounding did.
    const begin = Math.min(Math.max(processingStart, longest.start), painted);
    const end = Math.min(Math.max(processingEnd, begin), painted);
    return { start: longest.start, duration: longest.duration, inputDelay: begin - longest.start, processing: end - begin, presentation: painted - end };
  }

  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    // Held until Capybara is there, so the SDK's own buffer keeps room for the logs of a slow start.
    if (!isConnected()) {
      if (navigations.length + metrics.size + shifts.length + frames.length + timings.length + resources.length + starts.length > 0 || page || [...interactions.values()].some((item) => item.changed)) {
        schedule();
      }
      return;
    }
    for (const navigation of navigations.splice(0)) emit('perf.navigation', navigation);
    for (const metric of metrics.values()) emit('perf.metric', metric);
    metrics.clear();
    if (page) emit('perf.page', page);
    page = undefined;
    if (starts.length > 0) {
      const presses = starts.splice(0).map((press) => {
        const target = targetOf(press.target, press.type, press.rendered);
        return { type: press.type, start: round(press.time), ...(target && { target }) };
      });
      emit('perf.presses', skipped.presses > 0 ? { presses, skipped: skipped.presses } : { presses });
      skipped.presses = 0;
    }

    const changed = [...interactions.values()].filter((item) => item.changed);
    for (const item of changed) item.changed = false;
    const slow = changed
      .map((item) => ({ item, ...measure(item.events) }))
      .filter((measured) => measured.duration >= options.threshold)
      .sort((a, b) => b.duration - a.duration);
    skipped.interactions += Math.max(0, slow.length - PER_BATCH.interactions);
    for (const { item, start, duration, inputDelay, processing, presentation } of slow.slice(0, PER_BATCH.interactions).sort((a, b) => a.start - b.start)) {
      emit('perf.interaction', {
        id: item.id,
        type: item.type,
        ...(item.target && { target: item.target }),
        start: round(start),
        duration,
        inputDelay: round(inputDelay),
        processing: round(processing),
        presentation: round(presentation),
        ...(skipped.interactions > 0 && { skipped: skipped.interactions }),
      });
      skipped.interactions = 0;
    }

    // Frames during a slow interaction explain it, so they go first.
    const during = (frame: { start: number; duration: number }) =>
      slow.some((item) => item.duration >= SLOW && frame.start < item.start + item.duration && frame.start + frame.duration > item.start);
    const ranked = frames.splice(0).sort((a, b) => Number(during(b)) - Number(during(a)) || b.duration - a.duration);
    skipped.frames += Math.max(0, ranked.length - PER_BATCH.frames);
    for (const frame of ranked.slice(0, PER_BATCH.frames).sort((a, b) => a.start - b.start)) {
      emit('perf.frame', skipped.frames > 0 ? { ...frame, skipped: skipped.frames } : frame);
      skipped.frames = 0;
    }

    const sendable = <T extends object>(list: T[], limit: number, key: 'shifts' | 'timings', kind: 'perf.shift' | 'perf.timing') => {
      skipped[key] += Math.max(0, list.length - limit);
      for (const item of list.slice(-limit)) {
        emit(kind, (skipped[key] > 0 ? { ...item, skipped: skipped[key] } : item) as never);
        skipped[key] = 0;
      }
    };
    sendable(shifts.splice(0), PER_BATCH.shifts, 'shifts', 'perf.shift');
    sendable(timings.splice(0), PER_BATCH.timings, 'timings', 'perf.timing');

    const batch = resources.splice(0);
    for (let index = 0; index < batch.length; index += MAX_RESOURCES) {
      const entries = batch.slice(index, index + MAX_RESOURCES);
      emit('perf.resources', skipped.resources > 0 ? { entries, skipped: skipped.resources } : { entries });
      skipped.resources = 0;
    }
  }

  const stop: PerfCollector = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (pageTimer !== undefined) clearTimeout(pageTimer);
    scope.removeEventListener?.('load', readSoon);
    scope.document?.fonts?.removeEventListener?.('loadingdone', onFontsLoaded);
    for (const observer of observers) {
      try {
        observer.disconnect();
      } catch {
        // already gone
      }
    }
    scope.removeEventListener?.('pageshow', onPageShow, true);
    scope.document?.removeEventListener?.('visibilitychange', onHidden, true);
    for (const name of PRESSES) scope.removeEventListener?.(name, remember, { capture: true });
    if (sweep !== undefined) clearTimeout(sweep);
    pressed.length = 0;
  };
  stop.inspect = inspect;
  return stop;
}
