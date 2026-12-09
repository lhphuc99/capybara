// Why React rendered a component again, summed over the updates the SDK looked at. Shared by the Performance tab,
// get_performance and the rerender insight, so all three say the same.

/** How a prop changed: a new function or a new object (or array, or element) where the old one was, new child
 * elements, or a value that is not the same. Only identity is compared: what a prop holds is never read. */
export type PropChangeKind = 'function' | 'object' | 'children' | 'value';

export type RenderReason = 'parent' | 'props' | 'state' | 'context';

export interface PerfRenderWhy {
  /** Updates looked at: at most 50 of a component in a commit. Mounts are not counted. */
  sampled: number;
  /** Updates with every prop as before: it rendered because a component above it did. */
  parent: number;
  /** Updates where a prop changed; `changed` names them. */
  props: number;
  /** Updates of its own: a state hook, or a store it reads through useSyncExternalStore, changed. */
  state: number;
  /** Updates because a context it reads changed. */
  context: number;
  /** The props that changed most often, at most five. */
  changed?: Array<{ name: string; kind: PropChangeKind; count: number }>;
  /** The rendered component above it, which rendered it when its props were as before. */
  by?: string;
}

export const WHY_MAX_PROPS = 5;

/** The sum of several components' or commits' reasons; undefined when none has any. */
export function sumWhy(items: Iterable<PerfRenderWhy | undefined>): PerfRenderWhy | undefined {
  let total: PerfRenderWhy | undefined;
  const changed = new Map<string, { name: string; kind: PropChangeKind; count: number }>();
  for (const why of items) {
    if (!why || typeof why.sampled !== 'number') continue;
    total ??= { sampled: 0, parent: 0, props: 0, state: 0, context: 0 };
    total.sampled += why.sampled;
    total.parent += why.parent ?? 0;
    total.props += why.props ?? 0;
    total.state += why.state ?? 0;
    total.context += why.context ?? 0;
    if (why.by && !total.by) total.by = why.by;
    for (const prop of why.changed ?? []) {
      const key = `${prop.kind} ${prop.name}`;
      const known = changed.get(key);
      if (known) known.count += prop.count;
      else changed.set(key, { ...prop });
    }
  }
  if (total && changed.size > 0) total.changed = [...changed.values()].sort((a, b) => b.count - a.count).slice(0, WHY_MAX_PROPS);
  return total;
}

export interface RenderWhySummary {
  reason: RenderReason;
  /** The updates it explains, of `sampled`. */
  count: number;
  sampled: number;
  share: number;
}

/** The reason most of the updates looked at had. */
export function mainReason(why: PerfRenderWhy | undefined): RenderWhySummary | undefined {
  if (!why || why.sampled <= 0) return undefined;
  const reasons: Array<[RenderReason, number]> = [
    ['parent', why.parent],
    ['props', why.props],
    ['state', why.state],
    ['context', why.context],
  ];
  const [reason, count] = reasons.reduce((best, item) => (item[1] > best[1] ? item : best));
  return { reason, count, sampled: why.sampled, share: count / why.sampled };
}

/** One changed prop in a few words: `onSelect: new function`, `price changed`. */
export function propChangeText(prop: { name: string; kind: PropChangeKind }): string {
  switch (prop.kind) {
    case 'function':
      return `${prop.name}: new function`;
    case 'object':
      return `${prop.name}: new object`;
    case 'children':
      return 'new children';
    default:
      return `${prop.name} changed`;
  }
}

const REASON_TEXT: Record<Exclude<RenderReason, 'props'>, string> = {
  parent: 'parent rendered',
  state: 'own state changed',
  context: 'context changed',
};

/** Why a component rendered, in a few words for a list; with its share when other reasons are common too. */
export function whyLabel(why: PerfRenderWhy | undefined): string | undefined {
  const main = mainReason(why);
  if (!main || main.count === 0) return undefined;
  const top = why!.changed?.[0];
  const text = main.reason === 'props' ? (top ? propChangeText(top) : 'props changed') : REASON_TEXT[main.reason];
  return main.share >= 0.6 ? text : `${text} (${Math.round(main.share * 100)}%)`;
}
