import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PerfCommit, PerfFramework } from '@capybara-devtools/protocol';
import { awaitFrameworks } from '../src/plugins/performance/await-frameworks.js';
import { readFrameworks, type FrameworkReader } from '../src/plugins/performance/frameworks.js';

// Shaped as Vue 3.5.49, Svelte 5.64, Angular 22.3 and 20.3 left them in Chrome 159:
// plans/261109-performance/reports/28-scripts/probe.mjs and probe-angular.mjs.

const scope = globalThis as any;
const SCRIPTS = ['http://localhost:5173/src/App.vue', 'http://localhost:5173/src/main.js', 'http://localhost:5173/node_modules/.vite/deps/vue.js', 'http://cdn.example.com/a.js'];
let commits: PerfCommit[];
let found: PerfFramework[];
let failed: string[];
const host = { report: (commit: PerfCommit) => commits.push(commit), found: (one: PerfFramework) => found.push(one), failed: (name: string, error: unknown) => failed.push(`${name}: ${error}`) };

const element = (own: object, parentElement?: any): any => ({ ...own, parentElement });
const read = (readers: readonly FrameworkReader[], target: any, type = 'click') => {
  for (const reader of readers) {
    const taken = reader.take(target, type);
    if (taken !== undefined) return reader.describe(taken);
  }
  return undefined;
};

beforeEach(() => {
  commits = [];
  found = [];
  failed = [];
  vi.stubGlobal('location', { origin: 'http://localhost:5173' });
  vi.stubGlobal('document', { scripts: [], body: { children: [] }, querySelector: () => null });
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue(SCRIPTS.map((name) => ({ name, initiatorType: 'script' })) as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const name of ['__VUE__', '__svelte', 'ng', '__VUE_DEVTOOLS_GLOBAL_HOOK__', '__VUE_DEVTOOLS_HOOK_REPLAY__']) delete scope[name];
});

