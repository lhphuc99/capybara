import type { PerfTaskPayload } from '@capybara-devtools/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { timeTasks } from '../src/index.js';

/** A worker's global: an EventTarget with timers, and `onmessage` on its prototype as browsers have it. */
class Scope extends EventTarget {
  #handler: ((event: Event) => void) | null = null;
  #listener = (event: Event) => this.#handler?.call(this, event);
  constructor() {
    super();
    super.addEventListener('message', this.#listener);
  }
  get onmessage() {
    return this.#handler;
  }
  set onmessage(handler: ((event: Event) => void) | null) {
    this.#handler = typeof handler === 'function' ? handler : null;
  }
  setTimeout(callback: unknown, _ms?: number, ...args: unknown[]) {
    timers.push(() => (callback as (...args: unknown[]) => void)(...args));
    return timers.length;
  }
  setInterval(callback: unknown, _ms?: number, ...args: unknown[]) {
    return this.setTimeout(callback, 0, ...args);
  }
}

let timers: Array<() => void> = [];
let clock = 0;
const busy = (ms: number) => (clock += ms);
const post = (scope: EventTarget, data: unknown = null) => scope.dispatchEvent(new MessageEvent('message', { data }));

function setup() {
  const scope = new Scope() as Scope & { addEventListener: EventTarget['addEventListener'] };
  const tasks: PerfTaskPayload[] = [];
  const stop = timeTasks(scope as unknown as typeof globalThis, (task) => tasks.push(task));
  return { scope, tasks, stop };
}

beforeEach(() => {
  timers = [];
  clock = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());

describe('timeTasks', () => {
  it('reports a message handler that ran for 50 ms or more, by its name, and not a shorter one', () => {
    const { scope, tasks } = setup();
    scope.addEventListener('message', function search() {
      busy(300);
    });
    post(scope);
    scope.addEventListener('message', () => busy(49.9));
    expect(tasks).toEqual([{ start: 1_000, duration: 300, cause: 'message', handler: 'search' }]);
  });

  it('calls a handler as it was: its this, its event, and what it throws', () => {
    const { scope } = setup();
    const seen: unknown[] = [];
    scope.addEventListener('message', function (this: unknown, event) {
      seen.push(this, (event as MessageEvent).data);
    });
    post(scope, { q: 'ada' });
    expect(seen).toEqual([scope, { q: 'ada' }]);
    scope.setTimeout(() => {
      busy(80);
      throw new Error('boom');
    });
    expect(timers[0]).toThrow('boom');
  });

  it('times one that throws too', () => {
    const { scope, tasks } = setup();
    scope.setTimeout(function refresh() {
      busy(80);
      throw new Error('boom');
    });
    expect(timers[0]).toThrow();
    expect(tasks).toEqual([{ start: 1_000, duration: 80, cause: 'timer', handler: 'refresh' }]);
  });

  it('removes the listener an app removes, and adds one it adds twice only once', () => {
    const { scope } = setup();
    const heard = vi.fn();
    scope.addEventListener('message', heard);
    scope.addEventListener('message', heard);
    post(scope);
    expect(heard).toHaveBeenCalledTimes(1);
    scope.removeEventListener('message', heard);
    post(scope);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('removes one that was added before it began', () => {
    const scope = new Scope();
    const heard = vi.fn();
    scope.addEventListener('message', heard);
    timeTasks(scope as unknown as typeof globalThis, () => {});
    scope.removeEventListener('message', heard);
    post(scope);
    expect(heard).not.toHaveBeenCalled();
  });

  it('times onmessage, and gives back the function the app set', () => {
    const { scope, tasks } = setup();
    const handler = function onRequest() {
      busy(120);
    };
    scope.onmessage = handler;
    expect(scope.onmessage).toBe(handler);
    post(scope);
    expect(tasks).toEqual([{ start: 1_000, duration: 120, cause: 'message', handler: 'onRequest' }]);
    scope.onmessage = null;
    post(scope);
    expect(tasks).toHaveLength(1);
  });

  it('passes on the arguments of a timer, leaves other events and other targets alone', () => {
    const { scope } = setup();
    const ran = vi.fn();
    scope.setInterval(ran, 10, 'a', 2);
    timers[0]!();
    expect(ran).toHaveBeenCalledWith('a', 2);
    const port = new EventTarget();
    const heard = vi.fn();
    scope.addEventListener.call(port, 'message', heard);
    port.dispatchEvent(new Event('message'));
    expect(heard).toHaveBeenCalledTimes(1);
    port.removeEventListener('message', heard);
    port.dispatchEvent(new Event('message'));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('puts everything back, and reports no more', () => {
    const { scope, tasks, stop } = setup();
    const handler = () => busy(90);
    scope.onmessage = handler;
    scope.addEventListener('message', () => busy(90));
    stop();
    expect(scope.onmessage).toBe(handler);
    post(scope);
    expect(tasks).toEqual([]);
    expect(clock).toBe(1_180);
    expect(Object.hasOwn(scope, 'onmessage')).toBe(false);
  });
});
