import type { CodePlace, PerfCommit, PerfFramework, PerfTarget } from '@capybara-devtools/protocol';

/** What a framework knows of an element: taken as it is pressed, named and placed after the interaction. */
export interface FrameworkReader {
  /** Only references are taken, as this runs inside the interaction. Undefined for an element that is not its own. */
  take(element: any, type: string): unknown;
  describe(taken: unknown): Pick<PerfTarget, 'component' | 'handler' | 'source'>;
}

export interface FrameworkHost {
  /** What components rendered at once took. */
  report(commit: PerfCommit): void;
  /** A framework of the page, as more is known of it. */
  found(framework: PerfFramework): void;
  failed(name: string, error: unknown): void;
  /** Functions Vue handed out to whoever would listen, before this was loaded: see `awaitVue`. */
  vueWaiting?: Array<(hook: unknown) => void>;
}

/**
 * Reads what the development builds of Vue 3, Svelte and Angular (17 and later) say of their elements: the component
 * that wrote one, what handles its events, and where that is in the code; and, for Vue and Angular 20.3 and later, how
 * long components took to render. All of it is internal to them but Angular's `window.ng`: each part is read by what it
 * looks like rather than by version, stops alone when it fails, and never calls a function of the app's.
 *
 * Self-contained, as `observePerformance` is: it must not reference anything outside its own body.
 */
