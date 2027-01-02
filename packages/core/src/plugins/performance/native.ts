import type { CodePlace, EventPayloads, PerfTarget } from '@capybara-devtools/protocol';
import type { PerfCollector, PerfEmit } from './observe.js';

/** React Native's `RawEventEmitter`, which its renderer tells each native event before any component gets it. */
export interface RawEvents {
  addListener(name: string, listener: (event: any) => void): { remove(): void } | undefined;
}

export interface NativeObserveOptions {
  /** Interactions shorter than this many ms are not sent. */
  threshold: number;
  /** Page time 0 on the runtime's own clock, which counts from when the device started. */
  zero: number;
  /** Tells what was touched; without it interactions have a time and no target. */
  events?: RawEvents;
  /** For a mark's or measure's `detail`; a JSON round trip without it. */
  serialize?: (value: unknown) => unknown;
}

/**
 * When a React Native app started, on the clock of its `performance.now()`: its native side (`zero`, page time 0), or its
 * bundle where nothing says; and its bundle. Kept by the app once worked out, as Android tells of its native side only
 * after the bundle ran, and everything has to go by the same zero. Self-contained: the Metro bridge asks an app the same
 * way its SDK does.
 */
export function appStart(): { zero: number; bundle: number } | undefined {
  /** A start longer ago than this is of a process that loaded its JavaScript again since, as a reload does. */
  const LONGEST_MS = 30_000;
  const scope = globalThis as any;
  if (typeof scope.performance?.now !== 'function') return undefined;
  if (scope.__CAPYBARA_APP_START__) return scope.__CAPYBARA_APP_START__;
  const now = scope.performance.now();
  // Metro sets it on a bundle's first line; without a native clock it is the time of day.
  const given = scope.__BUNDLE_START_TIME__;
  const bundle = typeof given === 'number' && given <= now ? given : now;
  const native = scope.performance.rnStartupTiming?.startTime;
  const began = { zero: typeof native === 'number' && native > 0 && native <= bundle && bundle - native < LONGEST_MS ? native : bundle, bundle };
  scope.__CAPYBARA_APP_START__ = began;
  return began;
}

/**
 * `observePerformance` for React Native: presses, long tasks, marks and measures, sent in batches once a second. React
 * Native's entries differ from a browser's: an event has no `interactionId` and no target, and its duration ends when
 * the native views are mounted. Self-contained for the same reason: the Metro bridge injects it with `toString()`.
 */
