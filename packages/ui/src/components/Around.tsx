import { momentOf, momentText, offsetText, type Moment, type MomentItem, type MomentTab, type RowRef } from '@capybara-devtools/protocol';
import { useMemo, useRef } from 'react';
import { useKept } from '../keep';
import { useListKeys } from '../listKeys';
import { readPref, writePref } from '../prefs';
import { reveal } from '../reveal';
import { useStore } from '../store';
import { CopyButton } from './CopyButton';

const TABS: Array<{ id: MomentTab; label: string }> = [
  { id: 'logs', label: 'Logs' },
  { id: 'network', label: 'Network' },
  { id: 'state', label: 'State' },
  { id: 'performance', label: 'Performance' },
];
const LABELS = Object.fromEntries(TABS.map(({ id, label }) => [id, label])) as Record<MomentTab, string>;
const WINDOWS = [1_000, 2_000, 10_000];
const NONE: ReadonlySet<MomentTab> = new Set();
const OPEN_KEY = 'capybara:around';

/** How far around it looks, and the tabs left out, are the same wherever it is shown. */
const useReach = () => useKept('around:reach', 2_000);

function useMoment(sessionId: string, anchor: RowRef, reach: number): Moment | undefined {
  const session = useStore((state) => state.sessions[sessionId]);
  const { tab, key, list } = anchor;
  const { logs, network, state, perf } = session ?? {};
  const url = session?.meta.info.url;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the lists say when the session has more to tell; each event also makes a new session
  return useMemo(
    () => (session ? momentOf(session, { tab, key, ...(list !== undefined && { list }) }, { before: reach, after: reach, pageUrl: url }) : undefined),
    [logs, network, state, perf, url, tab, key, list, reach],
  );
}

const sameRow = (a: RowRef, b: RowRef) => a.tab === b.tab && a.key === b.key && a.list === b.list;

/** What else was recorded around a row, from every tab, in order; each line leads to its own row. */
export function Around({ sessionId, anchor, title }: { sessionId: string; anchor: RowRef; title?: string }) {
  const [reach, setReach] = useReach();
  const moment = useMoment(sessionId, anchor, reach);
  const [without, setWithout] = useKept('around:without', NONE);
  const listRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => moment?.items.filter((item) => item.anchor || !without.has(item.ref.tab)) ?? [], [moment, without]);
  const leads = (item: MomentItem) => !item.anchor && !sameRow(item.ref, anchor);
  const keys = useMemo(() => items.map((_, index) => index), [items]);
  const go = (index: number) => {
    const item = items[index];
    if (item && leads(item)) reveal(sessionId, item.ref, anchor);
  };
  const onKey = useListKeys({ listRef, keys, onMove: () => {}, onActivate: go });

  if (!moment) return <p className="note">The app did not say when this happened, so nothing can be placed around it.</p>;
  const others = moment.items.filter((item) => !item.anchor);
  const shown = { ...moment, items };
  const lasted = moment.end !== undefined && items.some((item) => item.during);
  const toggle = (tab: MomentTab) =>
    setWithout((current) => {
      const next = new Set(current);
      if (!next.delete(tab)) next.add(tab);
      return next;
    });
  return (
    <section className="around" aria-label="Around this">
      <div className="around-head">
        {title && <b>{title}</b>}
        <span className="around-reach">
          {WINDOWS.map((ms) => (
            <button key={ms} type="button" aria-pressed={reach === ms} title={`What happened up to ${ms / 1_000} s before and after`} onClick={() => setReach(ms)}>
              ±{ms / 1_000} s
            </button>
          ))}
        </span>
        <span className="chips">
          {TABS.map(({ id, label }) => {
            const count = others.filter((item) => item.ref.tab === id).length;
            return (
              (count > 0 || without.has(id)) && (
                <button key={id} type="button" className={`chip of-${id}`} aria-pressed={!without.has(id)} onClick={() => toggle(id)}>
                  <i className="around-dot" />
                  {label} <span className="n">{count}</span>
                </button>
              )
            );
          })}
        </span>
        <span className="spacer" />
        <CopyButton className="link-button around-copy" label="Copy this list as text" text={() => momentText(shown)}>
          Copy
        </CopyButton>
      </div>
      {moment.omitted.before > 0 && <p className="around-more">{moment.omitted.before.toLocaleString('en-US')} earlier not shown</p>}
      <div className="around-list" ref={listRef} role="listbox" aria-label="What happened around this, oldest first">
        {items.map((item, index) => (
          <div
            key={`${item.ref.tab}:${item.ref.list ?? ''}:${item.ref.key}:${item.label}:${item.at}`}
            role="option"
            aria-selected={item.anchor === true}
            tabIndex={item.anchor ? 0 : -1}
            data-row={index}
            className={`around-item of-${item.ref.tab}${item.tone ? ` tone-${item.tone}` : ''}${item.anchor ? ' anchor' : ''}${item.during ? ' during' : ''}${leads(item) ? ' leads' : ''}`}
            title={leads(item) ? `Show in ${LABELS[item.ref.tab]}` : undefined}
            onClick={() => go(index)}
            onKeyDown={(event) => onKey(event, index)}
          >
            <span className="around-when">{item.anchor ? 'this' : offsetText(item, moment)}</span>
            <i className="around-dot" />
            <span className="around-label">
              {item.label}
              {item.count !== undefined && item.label !== 'messages' && ` ×${item.count}`}
            </span>
            <span className="around-what">{item.title}</span>
            <span className="around-note">{item.note}</span>
            <span className="around-go">{leads(item) && `${LABELS[item.ref.tab]} →`}</span>
          </div>
        ))}
      </div>
      {moment.omitted.after > 0 && <p className="around-more">{moment.omitted.after.toLocaleString('en-US')} later not shown</p>}
      {others.length === 0 ? (
        <p className="around-more">Nothing else was recorded within {reach / 1_000} s.</p>
      ) : (
        lasted && <p className="around-more">A bar on the left: it began while this was under way.</p>
      )}
    </section>
  );
}

/** `Around` as one line until it is opened, for where it follows details of its own. Opened once, it stays open. */
export function AroundFold({ sessionId, anchor }: { sessionId: string; anchor: RowRef }) {
  const [open, setOpen] = useKept('around:open', () => readPref(OPEN_KEY) === 'open');
  const [reach] = useReach();
  const moment = useMoment(sessionId, anchor, reach);
  if (!moment) return null;
  const others = moment.items.filter((item) => !item.anchor);
  const failed = others.filter((item) => item.tone === 'error').length;
  const toggle = () => {
    writePref(OPEN_KEY, open ? null : 'open');
    setOpen(!open);
  };
  return (
    <div className="around-fold">
      <button type="button" className="around-toggle" aria-expanded={open} onClick={toggle}>
        <span className={`caret${open ? ' open' : ''}`} />
        <b>Around this</b>
        {!open && (
          <span className="note">
            {others.length === 0 ? 'nothing else' : `${others.length} more ${others.length === 1 ? 'event' : 'events'}`} within {reach / 1_000} s
            {failed > 0 && <span className="text-error">, {failed} failed</span>}
          </span>
        )}
      </button>
      {open && <Around sessionId={sessionId} anchor={anchor} />}
    </div>
  );
}