describe('Vue', () => {
  const VEI = Symbol('_vei');
  function slowSave() {
    return 'saved';
  }
  const app = { type: { __name: 'App', __file: '/work/shop/src/App.vue' }, devtoolsRawSetupState: { slowSave, count: { value: 1 } }, parent: null } as any;
  const button = (handler: unknown, more: object = {}, instance: any = app) => element({ __vnode: { type: 'button', ctx: instance }, __vueParentComponent: instance, [VEI]: { onClick: { value: handler } }, ...more });
  const vue = () => {
    scope.__VUE__ = true;
    return readFrameworks(host).readers;
  };

  it('names the component, the handler and the function, by its text, in the component’s script alone', () => {
    const text = slowSave.toString();
    const got = read(vue(), button(slowSave))!;
    expect(got).toMatchObject({ component: 'App', handler: 'slowSave', source: { file: '/work/shop/src/App.vue', line: 0, fn: { scripts: ['http://localhost:5173/src/App.vue'], length: text.length } } });
    expect(JSON.stringify(got)).not.toContain('saved');
    expect(failed).toEqual([]);
  });

  it('sees through what the template compiler and modifiers wrap', () => {
    const readers = vue();
    const call = new Function('$setup', 'return $event => ($setup.slowSave(2))')({});
    expect(read(readers, button(call))).toMatchObject({ handler: 'slowSave', source: { fn: { length: slowSave.toString().length } } });
    const inline = new Function('$setup', 'return () => { $setup.busy(40); $setup.count++ }')({});
    expect(read(readers, button(inline))).toMatchObject({ handler: 'inline handler', source: { fn: { length: inline.toString().length } } });
    const wrapped = (...args: unknown[]) => args;
    Object.assign(slowSave, { _withMods: { 'prevent.stop': wrapped } });
    expect(read(readers, button(wrapped))).toMatchObject({ handler: 'slowSave' });
    delete (slowSave as any)._withMods;
    expect(read(readers, button([undefined, slowSave]))).toMatchObject({ handler: 'slowSave' });
  });

  it('reads methods of the Options API, and listeners kept as Vue did before 3.3.5', () => {
    const methods = {
      toggle() {
        return 'toggled';
      },
    };
    const panel = { type: { name: 'OptionsPanel', __file: '/work/shop/src/OptionsPanel.vue', methods }, ctx: {}, parent: app } as any;
    const handler = new Function('$options', 'return (...args) => ($options.toggle && $options.toggle(...args))')({});
    const got = read(vue(), element({ __vueParentComponent: panel, _vei: { onClick: { value: handler } } }));
    expect(got).toMatchObject({ component: 'OptionsPanel', handler: 'toggle', source: { fn: { length: methods.toggle.toString().length } } });
  });

  it('goes up from what was pressed to what listens, and from a library’s component to what the app gave it', () => {
    const readers = vue();
    const parent = button(slowSave);
    expect(read(readers, element({ __vnode: { type: 'span', ctx: app } }, parent))).toMatchObject({ component: 'App', handler: 'slowSave' });
    const library = { type: { name: 'ElButton' }, vnode: { ctx: app, props: { type: 'primary', onClick: slowSave } }, parent: app } as any;
    expect(read(readers, button(() => 'the library’s', {}, library))).toMatchObject({ component: 'App', handler: 'slowSave' });
  });

  it('takes a component’s root element for its own once its parent has rendered again', () => {
    const child = { type: { __name: 'SlowButton', __file: '/work/shop/src/SlowButton.vue' }, parent: app } as any;
    const got = read(vue(), element({ __vnode: { type: child.type, ctx: app }, __vueParentComponent: child, [VEI]: { onClick: { value: slowSave } } }));
    expect(got).toMatchObject({ component: 'SlowButton', source: { file: '/work/shop/src/SlowButton.vue' } });
  });

  it('matches the handler to the press: a key runs onInput, a shift none', () => {
    const readers = vue();
    const field = element({ __vnode: { type: 'input', ctx: app }, [VEI]: { onInput: { value: slowSave } } });
    expect(read(readers, field, 'keydown')).toMatchObject({ handler: 'slowSave' });
    expect(read(readers, field, 'click')).not.toHaveProperty('handler');
    expect(read(readers, field, 'shift')).toEqual({ component: 'App', source: { file: '/work/shop/src/App.vue', line: 0, column: 0 } });
  });

  it('times components from what Vue reports, each one’s own time apart from those inside', async () => {
    const waiting: Array<(hook: unknown) => void> = [];
    let hook: any;
    waiting.push((given) => (hook = given));
    const { stop } = readFrameworks({ ...host, vueWaiting: waiting });
    const row = { type: { __name: 'ListRow' } };
    const perf = (event: string, instance: object, type: string, at: number) => hook.emit(event, {}, 1, instance, type, at);
    hook.emit('app:init', {}, '3.5.49', {});
    perf('perf:start', app, 'render', 100);
    perf('perf:end', app, 'render', 102);
    perf('perf:start', app, 'patch', 102);
    for (let i = 0; i < 2; i++) {
      perf('perf:start', row, 'mount', 103 + i * 4);
      perf('perf:start', row, 'render', 103 + i * 4);
      perf('perf:end', row, 'render', 104 + i * 4);
      perf('perf:end', row, 'mount', 106 + i * 4);
    }
    perf('perf:end', app, 'patch', 112);
    await Promise.resolve();
    expect(commits).toEqual([
      {
        framework: 'vue',
        start: 100,
        duration: 12,
        components: [
          { name: 'App', self: 6, total: 12, count: 1 },
          { name: 'ListRow', self: 6, total: 6, count: 2, mounts: 2 },
        ],
      },
    ]);
    expect(found.at(-1)).toEqual({ name: 'vue', version: '3.5.49', renders: true });
    stop();
    perf('perf:start', app, 'render', 200);
    perf('perf:end', app, 'render', 260);
    await Promise.resolve();
    expect(commits).toHaveLength(1);
  });

  it('shares the hook of Vue’s own developer tools', () => {
    const on = vi.fn();
    const off = vi.fn();
    scope.__VUE_DEVTOOLS_GLOBAL_HOOK__ = { on, off, emit() {} };
    scope.__VUE__ = true;
    const { stop } = readFrameworks(host);
    expect(on.mock.calls.map(([event]) => event)).toEqual(['perf:start', 'perf:end']);
    expect(found[0]!.renders).toBe(true);
    stop();
    expect(off).toHaveBeenCalledTimes(2);
  });

  it('lets go of Vue when what it reads throws, and says so, once', () => {
    const readers = vue();
    const broken = Object.defineProperty({}, '__vnode', { get: () => { throw new Error('moved'); } });
    expect(read(readers, broken)).toBeUndefined();
    expect(read(readers, button(slowSave))).toBeUndefined();
    expect(failed).toEqual(['Vue: Error: moved']);
  });
});

