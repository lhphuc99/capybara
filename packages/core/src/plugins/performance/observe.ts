import type { EventPayloads, PerfTarget } from '@capybara-devtools/protocol';

export type PerfCollectorKind =
  | 'perf.navigation'
  | 'perf.metric'
  | 'perf.interaction'
  | 'perf.shift'
  | 'perf.frame'
  | 'perf.resources'
  | 'perf.timing';

export type PerfEmit = <K extends PerfCollectorKind>(kind: K, payload: EventPayloads[K]) => void;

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
}

/**
 * Observes the page's performance entries and Web Vitals and emits them as `perf.*` events, in batches once a
 * second. Callbacks only file entries; what costs (selectors, payloads) waits for the batch, so measuring adds as
 * little as it can to the interactions it measures. Self-contained: Capybara also injects it into pages without the
 * SDK through `toString()`, so it must not reference anything outside its own body.
 */
export function observePerformance(emit: PerfEmit, isConnected: () => boolean, options: ObserveOptions): () => void {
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

  /** Up to four levels, up to an id, with `:nth-of-type` where siblings share the tag, so it finds the element again. */
  const selectorOf = (node: any): string | undefined => {
    let element = node && node.nodeType === 1 ? node : (node?.parentElement ?? null);
    const parts: string[] = [];
    while (element && element.nodeType === 1 && parts.length < 4) {
      const tag = String(element.localName || element.nodeName || '').toLowerCase();
      if (!tag || tag === 'html' || tag === 'body') break;
      if (element.id) {
        parts.unshift(`${tag}#${escapeIdent(element.id)}`);
        break;
      }
      let part = tag;
      // Utility classes such as Tailwind's `md:flex` would need escaping and say little.
      const classes = [...(element.classList ?? [])].filter((name: string) => /^[a-zA-Z_][\w-]*$/.test(name)).slice(0, 2);
      if (classes.length > 0) part += `.${classes.join('.')}`;
      const parent = element.parentElement;
      if (parent) {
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
  // Labels of controls only: other elements' text, and what is typed into fields, can be personal.
  const CONTROL = 'button, a, summary, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"]';
  const textOf = (element: any): string | undefined => {
    if (!element?.closest) return undefined;
    if (element.localName === 'input' || element.localName === 'textarea' || element.localName === 'select') {
      if (/^(?:submit|button|reset)$/i.test(element.type ?? '')) return clip(element.value);
      // The field's label, never what is in it.
      const label = element.labels?.[0];
      return clip(element.getAttribute('aria-label') || (label && labelText(label)));
    }
    const control = element.closest(CONTROL);
    if (!control) return undefined;
    return clip(control.getAttribute('aria-label') || (control.localName === 'label' ? labelText(control) : control.textContent));
  };
  /** A label's own text: a field inside it can hold what someone typed, e.g. a textarea's text. */
  const labelText = (label: any): string => {
    let text = '';
    const walk = (node: any) => {
      for (const child of node.childNodes ?? []) {
        if (child.nodeType === 3) text += child.nodeValue;
        else if (child.nodeType === 1 && !/^(?:input|textarea|select)$/.test(child.localName)) walk(child);
      }
    };
    walk(label);
    return text;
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
  const reactOf = (element: any, type: string): { component?: string; handler?: string } => {
    if (!options.react || !element || typeof element !== 'object') return {};
    let fiber: any;
    for (const key in element) {
      // React 17 and later; 16 used `__reactInternalInstance$`.
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        fiber = element[key];
        break;
      }
    }
    // Shifted elements ran no handler; only their component is looked for.
    const names = HANDLERS[type] ?? [];
    let handler: string | undefined;
    let component: string | undefined;
    for (let depth = 0; fiber && depth < 60 && !(handler && component); depth++, fiber = fiber.return) {
      if (!handler && fiber.tag === HOST) {
        const props = fiber.memoizedProps;
        for (const name of names) {
          if (typeof props?.[name] !== 'function') continue;
          handler = props[name].name || 'anonymous';
          break;
        }
      } else if (!component && COMPONENTS.includes(fiber.tag)) {
        const kind = fiber.type;
        component = kind?.displayName || kind?.name || kind?.render?.displayName || kind?.render?.name || kind?.type?.name || undefined;
      }
    }
    return { component, handler };
  };

  const targetOf = (node: any, type: string): PerfTarget | undefined => {
    const selector = selectorOf(node);
    if (!selector) return undefined;
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    const { component, handler } = reactOf(element, type);
    const target: PerfTarget = { selector };
    const text = textOf(element);
    if (text) target.text = text;
    if (component) target.component = component;
    if (handler) target.handler = handler;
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
  const interactions = new Map<number, Interaction>();
  const navigations: Array<EventPayloads['perf.navigation']> = [];
  const metrics = new Map<string, EventPayloads['perf.metric']>();
  let shifts: Array<EventPayloads['perf.shift']> = [];
  let frames: Array<EventPayloads['perf.frame'] & { type: 'loaf' }> = [];
  let timings: Array<EventPayloads['perf.timing']> = [];
  let resources: Array<EventPayloads['perf.resources']['entries'][number]> = [];
  const skipped = { interactions: 0, frames: 0, shifts: 0, timings: 0, resources: 0 };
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
        // The element may leave the page before the batch, so it is described now.
        if (!item.target && entry.target) item.target = targetOf(entry.target, entry.name);
        // Enter or Space on a button runs its click handler, which the names looked for at the key press miss.
        else if (entry.name === 'click' && item.target && !item.target.handler && entry.target) {
          const { handler } = reactOf(entry.target.nodeType === 1 ? entry.target : entry.target.parentElement, 'click');
          if (handler) item.target.handler = handler;
        }
      }
    },
    { durationThreshold: Math.max(16, options.threshold) },
  );

  observe('layout-shift', (entries) => {
    for (const entry of entries) {
      if (entry.value < 0.001) continue;
      const rect = (box: any) => (box ? ([round(box.x), round(box.y), round(box.width), round(box.height)] as [number, number, number, number]) : undefined);
      shifts.push({
        start: round(entry.startTime),
        value: Math.round(entry.value * 10_000) / 10_000,
        hadRecentInput: Boolean(entry.hadRecentInput),
        sources: (entry.sources ?? []).slice(0, 3).map((source: any) => ({
          target: source.node ? targetOf(source.node, 'shift') : undefined,
          from: rect(source.previousRect),
          to: rect(source.currentRect),
        })),
      });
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
          }),
          ...(typeof entry.transferSize === 'number' && { transfer: entry.transferSize }),
          ...(typeof entry.decodedBodySize === 'number' && entry.decodedBodySize > 0 && { size: entry.decodedBodySize }),
          ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }),
          ...(entry.responseStatus > 0 && { status: entry.responseStatus }),
          ...(entry.renderBlockingStatus === 'blocking' && { renderBlocking: true }),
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
    navigations.push({
      id: entry.navigationId || 0,
      type: type as EventPayloads['perf.navigation']['type'],
      url: cutUrl(String(entry.name || scope.location?.href || '')),
      start: 0,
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
        ...(typeof entry.transferSize === 'number' && { transferSize: entry.transferSize }),
        ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }),
      },
    });
  });

  observe('soft-navigation', (entries) => {
    for (const entry of entries) {
      navigations.push({ id: entry.navigationId || 0, type: 'soft-navigation', url: cutUrl(String(entry.name)), start: round(entry.startTime) });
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
  // Web Vitals
  // ---------------------------------------------------------------------------

  const metricOf = (metric: any): EventPayloads['perf.metric'] | undefined => {
    const a = metric.attribution ?? {};
    const navigation = metric.navigationType === 'back-forward-cache' && restored ? restored : metric.navigationId || 0;
    const value = metric.name === 'CLS' ? Math.round(metric.value * 10_000) / 10_000 : round(metric.value);
    const base = { value, rating: metric.rating, id: String(metric.id), navigation };
    switch (metric.name) {
      case 'LCP':
        return {
          ...base,
          name: 'LCP',
          attribution: {
            ...(a.target && { target: a.target }),
            ...(a.url && { url: cutUrl(a.url) }),
            ttfb: round(a.timeToFirstByte ?? 0),
            loadDelay: round(a.resourceLoadDelay ?? 0),
            loadDuration: round(a.resourceLoadDuration ?? 0),
            renderDelay: round(a.elementRenderDelay ?? 0),
          },
        };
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
      vitals.onLCP(report, shared);
      vitals.onCLS(report, shared);
      vitals.onINP(report, { ...shared, durationThreshold: Math.max(16, options.threshold) });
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
      if (navigations.length + metrics.size + shifts.length + frames.length + timings.length + resources.length > 0 || [...interactions.values()].some((item) => item.changed)) {
        schedule();
      }
      return;
    }
    for (const navigation of navigations.splice(0)) emit('perf.navigation', navigation);
    for (const metric of metrics.values()) emit('perf.metric', metric);
    metrics.clear();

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

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const observer of observers) {
      try {
        observer.disconnect();
      } catch {
        // already gone
      }
    }
    scope.removeEventListener?.('pageshow', onPageShow, true);
    scope.document?.removeEventListener?.('visibilitychange', onHidden, true);
  };
}