export function observeNative(emit: PerfEmit, isConnected: () => boolean, options: NativeObserveOptions): PerfCollector {
  const FLUSH_MS = 1_000;
  /** Without a connection it is looked for less and less often, as a timer that never ends keeps the app awake. */
  const MAX_WAIT_MS = 10_000;
  /** Sent per batch; the rest are counted as skipped. */
  const PER_BATCH = { interactions: 20, frames: 10, timings: 100 };
  /** Held while Capybara is not connected yet, oldest dropped first. */
  const WAITING = 200;
  const REMEMBERED = 50;
  const MAX_DETAIL = 1_024;
  /** Metro's bundle URLs carry a dozen options, and one cut short maps to nothing. */
  const MAX_URL = 2_048;
  /** A touch event and its entry have the same time stamp; a press can have no other one this close. */
  const SAME_MS = 30;
  /** A press still held after this long is sent as far as it got. */
  const HELD_MS = 1_500;
  /** A finger that moved this far, in points, was not pressing. */
  const MOVED = 20;
  /** Looking for the fiber of a touched view goes through the tree, between the touch's start and its end. */
  const FIND_FIBERS = 20_000;
  const FIND_MS = 8;

  const scope = globalThis as any;
  const perf = scope.performance;
  if (!perf || typeof perf.now !== 'function') return () => {};
  const Observer = scope.PerformanceObserver;
  const supported: string[] = Array.isArray(Observer?.supportedEntryTypes) ? Observer.supportedEntryTypes : [];
  const round = (value: number) => Math.round(value * 10) / 10;
  const at = (time: number) => round(time - options.zero);

  // ---------------------------------------------------------------------------
  // What was touched
  // ---------------------------------------------------------------------------

  const HOST = 5;
  const TEXT = 6;
  /** Function, class, forwardRef and memo components. */
  const COMPONENTS = [0, 1, 11, 14, 15];
  const PRESS_PROPS = ['onPress', 'onPressIn', 'onLongPress', 'onPressOut', 'onValueChange', 'onSubmitEditing', 'onChangeText'];
  /** React Native's own components: none says where in the app a touch was. */
  const BUILT_IN =
    /^(?:Animated|AnimatedComponent|View|Text|TextInput|Internal\w+|Image|Pressable|Touchable\w*|Button|Switch|Modal|SafeAreaView|KeyboardAvoidingView|ScrollView\w*|FlatList|SectionList|Virtualized\w+|CellRenderer|RefreshControl|StatusBar|AppContainer\w*|RootTagContext|Anonymous)(?:\(.*\))?$/;

  const nameOf = (fiber: any): string | undefined => {
    const kind = fiber?.type;
    if (!kind || typeof kind === 'string') return undefined;
    return kind.displayName || kind.name || kind.render?.displayName || kind.render?.name || kind.type?.displayName || kind.type?.name || undefined;
  };
  const ownerOf = (fiber: any): any => (typeof fiber?._debugOwner?.tag === 'number' ? fiber._debugOwner : undefined);
  const tagOf = (fiber: any): unknown => fiber.stateNode?.canonical?.nativeTag ?? fiber.stateNode?.canonical?._nativeTag ?? fiber.stateNode?._nativeTag;

  const findFiber = (tag: number): any => {
    const hook = scope.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const renderers = hook?.renderers;
    if (typeof hook?.getFiberRoots !== 'function' || typeof renderers?.keys !== 'function') return undefined;
    const started = perf.now();
    let seen = 0;
    for (const id of renderers.keys()) {
      for (const root of hook.getFiberRoots(id) ?? []) {
        const stack = [root?.current];
        while (stack.length > 0) {
          const fiber = stack.pop();
          if (!fiber) continue;
          if (fiber.tag === HOST && tagOf(fiber) === tag) return fiber;
          if (++seen >= FIND_FIBERS || (seen % 512 === 0 && perf.now() - started > FIND_MS)) return undefined;
          if (fiber.sibling) stack.push(fiber.sibling);
          if (fiber.child) stack.push(fiber.child);
        }
      }
    }
    return undefined;
  };

  const clip = (text: unknown) => {
    const trimmed = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
    return trimmed ? (trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed) : undefined;
  };
  /** A control's label, never what is typed into a field. */
  const textOf = (fiber: any): string | undefined => {
    const props = fiber.memoizedProps ?? {};
    const label = clip(props.accessibilityLabel) ?? clip(props['aria-label']);
    if (label || typeof props.onChangeText === 'function') return label ?? clip(props.placeholder);
    if (typeof props.title === 'string') return clip(props.title);
    let text = '';
    let seen = 0;
    const stack = [fiber.child];
    while (stack.length > 0 && text.length < 60 && seen++ < 200) {
      const next = stack.pop();
      if (!next) continue;
      if (next.sibling) stack.push(next.sibling);
      if (next.tag === TEXT) text += ` ${next.memoizedProps}`;
      else if (next.memoizedProps && typeof next.memoizedProps.onChangeText === 'function') continue;
      else if (next.child) stack.push(next.child);
    }
    return clip(text);
  };

  /** One step of a target's path: the component, by its testID or its place among its siblings of the same type. */
  const stepOf = (fiber: any, name: string): { step: string; known: boolean } => {
    const id = fiber.memoizedProps?.testID;
    if (typeof id === 'string' && id && id.length <= 60) return { step: `${name}#${id}`, known: true };
    let same = 0;
    let index = 0;
    for (let sibling = fiber.return?.child, seen = 0; sibling && seen < 2_000; sibling = sibling.sibling, seen++) {
      if (sibling.type !== fiber.type) continue;
      same++;
      if (sibling === fiber || sibling === fiber.alternate) index = same;
    }
    return { step: same > 1 ? `${name}:nth-of-type(${index})` : name, known: false };
  };

  /**
   * Where a fiber's element was written, in the bundle as Metro served it: development builds of React keep the stack
   * of its creation, topped by React's own JSX function.
   */
  const writtenAt = (fiber: any): CodePlace | undefined => {
    const stack = fiber?._debugStack?.stack;
    if (typeof stack !== 'string') return undefined;
    let first: number | undefined;
    for (const line of stack.split('\n').slice(0, 10)) {
      const frame = /^\s*at (?:.*? \()?(\S+?):(\d+):(\d+)\)?$/.exec(line);
      if (!frame) continue;
      const row = Number(frame[2]);
      if (first === undefined) first = row;
      // Some versions make the stack one call deeper, in the same small module of the bundle.
      else if (Math.abs(row - first) > 400) return frame[1]!.length > MAX_URL ? undefined : { url: frame[1]!, line: row, column: Number(frame[3]) };
    }
    return undefined;
  };

  const describe = (hit: any): PerfTarget | undefined => {
    let control: any;
    let prop: string | undefined;
    for (let fiber = hit, depth = 0; fiber && depth < 60 && !control; fiber = fiber.return, depth++) {
      if (!COMPONENTS.includes(fiber.tag)) continue;
      prop = PRESS_PROPS.find((name) => typeof fiber.memoizedProps?.[name] === 'function');
      if (prop) control = fiber;
    }
    // Who wrote what: a button of the app's own hands its handler on to the Pressable it renders.
    let written = control;
    let handler = prop && control.memoizedProps[prop];
    if (control) {
      for (let depth = 0; depth < 12; depth++) {
        const owner = ownerOf(written);
        const props = owner?.memoizedProps;
        if (!props) break;
        const same = Object.values(props).includes(handler);
        const given = !same && owner.child === written && !written.sibling && typeof props[prop!] === 'function' ? props[prop!] : undefined;
        if (!same && !given) break;
        if (given) handler = given;
        written = owner;
      }
    } else {
      written = hit;
    }
    let component: string | undefined;
    const development = ownerOf(written) !== undefined;
    for (let fiber = development ? ownerOf(written) : written?.return, depth = 0; fiber && depth < 60; fiber = development ? ownerOf(fiber) : fiber.return, depth++) {
      const name = COMPONENTS.includes(fiber.tag) ? nameOf(fiber) : undefined;
      if (!name || BUILT_IN.test(name)) continue;
      component = name;
      break;
    }

    const parts: string[] = [];
    for (let fiber = control ? written : hit, depth = 0; fiber && parts.length < 4 && depth < 60; fiber = fiber.return, depth++) {
      const name = COMPONENTS.includes(fiber.tag) ? nameOf(fiber) : undefined;
      if (!name || name === 'View' || name === 'Text' || /Context|Provider/.test(name)) continue;
      // A component React Native wraps in one of the same name, as its ScrollView.
      if (parts[0]?.startsWith(name) && /^(?::|#|$)/.test(parts[0].slice(name.length))) continue;
      const { step, known } = stepOf(fiber, name);
      parts.unshift(step);
      if (known || (parts.length > 1 && name === component)) break;
    }
    if (parts.length === 0) return undefined;
    const target: PerfTarget = { selector: parts.join(' > ').slice(0, 160) };
    const text = control && textOf(control);
    if (text) target.text = text;
    if (component) target.component = component;
    if (handler) target.handler = handler.name || 'anonymous';
    const source = control && writtenAt(written);
    if (source) target.source = source;
    return target;
  };

  // ---------------------------------------------------------------------------
  // Queues, filed by observers and sent in batches
  // ---------------------------------------------------------------------------

  interface InteractionEvent {
    start: number;
    duration: number;
    processingStart: number;
    processingEnd: number;
  }
  interface Interaction {
    id: number;
    type: 'press' | 'key';
    start: number;
    end?: number;
    cancelled?: boolean;
    touch?: unknown;
    x?: number;
    y?: number;
    tag?: number;
    looked?: boolean;
    target?: PerfTarget;
    events: InteractionEvent[];
    changed?: boolean;
    /** Told as a press (`perf.presses`), which every one is, however quick. */
    told?: boolean;
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastId = 0;
  let interactions: Interaction[] = [];
  let frames: Array<{ type: 'longtask'; start: number; duration: number }> = [];
  let timings: Array<EventPayloads['perf.timing']> = [];
  const skipped = { interactions: 0, frames: 0, timings: 0 };
  const undo: Array<() => void> = [];
  /** Touches are told from now on; entries of earlier ones are matched by time alone. */
  const listening = perf.now();

  let wait = FLUSH_MS;
  const schedule = () => {
    if (stopped) return;
    if (timer !== undefined && wait > FLUSH_MS && isConnected()) {
      clearTimeout(timer);
      timer = undefined;
      wait = FLUSH_MS;
    }
    if (timer === undefined) timer = setTimeout(flush, wait);
  };
  const guarded =
    <A extends unknown[]>(handle: (...args: A) => void) =>
    (...args: A) => {
      if (stopped) return;
      try {
        handle(...args);
      } catch {
        // never surface SDK failures to the app
      }
    };

  const begin = (type: Interaction['type'], start: number, more: Partial<Interaction> = {}): Interaction => {
    const interaction: Interaction = { id: ++lastId, type, start, events: [], ...more };
    interactions.push(interaction);
    if (interactions.length > REMEMBERED) interactions.shift();
    return interaction;
  };
  const nearest = (type: Interaction['type'], time: number, of: (interaction: Interaction) => number | undefined): Interaction | undefined => {
    let found: Interaction | undefined;
    let distance = SAME_MS;
    for (const interaction of interactions) {
      const own = interaction.type === type ? of(interaction) : undefined;
      if (own === undefined || Math.abs(own - time) >= distance) continue;
      found = interaction;
      distance = Math.abs(own - time);
    }
    return found;
  };

  const look = (interaction: Interaction) => {
    if (interaction.looked || interaction.tag === undefined) return;
    interaction.looked = true;
    const fiber = findFiber(interaction.tag);
    const target = fiber && describe(fiber);
    if (target) interaction.target = target;
  };

  const listen = (name: string, handle: (native: any, time: number) => void) => {
    const listener = options.events?.addListener(
      name,
      guarded((event: any) => {
        const native = event?.nativeEvent;
        if (!native || typeof native !== 'object') return;
        const now = perf.now();
        const time = typeof native.timestamp === 'number' && Math.abs(native.timestamp - now) < 60_000 ? native.timestamp : now;
        handle(native, time);
      }),
    );
    if (listener) undo.push(() => listener.remove());
  };
  const tagged = (native: any) => (typeof native.target === 'number' ? { tag: native.target } : {});
  const open = (native: any) => {
    for (let index = interactions.length - 1; index >= 0; index--) {
      const interaction = interactions[index]!;
      if (interaction.type === 'press' && interaction.end === undefined && !interaction.cancelled && interaction.touch === native.identifier) return interaction;
    }
    return undefined;
  };
  listen('topTouchStart', (native, time) => {
    const interaction = begin('press', time, { touch: native.identifier, x: native.pageX, y: native.pageY, ...tagged(native) });
    // While the finger is still down, rather than in the time the app takes to answer.
    setTimeout(guarded(() => look(interaction)), 0);
  });
  listen('topTouchEnd', (native, time) => {
    const interaction = open(native);
    if (!interaction) return;
    // A scroll or a swipe: some end as touches do, rather than cancelled.
    if (Math.hypot(native.pageX - (interaction.x ?? 0), native.pageY - (interaction.y ?? 0)) > MOVED) {
      interaction.cancelled = true;
      return;
    }
    // Before the app's handler, which can take what was touched off the screen.
    look(interaction);
    interaction.end = time;
    schedule();
  });
  listen('topTouchCancel', (native) => {
    const interaction = open(native);
    if (interaction) interaction.cancelled = true;
  });
  listen('topKeyPress', (native, time) => {
    const last = interactions[interactions.length - 1];
    const same = last?.type === 'key' && last.tag === native.target;
    const interaction = begin('key', time, { end: time, told: true, ...tagged(native), ...(same && { looked: true, target: last.target }) });
    if (!same) setTimeout(guarded(() => look(interaction)), 0);
  });

  const observe = (type: string, handle: (entries: any[]) => void, extra: Record<string, unknown> = {}) => {
    if (!supported.includes(type)) return;
    try {
      const observer = new Observer(
        guarded((list: any) => {
          handle(list.getEntries());
          schedule();
        }),
      );
      observer.observe({ type, buffered: true, ...extra });
      undo.push(() => observer.disconnect());
    } catch {
      // an entry type the runtime lists but refuses
    }
  };

  observe(
    'event',
    (entries) => {
      for (const entry of entries) {
        const name = String(entry.name);
        const time = entry.startTime as number;
        if (time < options.zero) continue;
        // Entries are the process's, and another React Native app can run in it, as Expo Go's own screens do.
        const foreign = options.events !== undefined && time > listening;
        // biome-ignore lint/complexity/noUselessUndefinedInitialization: Hermes keeps the last round's where nothing is given.
        let interaction: Interaction | undefined = undefined;
        if (/^(?:touchstart|pointerdown)$/.test(name)) {
          interaction = nearest('press', time, (one) => one.start) ?? (foreign ? undefined : begin('press', time));
        } else if (/^(?:touchend|pointerup|click)$/.test(name)) {
          interaction = nearest('press', time, (one) => one.end);
          if (!interaction && !foreign) {
            // No touch events to go by: it ends the press that began last.
            const last = interactions.filter((one) => one.type === 'press').at(-1);
            interaction = last && last.end === undefined && !last.cancelled && last.start <= time && time - last.start < 10_000 ? last : begin('press', time);
            interaction.end = time;
          }
        } else if (/^(?:touchcancel|pointercancel)$/.test(name)) {
          const last = foreign ? undefined : interactions.filter((one) => one.type === 'press').at(-1);
          if (last && last.end === undefined) last.cancelled = true;
        } else if (/^(?:keypress|keydown|keyup|beforeinput|input)$/.test(name)) {
          interaction = nearest('key', time, (one) => one.start) ?? (foreign ? undefined : begin('key', time, { end: time, told: true }));
        }
        if (!interaction) continue;
        interaction.events.push({ start: time, duration: entry.duration, processingStart: entry.processingStart, processingEnd: entry.processingEnd });
        interaction.changed = true;
      }
    },
    { durationThreshold: Math.max(16, options.threshold) },
  );

  observe('longtask', (entries) => {
    for (const entry of entries) {
      if (entry.startTime + entry.duration > options.zero + 1) frames.push({ type: 'longtask', start: at(entry.startTime), duration: round(entry.duration) });
    }
    if (frames.length > WAITING) frames = frames.slice(-WAITING);
  });

  const detailOf = (detail: unknown): unknown => {
    if (detail === undefined || detail === null) return undefined;
    if (options.serialize) return options.serialize(detail);
    const text = JSON.stringify(detail);
    return text && text.length <= MAX_DETAIL ? JSON.parse(text) : undefined;
  };
  /**
   * Calls are watched rather than entries observed: an entry comes without its `detail`, and React's own measures, one
   * for each component of a commit, can only be told by it.
   *
   * A function for each, not the body of a loop: injected code reaches Hermes as it is written, and there a `const`
   * of a loop is one variable for all its rounds, so both functions would call the last one's original.
   */
  const watchCalls = (kind: 'mark' | 'measure') => {
    const original = perf[kind];
    if (typeof original !== 'function') return;
    const own = Object.prototype.hasOwnProperty.call(perf, kind);
    const file = guarded((name: unknown, entry: any, given: any) => {
      const detail = entry?.detail ?? given?.detail;
      if (typeof name !== 'string' || name.startsWith('\u200b') || (detail && typeof detail === 'object' && 'devtools' in detail)) return;
      const held = detailOf(detail);
      timings.push({
        kind,
        name: name.slice(0, 200),
        start: at(typeof entry?.startTime === 'number' ? entry.startTime : perf.now()),
        ...(kind === 'measure' && { duration: round(entry?.duration ?? 0) }),
        ...(held !== undefined && { detail: held as never }),
      });
      if (timings.length > WAITING) {
        skipped.timings += timings.length - WAITING;
        timings = timings.slice(-WAITING);
      }
      schedule();
    });
    const wrapper = function (this: unknown, ...args: unknown[]) {
      const entry = original.apply(this, args);
      file(args[0], entry, args[1]);
      return entry;
    };
    try {
      perf[kind] = wrapper;
    } catch {
      return;
    }
    undo.push(() => {
      if (perf[kind] !== wrapper) return;
      if (own) perf[kind] = original;
      else delete perf[kind];
    });
  };
  watchCalls('mark');
  watchCalls('measure');

  // ---------------------------------------------------------------------------
  // Batches
  // ---------------------------------------------------------------------------

  /** As in `observePerformance`: the longest event, with those that ended with it. */
  function measure(events: InteractionEvent[]) {
    let longest = events[0]!;
    for (const part of events) {
      if (part.duration > longest.duration || (part.duration === longest.duration && part.start < longest.start)) longest = part;
    }
    const mounted = longest.start + longest.duration;
    const begun = Math.min(Math.max(longest.processingStart, longest.start), mounted);
    const end = Math.min(Math.max(longest.processingEnd, begun), mounted);
    return { start: longest.start, duration: longest.duration, inputDelay: begun - longest.start, processing: end - begun, presentation: mounted - end };
  }

  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const now = perf.now();
    const settled = (one: Interaction) => one.end !== undefined || now - one.start > HELD_MS;
    if (!isConnected()) {
      wait = Math.min(wait * 2, MAX_WAIT_MS);
      schedule();
      return;
    }
    wait = FLUSH_MS;
    interactions = interactions.filter((one) => !one.cancelled);
    const presses = interactions.filter((one) => one.type === 'press' && !one.told && one.end !== undefined);
    if (presses.length > 0) {
      for (const one of presses) one.told = true;
      emit('perf.presses', { presses: presses.map((one) => ({ type: 'press', start: at(one.start), ...(one.target && { target: one.target }) })) });
    }
    const changed = interactions.filter((one) => one.changed && settled(one));
    for (const one of changed) one.changed = false;
    const slow = changed
      .map((one) => ({ one, ...measure(one.events) }))
      .filter((measured) => measured.duration >= options.threshold)
      .sort((a, b) => b.duration - a.duration);
    skipped.interactions += Math.max(0, slow.length - PER_BATCH.interactions);
    for (const { one, start, duration, inputDelay, processing, presentation } of slow.slice(0, PER_BATCH.interactions).sort((a, b) => a.start - b.start)) {
      emit('perf.interaction', {
        id: one.id,
        type: one.type,
        ...(one.target && { target: one.target }),
        start: at(start),
        duration: round(duration),
        inputDelay: round(inputDelay),
        processing: round(processing),
        presentation: round(presentation),
        ...(skipped.interactions > 0 && { skipped: skipped.interactions }),
      });
      skipped.interactions = 0;
    }

    const ranked = frames.splice(0).sort((a, b) => b.duration - a.duration);
    skipped.frames += Math.max(0, ranked.length - PER_BATCH.frames);
    for (const frame of ranked.slice(0, PER_BATCH.frames).sort((a, b) => a.start - b.start)) {
      emit('perf.frame', skipped.frames > 0 ? { ...frame, skipped: skipped.frames } : frame);
      skipped.frames = 0;
    }

    const batch = timings.splice(0);
    skipped.timings += Math.max(0, batch.length - PER_BATCH.timings);
    for (const timing of batch.slice(-PER_BATCH.timings)) {
      emit('perf.timing', skipped.timings > 0 ? { ...timing, skipped: skipped.timings } : timing);
      skipped.timings = 0;
    }
    if (interactions.some((one) => one.changed)) schedule();
  }

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const step of undo.splice(0)) {
      try {
        step();
      } catch {
        // already gone
      }
    }
    interactions = [];
  };
}