export function readFrameworks(host: FrameworkHost): { readers: FrameworkReader[]; stop(): void } {
  const scope = globalThis as any;
  const document = scope.document;
  const now = () => scope.performance.now() as number;
  const undo: Array<() => void> = [];
  let stopped = false;

  // The events one gesture fires, the one people handle most first.
  const POINTER = ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend'];
  const KEYBOARD = ['keydown', 'change', 'input', 'keyup', 'keypress', 'beforeinput', 'submit'];
  const eventsOf = (type: string): string[] => (/^key|input$/.test(type) ? KEYBOARD : type === 'shift' ? [] : type === 'contextmenu' || type === 'auxclick' ? [type, ...POINTER] : POINTER);
  const MAX_UP = 30;
  const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
  const inPackage = (file: string) => /[\\/]node_modules[\\/]/.test(file);
  const nameOfFile = (file: string) => /([^\\/]+?)(?:\.\w+)?$/.exec(file)?.[1];

  /** A function told by its text, so that the server can find it in the scripts the page runs without being sent any. */
  const textOf = (fn: unknown): { length: number; hash: [number, number] } | undefined => {
    if (typeof fn !== 'function') return undefined;
    const text = Function.prototype.toString.call(fn);
    if (text.length < 12 || text.length > 100_000 || /\{\s*\[native code\]\s*\}$/.test(text)) return undefined;
    let a = 0;
    let b = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = (Math.imul(a, 31) + code) | 0;
      b = (Math.imul(b, 131) + code) | 0;
    }
    return { length: text.length, hash: [a >>> 0, b >>> 0] };
  };
  /** The page's own scripts a function of the app can be in, those that say `file` in their address alone if any does. */
  const scriptsFor = (file?: string): string[] => {
    const origin = scope.location?.origin;
    const urls = new Set<string>();
    for (const script of document?.scripts ?? []) if (script.src) urls.add(script.src);
    for (const entry of scope.performance.getEntriesByType?.('resource') ?? []) if (entry.initiatorType === 'script' || entry.initiatorType === 'other' || entry.initiatorType === 'link') urls.add(entry.name);
    const own = [...urls].filter((url) => url.startsWith(`${origin}/`) && !/node_modules|\/@(?:vite|id)\//.test(url) && /\.(?:[cm]?[jt]sx?|vue|svelte)(?:\?|$)/.test(url));
    if (file) {
      const path = file.replace(/\\/g, '/');
      const named = own.filter((url) => path.endsWith(decodeURIComponent(new URL(url).pathname.replace(/^\/@fs/, ''))));
      if (named.length > 0) return named.slice(0, 3);
    }
    return own.slice(0, 20).filter((url) => url.length <= 512);
  };
  const placeAt = (file: string, line: number, column: number, handler?: unknown): CodePlace => {
    const text = textOf(handler);
    const scripts = text ? scriptsFor(file) : [];
    return { file, line, column, ...(text && scripts.length > 0 && { fn: { scripts, ...text } }) };
  };

  /** Commits of a framework that says when each component begins and ends, one inside another. */
  const timer = (framework: PerfFramework['name']) => {
    interface Running {
      name: string;
      start: number;
      inner: number;
      rendered: boolean;
    }
    const stack: Running[] = [];
    let times = new Map<string, { self: number; total: number; count: number; mounts: number }>();
    let start = 0;
    let duration = 0;
    return {
      get running() {
        return stack.length > 0;
      },
      begin(name: string, at: number) {
        if (stack.length === 0 && times.size === 0) start = at;
        stack.push({ name, start: at, inner: 0, rendered: false });
      },
      /** The innermost one renders, and is called this. */
      renders(name: string, counts: boolean) {
        const running = stack.at(-1);
        if (!running) return;
        running.name ||= name;
        running.rendered ||= counts;
      },
      end(at: number, mounted = false) {
        const done = stack.pop();
        if (!done) return;
        const took = Math.max(0, at - done.start);
        if (done.name) {
          const entry = times.get(done.name) ?? { self: 0, total: 0, count: 0, mounts: 0 };
          entry.self += Math.max(0, took - done.inner);
          // A component inside one of its own name counts once toward the time of both.
          if (!stack.some((one) => one.name === done.name)) entry.total += took;
          if (done.rendered) entry.count++;
          if (mounted) entry.mounts++;
          times.set(done.name, entry);
        }
        const outer = stack.at(-1);
        if (outer) outer.inner += took;
        else duration += took;
      },
      close() {
        stack.length = 0;
        const list = times;
        const took = duration;
        times = new Map();
        duration = 0;
        if (list.size === 0 || took < 1) return;
        const round = (value: number) => Math.round(value * 100) / 100;
        const components = [...list]
          .filter(([, time]) => time.count > 0)
          .map(([name, time]) => ({ name, self: round(time.self), total: round(time.total), count: time.count, ...(time.mounts > 0 && { mounts: time.mounts }) }))
          .sort((a, b) => b.self - a.self)
          .slice(0, 20);
        host.report({ framework, start: round(start), duration: round(took), components });
      },
    };
  };

  /** Runs a part that reads a framework's own; when it fails, that framework is let go of and the rest goes on. */
  const guarded = <T>(name: string, off: () => void, run: () => T): T | undefined => {
    try {
      return run();
    } catch (error) {
      off();
      host.failed(name, error);
      return undefined;
    }
  };

  // ---------------------------------------------------------------------------
  // Vue 3
  // ---------------------------------------------------------------------------

  const vue = (): FrameworkReader => {
    let on = true;
    const off = () => {
      on = false;
    };
    interface Taken {
      instance: any;
      handler?: unknown;
      /** The component whose template gave the handler. */
      by?: any;
    }
    const nameOf = (instance: any): string | undefined => {
      const kind = instance?.type;
      return kind?.name || kind?.__name || (kind?.__file && nameOfFile(kind.__file)) || undefined;
    };
    const ofApp = (instance: any) => typeof instance?.type?.__file === 'string' && !inPackage(instance.type.__file);
    /**
     * The component whose template has the element, which for what a slot was given is not the one it is in. Once its
     * parent rendered again, a component's own root element can hold the component's vnode, whose template is the parent's.
     */
    const instanceOf = (element: any) => (typeof element?.__vnode?.type === 'string' ? element.__vnode.ctx : undefined) ?? element?.__vueParentComponent;
    /** Vue keeps an element's listeners under a symbol, and before 3.3.5 under a name. */
    const listenersOf = (element: any): any => {
      for (const key of Object.getOwnPropertySymbols(element)) if (key.description === '_vei') return element[key];
      return element._vei;
    };
    const first = (value: any) => (Array.isArray(value) ? value.find((one) => typeof one === 'function') : value);
    const propsFor = (held: any, type: string, read: (value: any) => unknown): unknown => {
      if (!held) return undefined;
      const keys = Object.keys(held);
      for (const event of eventsOf(type)) {
        for (const key of keys) {
          if (!/^on[A-Z]/.test(key) || key.slice(2).replace(/(?:Once|Passive|Capture)+$/, '').toLowerCase() !== event) continue;
          const found = first(read(held[key]));
          if (typeof found === 'function') return found;
        }
      }
      return undefined;
    };
    /** The function of the app's behind one the template compiler or a modifier wrapped, and the name it goes by. */
    const unwrap = (handler: any, instance: any): { name?: string; fn: unknown } => {
      // `@click.prevent="save"`: the wrapper is kept on the function it wraps.
      const held = [instance?.devtoolsRawSetupState, instance?.type?.methods && instance.ctx];
      for (const values of held) {
        for (const key of Object.keys(values ?? {}).slice(0, 300)) {
          const value = Object.getOwnPropertyDescriptor(values, key)?.value;
          const wraps = typeof value === 'function' && (Object.getOwnPropertyDescriptor(value, '_withMods')?.value ?? Object.getOwnPropertyDescriptor(value, '_withKeys')?.value);
          if (wraps && Object.values(wraps).includes(handler)) return { name: key, fn: instance.type?.methods?.[key] ?? value };
        }
      }
      if (handler.name) return { name: handler.name, fn: handler };
      // `$event => ($setup.withArgument(2))`, `(...args) => ($options.toggle && $options.toggle(...args))`.
      // One that does more than call a function is the app's inline code.
      const name = /^[^=]*=>\s*\(?\s*(?:\$setup|\$options|_ctx|\$props)\.([A-Za-z_$][\w$]*)\s*(?:&&|\()/.exec(Function.prototype.toString.call(handler).slice(0, 300))?.[1];
      if (!name) return { fn: handler };
      const raw = instance?.devtoolsRawSetupState;
      const own = (raw && Object.getOwnPropertyDescriptor(raw, name)?.value) ?? instance?.type?.methods?.[name];
      return { name, fn: typeof own === 'function' ? own : handler };
    };

    const clock = timer('vue');
    let closing = false;
    const known = (version?: unknown, note?: string) => host.found({ name: 'vue', ...(typeof version === 'string' && { version }), renders: note === undefined, ...(note && { note }) });
    const onPerf = (event: string, args: any[]) => {
      if (!on || stopped) return;
      guarded('Vue', off, () => {
        const [, , instance, type, at] = args;
        if (typeof at !== 'number') return;
        if (event === 'perf:start') {
          clock.begin(nameOf(instance) ?? 'Anonymous', at);
          // Mounting holds the first render and its patch: the component counts once.
          if (type === 'render') clock.renders('', true);
          return;
        }
        clock.end(at, type === 'mount');
        if (clock.running || closing) return;
        // Vue updates all that changed in one go: what follows in the same task is the same commit.
        closing = true;
        Promise.resolve().then(() => {
          closing = false;
          if (!clock.running) clock.close();
        });
      });
    };
    const hook = scope.__VUE_DEVTOOLS_GLOBAL_HOOK__;
    const version = () => {
      for (const element of [...(document?.body?.children ?? [])].slice(0, 50)) {
        const found = element.__vue_app__?.version;
        if (found) return found;
      }
      return undefined;
    };
    if (host.vueWaiting && host.vueWaiting.length > 0) {
      const own = {
        enabled: true,
        emit(event: string, ...args: any[]) {
          if (event === 'perf:start' || event === 'perf:end') onPerf(event, args);
          else if (event === 'app:init') known(args[1]);
        },
      };
      for (const give of host.vueWaiting.splice(0)) give(own);
      undo.push(() => {
        own.emit = () => {};
      });
      known(version());
    } else if (typeof hook?.on === 'function') {
      // Vue's own developer tools are there: both listen.
      const started = (...args: any[]) => onPerf('perf:start', args);
      const ended = (...args: any[]) => onPerf('perf:end', args);
      hook.on('perf:start', started);
      hook.on('perf:end', ended);
      undo.push(() => {
        hook.off?.('perf:start', started);
        hook.off?.('perf:end', ended);
      });
      known(version());
    } else {
      known(version(), 'Vue reports render times only when Capybara starts before the app: import the file that calls init() first.');
    }

    return {
      take(element, type) {
        if (!on) return undefined;
        return guarded('Vue', off, () => {
          let at = element;
          for (let up = 0; at && !instanceOf(at) && up < MAX_UP; up++) at = at.parentElement;
          const instance = instanceOf(at);
          if (!instance) return undefined;
          const taken: Taken = { instance };
          for (let up = 0, held = element; held && up < MAX_UP; up++, held = held.parentElement) {
            const handler = propsFor(listenersOf(held), type, (invoker) => invoker?.value);
            if (!handler) continue;
            taken.handler = handler;
            taken.by = instanceOf(held);
            break;
          }
          // A library's component handles the press itself, and hands it on to what the app gave it.
          for (let by = taken.by ?? instance, up = 0; by && !ofApp(by) && up < MAX_UP; up++, by = by.parent) {
            const given = propsFor(by.vnode?.props, type, (value) => value);
            const giver = by.vnode?.ctx ?? by.parent;
            if (given && ofApp(giver)) {
              taken.handler = given;
              taken.by = giver;
              break;
            }
          }
          return taken;
        });
      },
      describe(value) {
        return (
          guarded('Vue', off, () => {
            const taken = value as Taken;
            let instance = ofApp(taken.by) ? taken.by : taken.instance;
            for (let up = 0; instance && !ofApp(instance) && up < MAX_UP; up++) instance = instance.parent;
            if (!instance) return { ...(nameOf(taken.instance) && { component: nameOf(taken.instance) }) };
            const handler = taken.handler && ofApp(taken.by) ? unwrap(taken.handler, taken.by) : undefined;
            const component = nameOf(instance);
            return {
              ...(component && { component }),
              ...(handler && { handler: handler.name && IDENTIFIER.test(handler.name) ? handler.name.slice(0, 80) : 'inline handler' }),
              // Vue keeps the file a component is in, and no line.
              source: placeAt(instance.type.__file, 0, 0, handler?.fn),
            };
          }) ?? {}
        );
      },
    };
  };

  // ---------------------------------------------------------------------------
  // Svelte 5 and 4
  // ---------------------------------------------------------------------------

  const svelte = (): FrameworkReader => {
    let on = true;
    const off = () => {
      on = false;
    };
    interface Taken {
      meta: any;
      handler?: unknown;
      /** Where the element with the handler was written. */
      at?: any;
    }
    const version = [...(scope.__svelte?.v ?? [])].map(String).sort().at(-1);
    // Version 4 counts lines from 0.
    const first = version === undefined || Number.parseInt(version, 10) >= 5 ? 0 : 1;
    host.found({ name: 'svelte', ...(version && { version }), renders: false, note: 'Svelte does not say how long its components take to render.' });
    /** Svelte 5 keeps the listeners it delegates on the element, in one of two places by version, and no others. */
    const heldBy = (element: any, event: string): unknown => {
      let found: any = element[`__${event}`];
      for (const key of Object.getOwnPropertySymbols(element)) if (key.description === 'events') found ??= element[key]?.[event];
      return Array.isArray(found) ? found[0] : found;
    };
    return {
      take(element, type) {
        if (!on) return undefined;
        return guarded('Svelte', off, () => {
          let meta: any;
          const taken: { handler?: unknown; at?: any } = {};
          for (let up = 0, at = element; at && up < MAX_UP && !(meta && taken.handler); up++, at = at.parentElement) {
            meta ??= at.__svelte_meta;
            if (taken.handler) continue;
            for (const event of eventsOf(type)) {
              const handler = heldBy(at, event);
              if (typeof handler !== 'function') continue;
              taken.handler = handler;
              taken.at = at.__svelte_meta;
              break;
            }
          }
          return meta?.loc ? { meta, ...taken } : undefined;
        });
      },
      describe(value) {
        return (
          guarded('Svelte', off, () => {
            const { meta, handler, at } = value as Taken;
            const written = at?.loc ? at : meta;
            let { file, line, column } = written.loc;
            line += first;
            column += 1;
            let name: string | undefined;
            if (typeof handler === 'function') {
              const text = Function.prototype.toString.call(handler);
              // `$.apply(() => tools.toggle, this, $$args, App, [34, 32])`: the place is the expression's.
              const applied = /\$\.apply\(\s*\(\)\s*=>\s*(?:\$\$props\.|\$\.get\()?([\w$.]+?)\)?\s*,[^[]*\[\s*(\d+)\s*,\s*(\d+)\s*\]/.exec(text.slice(0, 600));
              if (applied) {
                name = applied[1]!.split('.').at(-1);
                line = Number(applied[2]);
                column = Number(applied[3]) + 1;
              } else if (handler.name && !new RegExp(`^(?:${eventsOf('click').concat(KEYBOARD).join('|')})(?:_\\d+)?$`).test(handler.name)) name = handler.name;
              // `onclick={() => withArgument(2)}`, compiled to a function named after the event.
              else name = /^[^{]*\{\s*return (?:\$\.\w+\()?([A-Za-z_][\w$]*)\(/.exec(text.slice(0, 300))?.[1];
            }
            // The nearest component around it is the one it is written in; the page's own has none.
            let parent = written.parent;
            for (let up = 0; parent && parent.type !== 'component' && up < MAX_UP; up++) parent = parent.parent;
            const component = parent?.componentTag ?? nameOfFile(file);
            return {
              ...(component && { component }),
              ...(handler !== undefined && { handler: name && IDENTIFIER.test(name) ? name.slice(0, 80) : 'inline handler' }),
              ...(!inPackage(file) && { source: { file, line, column } }),
            };
          }) ?? {}
        );
      },
    };
  };

  // ---------------------------------------------------------------------------
  // Angular 17 and later
  // ---------------------------------------------------------------------------

  const angular = (): FrameworkReader => {
    let on = true;
    const off = () => {
      on = false;
    };
    interface Taken {
      component: any;
      element: any;
      /** The listeners that ran since, outermost last: Angular says so as it calls each. */
      ran: Array<{ instance: any; listener: any }>;
    }
    const ng = scope.ng;
    const infoOf = (component: any): { className?: string; filePath?: string; lineNumber?: number } | undefined => component?.constructor?.ɵcmp?.debugInfo;
    const nameOf = (component: any): string | undefined => infoOf(component)?.className ?? component?.constructor?.name?.replace(/^_/, '');
    const ofApp = (component: any) => {
      const file = infoOf(component)?.filePath;
      return typeof file === 'string' && !inPackage(file);
    };
    let current: Taken | undefined;
    /** Between the events 14 and 15; after them a development build checks everything once more for changes. */
    let updating = false;
    const clock = timer('angular');
    const version = document?.querySelector?.('[ng-version]')?.getAttribute('ng-version') ?? undefined;
    // Before 20.3 there is room for one listener only, which would take the place of Angular's own tools.
    const [major = 0, minor = 0] = (version ?? '').split('.').map(Number);
    const shared = typeof ng.ɵsetProfiler === 'function' && (major > 20 || (major === 20 && minor >= 3));
    if (shared) {
      const remove = ng.ɵsetProfiler((event: number, instance: any, fn: any) => {
        if (!on || stopped) return;
        guarded('Angular', off, () => {
          // What a listener and its component are is looked at later.
          if (event === 6) current?.ran.push({ instance, listener: fn });
          else if (event === 14 || event === 15) updating = event === 14;
          else if (event === 18) clock.begin('', now());
          // Its template runs: a component that had nothing new is begun and ended without.
          else if (event === 2 || event === 0) clock.renders(nameOf(instance) ?? 'Anonymous', updating);
          else if (event === 19) clock.end(now());
          else if (event === 13 && !clock.running) clock.close();
        });
      });
      undo.push(() => typeof remove === 'function' && remove());
    }
    host.found({
      name: 'angular',
      ...(version && { version }),
      renders: shared,
      ...(!shared && { note: 'Angular tells render times and handlers from version 20.3 on.' }),
    });
    return {
      take(element, _type) {
        if (!on) return undefined;
        return guarded('Angular', off, () => {
          const component = ng.getOwningComponent(element);
          if (!component) return undefined;
          current = { component, element, ran: [] };
          return current;
        });
      },
      describe(value) {
        return (
          guarded('Angular', off, () => {
            const taken = value as Taken;
            let component = taken.component;
            for (let up = 0; component && !ofApp(component) && up < MAX_UP; up++) {
              const host = ng.getHostElement(component);
              component = host && ng.getOwningComponent(host);
            }
            let handler: string | undefined;
            let fn: unknown;
            for (const { instance, listener } of taken.ran) {
              // `App_Template_button_click_3_listener() { return ctx.slowSave(); }`, and a host listener's
              // `OptionsPanel_click_HostBindingHandler() { return ctx.toggle(); }`.
              const owner = /^(\w+?)_(?:Template|\w+_HostBindingHandler)/.exec(listener?.name ?? '')?.[1];
              const call = /\bctx\w*\.([A-Za-z_$][\w$]*(?:\.[\w$]+)?)\(/.exec(Function.prototype.toString.call(listener).slice(0, 600))?.[1];
              const of = owner && nameOf(instance) !== owner && nameOf(taken.component) === owner ? taken.component : instance;
              if (!ofApp(of)) continue;
              component = of;
              handler = call ?? 'inline handler';
              // Looked up without running a getter of the app's.
              for (let from = of; from && call && !fn; from = Object.getPrototypeOf(from)) fn = Object.getOwnPropertyDescriptor(from, call)?.value;
              fn = typeof fn === 'function' ? fn : undefined;
              break;
            }
            const info = infoOf(component);
            const name = nameOf(component ?? taken.component);
            return {
              ...(name && { component: name }),
              ...(handler && { handler: handler.slice(0, 80) }),
              ...(info?.filePath && { source: placeAt(info.filePath, info.lineNumber ?? 0, info.lineNumber ? 1 : 0, fn) }),
            };
          }) ?? {}
        );
      },
    };
  };

  // ---------------------------------------------------------------------------

  const readers: FrameworkReader[] = [];
  const has = { vue: false, svelte: false, angular: false };
  /** A page can have several, and come to have one later: looked for again at each press. */
  const look = () => {
    if (!has.vue && (scope.__VUE__ || host.vueWaiting?.length)) {
      has.vue = true;
      guarded('Vue', () => {}, () => readers.push(vue()));
    }
    if (!has.svelte && scope.__svelte) {
      has.svelte = true;
      guarded('Svelte', () => {}, () => readers.push(svelte()));
    }
    if (!has.angular && typeof scope.ng?.getOwningComponent === 'function') {
      has.angular = true;
      guarded('Angular', () => {}, () => readers.push(angular()));
    }
  };
  look();
  const looking: FrameworkReader = {
    take() {
      look();
      return undefined;
    },
    describe: () => ({}),
  };
  readers.unshift(looking);
  return {
    readers,
    stop() {
      stopped = true;
      readers.length = 0;
      for (const one of undo) one();
    },
  };
}