describe('Svelte', () => {
  const EVENTS = Symbol('events');
  const loc = (file: string, line: number, column: number) => ({ file, line, column });
  const svelte = (version = '5') => {
    scope.__svelte = { v: new Set([version]) };
    return readFrameworks(host).readers;
  };
  function slowSave() {
    return 1;
  }

  it('says where the element with the handler was written, in both places Svelte 5 keeps handlers', () => {
    const readers = svelte();
    const meta = { loc: loc('src/App.svelte', 26, 2), parent: null };
    for (const held of [{ [EVENTS]: { click: slowSave } }, { __click: slowSave }, { __click: [slowSave, 'argument'] }]) {
      expect(read(readers, element({ __svelte_meta: meta, ...held }))).toEqual({ component: 'App', handler: 'slowSave', source: { file: 'src/App.svelte', line: 26, column: 3 } });
    }
    expect(found).toEqual([{ name: 'svelte', version: '5', renders: false, note: expect.stringContaining('does not say how long') }]);
  });

  it('names what an inline handler calls, or the prop it was given, at the place the compiler tells', () => {
    const readers = svelte();
    const meta = { loc: loc('src/SlowButton.svelte', 5, 0), parent: { type: 'if', parent: { type: 'component', componentTag: 'SlowButton', file: 'src/App.svelte', line: 33, column: 2 } } };
    const at = (source: string) => read(readers, element({ __svelte_meta: meta, [EVENTS]: { click: new Function(`return ${source}`)() } }));
    expect(at('function click() {\n\t\treturn withArgument(2);\n\t}')).toMatchObject({ component: 'SlowButton', handler: 'withArgument' });
    expect(at('function click_2() {\n\t\tbusy(40);\n\t\t$.update(count);\n\t}')).toMatchObject({ handler: 'inline handler' });
    expect(at('function (...$$args) {\n\t\t$.apply(() => $$props.press, this, $$args, SlowButton, [5, 28]);\n\t}')).toMatchObject({ handler: 'press', source: { file: 'src/SlowButton.svelte', line: 5, column: 29 } });
  });

  it('counts lines from 1 for Svelte 4, which does from 0, and has no handler for it', () => {
    expect(read(svelte('4.2.19'), element({ __svelte_meta: { loc: loc('src/App.svelte', 25, 2) } }))).toEqual({ component: 'App', source: { file: 'src/App.svelte', line: 26, column: 3 } });
  });
});

