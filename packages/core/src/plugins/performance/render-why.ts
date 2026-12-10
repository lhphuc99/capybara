import type { PerfRenderWhy, PropChangeKind } from '@capybara-devtools/protocol';
import { WHY_MAX_PROPS } from '@capybara-devtools/protocol';
import type { Fiber } from '../state/fibers.js';

// Only React's own objects are read here (props objects, hook lists, context dependencies), compared by identity.
// What the app's props hold is never read: a tracking proxy, as Valtio's useSnapshot returns, would note the read
// and render its component again later, and MobX can warn about reads outside a reaction.

export type UpdateReason =
  | { reason: 'parent' | 'state' | 'context' }
  | { reason: 'props'; props: Array<{ name: string; kind: PropChangeKind }> };

const CLASS_COMPONENT = 1;
/** Hooks and context dependencies are followed at most this far. */
const MAX_LINKS = 500;

/** Why a component that had rendered before rendered again in this commit; `previous` is its fiber from then. */
export function whyRendered(fiber: Fiber, previous: Fiber): UpdateReason {
  const before = previous.memoizedProps;
  const after = fiber.memoizedProps;
  if (before !== after && isObject(before) && isObject(after)) {
    const props = changedProps(before, after);
    if (props.length > 0) return { reason: 'props', props };
  }
  if (stateChanged(fiber, previous)) return { reason: 'state' };
  if (contextChanged(fiber, previous)) return { reason: 'context' };
  // A parent that renders makes a new props object; with the same one, the update came from the component itself.
  return { reason: before === after ? 'state' : 'parent' };
}

function changedProps(before: Record<string, unknown>, after: Record<string, unknown>): Array<{ name: string; kind: PropChangeKind }> {
  const changed: Array<{ name: string; kind: PropChangeKind }> = [];
  for (const name of Object.keys(after)) {
    const old = before[name];
    const value = after[name];
    if (!Object.is(old, value)) changed.push({ name, kind: kindOf(name, old, value) });
  }
  for (const name of Object.keys(before)) {
    if (!Object.prototype.hasOwnProperty.call(after, name)) changed.push({ name, kind: 'value' });
  }
  return changed;
}

function kindOf(name: string, old: unknown, value: unknown): PropChangeKind {
  if (typeof old === 'function' && typeof value === 'function') return 'function';
  const objects = typeof old === 'object' && old !== null && typeof value === 'object' && value !== null;
  if (!objects) return 'value';
  return name === 'children' ? 'children' : 'object';
}

function stateChanged(fiber: Fiber, previous: Fiber): boolean {
  if (fiber.tag === CLASS_COMPONENT) return fiber.memoizedState !== previous.memoizedState;
  let hook: unknown = fiber.memoizedState;
  let old: unknown = previous.memoizedState;
  for (let i = 0; i < MAX_LINKS && isObject(hook) && isObject(old); i++) {
    if (canScheduleUpdate(hook.queue) && hook.memoizedState !== old.memoizedState) return true;
    hook = hook.next;
    old = old.next;
  }
  return false;
}

/** useState, useReducer, useTransition and useActionState queue pending updates; useSyncExternalStore keeps the store's getSnapshot. */
function canScheduleUpdate(queue: unknown): boolean {
  return isObject(queue) && ('pending' in queue || typeof queue.getSnapshot === 'function');
}

function contextChanged(fiber: Fiber, previous: Fiber): boolean {
  let item: unknown = fiber.dependencies?.firstContext;
  let old: unknown = previous.dependencies?.firstContext;
  for (let i = 0; i < MAX_LINKS && isObject(item) && isObject(old); i++) {
    // Read in another order this time: nothing to compare.
    if (item.context !== old.context) return false;
    if (!Object.is(item.memoizedValue, old.memoizedValue)) return true;
    item = item.next;
    old = old.next;
  }
  return false;
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null;
}

/** Reasons counted for one component name in one commit, before they become a PerfRenderWhy. */
export class WhyCount {
  sampled = 0;
  parent = 0;
  props = 0;
  state = 0;
  context = 0;
  by: string | undefined;
  private changed = new Map<string, { name: string; kind: PropChangeKind; count: number }>();

  add(update: UpdateReason, above: string | undefined): void {
    this.sampled++;
    if (update.reason !== 'props') {
      this[update.reason]++;
      if (update.reason === 'parent' && above && !this.by) this.by = above;
      return;
    }
    this.props++;
    for (const prop of update.props) {
      const key = `${prop.kind} ${prop.name}`;
      const known = this.changed.get(key);
      if (known) known.count++;
      else this.changed.set(key, { ...prop, count: 1 });
    }
  }

  result(): PerfRenderWhy {
    const changed = [...this.changed.values()].sort((a, b) => b.count - a.count).slice(0, WHY_MAX_PROPS);
    return {
      sampled: this.sampled,
      parent: this.parent,
      props: this.props,
      state: this.state,
      context: this.context,
      ...(changed.length > 0 && { changed }),
      ...(this.by && { by: this.by }),
    };
  }
}