describe('Angular', () => {
  const component = (className: string, filePath: string | undefined, lineNumber = 26, methods: object = {}) => {
    const type = { [`_${className}`]: class {} }[`_${className}`] as any;
    Object.assign(type.prototype, methods);
    if (filePath) type.ɵcmp = { debugInfo: { className, filePath, lineNumber } };
    return new type();
  };
  const app = component('App', 'src/app/app.ts', 26, {
    slowSave() {
      return 'saved';
    },
  });
  const listener = (name: string, body: string) => new Function(`return function ${name}($event) { ${body} }`)();
  const angular = (version = '22.3.4') => {
    vi.stubGlobal('document', { scripts: [], querySelector: () => ({ getAttribute: () => version }) });
    const ng = {
      owners: new Map<object, unknown>(),
      hosts: new Map<object, unknown>(),
      profile: undefined as ((event: number, instance?: unknown, fn?: unknown) => void) | undefined,
      getOwningComponent: (target: object): unknown => ng.owners.get(target) ?? null,
      getHostElement: (of: object): unknown => ng.hosts.get(of),
      ɵsetProfiler: vi.fn((given: any) => {
        ng.profile = given;
        return () => {
          ng.profile = undefined;
        };
      }),
    };
    scope.ng = ng;
    return { ng, ...readFrameworks(host) };
  };

  it('names the method a listener calls, as Angular says which ran, and never calls it', () => {
    const { ng, readers } = angular();
    const button = element({});
    ng.owners.set(button, app);
    const taken = readers.map((reader) => reader.take(button, 'click')).find(Boolean);
    const called = vi.spyOn(Object.getPrototypeOf(app), 'slowSave');
    ng.profile!(6, app, listener('App_Template_button_click_3_listener', 'return ctx.slowSave();'));
    ng.profile!(7, app);
    called.mockRestore();
    const got = readers.at(-1)!.describe(taken);
    expect(got).toMatchObject({ component: 'App', handler: 'slowSave', source: { file: 'src/app/app.ts', line: 26, column: 1, fn: { scripts: expect.arrayContaining(['http://localhost:5173/src/main.js']) } } });
    expect(called).not.toHaveBeenCalled();
  });

  it('reads a host listener’s own component, and goes up from a library’s', () => {
    const { ng, readers } = angular();
    const panel = component('OptionsPanel', 'src/app/options-panel.ts', 5, { toggle() { return 1; } });
    const section = element({});
    ng.owners.set(section, panel);
    const taken = readers.map((reader) => reader.take(section, 'click')).find(Boolean);
    ng.profile!(6, app, listener('OptionsPanel_click_HostBindingHandler', 'return ctx.toggle();'));
    expect(readers.at(-1)!.describe(taken)).toMatchObject({ component: 'OptionsPanel', handler: 'toggle', source: { line: 5 } });

    const kit = component('MatButton', undefined);
    const inner = element({});
    const hostElement = element({});
    ng.owners.set(inner, kit);
    ng.hosts.set(kit, hostElement);
    ng.owners.set(hostElement, app);
    expect(read(readers, inner)).toEqual({ component: 'App', source: { file: 'src/app/app.ts', line: 26, column: 1 } });
  });

  it('times what each component rendered, and counts those whose template ran outside the check that follows', () => {
    const { ng } = angular();
    const row = component('ListRow', 'src/app/list-row.ts');
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    const at = (ms: number, event: number, instance?: unknown) => {
      time = ms;
      ng.profile!(event, instance);
    };
    at(0, 12);
    for (const [from, pass] of [[0, 14], [20, 15]] as const) {
      at(from, pass);
      at(from, 18);
      at(from, 2, app);
      at(from + 1, 3, app);
      at(from + 1, 18);
      at(from + 1, 2, row);
      at(from + 4, 19, row);
      // Nothing new: begun and ended without its template.
      at(from + 4, 18);
      at(from + 4, 19, row);
      at(from + 5, 19, app);
    }
    at(25, 13);
    expect(commits).toEqual([
      {
        framework: 'angular',
        start: 0,
        duration: 10,
        components: [
          { name: 'ListRow', self: 6, total: 6, count: 1 },
          { name: 'App', self: 4, total: 10, count: 1 },
        ],
      },
    ]);
  });

  it('leaves the one place for a profiler alone before 20.3, and gives it back after', () => {
    const old = angular('19.2.25');
    expect(old.ng.ɵsetProfiler).not.toHaveBeenCalled();
    expect(found.at(-1)).toMatchObject({ renders: false, note: expect.stringContaining('20.3') });
    const recent = angular('20.3.36');
    expect(recent.ng.profile).toBeDefined();
    recent.stop();
    expect(recent.ng.profile).toBeUndefined();
  });
});

describe('loading the readers', () => {
  const settle = () => new Promise((done) => setTimeout(done, 20));

  it('loads nothing for a page with none of them', async () => {
    const load = vi.fn(async () => ({ readFrameworks }));
    const { reader, stop } = awaitFrameworks(load, host);
    await settle();
    expect(reader.take(element({}), 'click')).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    stop();
  });

  it('loads them as Vue starts, and gives it the hook it asked for', async () => {
    const load = vi.fn(async () => ({ readFrameworks }));
    const { stop } = awaitFrameworks(load, host);
    // What Vue does with no hook there: `replay.push((newHook) => setDevtoolsHook(newHook, target))`.
    const give = vi.fn();
    scope.__VUE_DEVTOOLS_HOOK_REPLAY__.push(give);
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(give).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(scope.__VUE_DEVTOOLS_HOOK_REPLAY__).toHaveLength(1);
    stop();
  });

  it('finds a framework that comes later at the next press, and leaves a hook that is there alone', async () => {
    scope.__VUE_DEVTOOLS_GLOBAL_HOOK__ = { on() {}, emit() {} };
    const load = vi.fn(async () => ({ readFrameworks }));
    const { reader, stop } = awaitFrameworks(load, host);
    expect(scope.__VUE_DEVTOOLS_HOOK_REPLAY__).toBeUndefined();
    await settle();
    scope.__svelte = { v: new Set(['5']) };
    const button = element({ __svelte_meta: { loc: { file: 'src/App.svelte', line: 3, column: 0 } } });
    expect(reader.take(button, 'click')).toBeUndefined();
    await settle();
    const taken = reader.take(button, 'click');
    expect(reader.describe(taken)).toMatchObject({ component: 'App' });
    stop();
  });
});
