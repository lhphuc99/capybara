import { epochOf } from '@capybara-devtools/protocol';
import type {
  Matcher,
  PerfBaseline,
  PerfCommitEntry,
  PerfEnvEntry,
  PerfFrameEntry,
  PerfInteractionEntry,
  PerfNavigationView,
  PerfResourceEntry,
  PerfRowList,
  PerfShiftEntry,
  PerfSlice,
  PerfTimingEntry,
} from '@capybara-devtools/protocol';
import { useRef, type CSSProperties, type ReactNode } from 'react';
import { ResizeHandle, usePaneWidth } from '../../components/ResizeHandle';
import { perfCommand } from '../../connection';
import { formatTime } from '../../format';
import { formatAt } from '../../perf';
import { ofSession } from '../../keep';
import type { SessionState } from '../../store';
import { showToast } from '../../toast';

export type View = 'overview' | 'timeline' | 'interactions' | 'shifts' | 'frames' | 'resources' | 'timings' | 'renders' | 'recordings';

/** What every part of the tab reads: the session, the navigation shown and its entries. */
export interface PerfContext {
  sessionId: string;
  /** Set for an app, which has no page: presses, long tasks or frames, and its start instead of Web Vitals. */
  app?: 'react-native' | 'flutter';
  session: SessionState;
  connected: boolean;
  slice: PerfSlice;
  /** The navigation shown; missing until the first one arrives. */
  navigation?: PerfNavigationView;
  env?: PerfEnvEntry;
  /** The page's host, which resource names leave out. */
  pageHost?: string;
  /** Entries of the navigation shown. */
  lists: {
    interactions: PerfInteractionEntry[];
    shifts: PerfShiftEntry[];
    frames: PerfFrameEntry[];
    resources: PerfResourceEntry[];
    timings: PerfTimingEntry[];
    commits: PerfCommitEntry[];
  };
  matcher: Matcher | null;
  /** The interaction INP points at, by id. */
  inpId?: number;
  /** What the app measured before a change, when someone took a baseline. */
  baseline?: PerfBaseline;
  /** The Web Vitals shown are the whole page's, as the baseline's are, rather than one route's. */
  wholePage?: boolean;
  /** The page's address, which tells whether the baseline was taken on the same page. */
  pageUrl?: string;
  /** Opens a view, with a row of it selected and in view. */
  open(view: View, key?: string): void;
  /** The row selected was asked for from elsewhere, so its list says so when it leaves it out. */
  jumped: boolean;
  /** What may hide that row from its list. */
  hiding(key: string): string[];
  /** Lifts all of that and brings the row into view. */
  unhide(key: string): void;
}

export function filtered<T>(list: readonly T[], matcher: Matcher | null, text: (item: T) => string): readonly T[] {
  return matcher ? list.filter((item) => matcher.test(text(item))) : list;
}

/** The wall-clock time of an entry, when the page said when its clock began. */
export function clockOf(ctx: PerfContext, entry: { start: number; origin?: number }): string | undefined {
  const at = epochOf(ctx.slice, entry);
  return at === undefined ? undefined : formatTime(at);
}

/** When something began, for a detail's table. */
export const startedText = (ctx: PerfContext, start: number, clock: string | undefined) =>
  `${formatAt(start)} after ${ctx.app ? 'the app’s start' : 'load'}${clock ? ` · ${clock}` : ''}`;

/** Names a list of the tab, to find it as it was left and to jump to its rows. */
export const listName = (ctx: PerfContext, list: PerfRowList | 'components') => ofSession(ctx.sessionId, `performance:${list}`);

export function supports(ctx: PerfContext, entryType: string): boolean {
  const types = ctx.env?.entryTypes;
  return !types || types.includes(entryType);
}

export async function highlight(ctx: PerfContext, selector: string): Promise<void> {
  try {
    const { found } = await perfCommand(ctx.sessionId, 'highlight', { selector });
    if (!found) showToast('That element is no longer on the page', 'error');
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error');
  }
}

export function HighlightButton({ ctx, selector, label = 'Highlight in page' }: { ctx: PerfContext; selector: string; label?: string }) {
  if (ctx.app) return null;
  return (
    <button
      type="button"
      className="btn small"
      disabled={!ctx.connected}
      title={ctx.connected ? `Outline ${selector} in the page for a moment` : 'The page is not connected'}
      onClick={() => void highlight(ctx, selector)}
    >
      <TargetIcon />
      {label}
    </button>
  );
}

/**
 * What Capybara slowed the page down with as it measured something (`conditionsLabel`); nothing at full speed.
 * `compact`: the icon alone, for a row with little room.
 */
export function ConditionsTag({ label, compact = false }: { label: string; compact?: boolean }) {
  if (!label) return null;
  return (
    <span className={`pf-tag pf-cond${compact ? ' compact' : ''}`} title={`Measured while Capybara slowed the page down: ${label}. It compares only with what was measured the same way.`}>
      <GaugeIcon />
      <span className={compact ? 'visually-hidden' : undefined}>{label}</span>
    </span>
  );
}

export function GaugeIcon({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d="M2.2 11.5a6 6 0 1 1 11.6 0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M8 9.6 11 5.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy="9.8" r="1.3" fill="currentColor" />
    </svg>
  );
}

function TargetIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden>
      <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="8" r="1.6" fill="currentColor" />
      <path d="M8 0.8v2.4M8 12.8v2.4M0.8 8h2.4M12.8 8h2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** A list beside the details of the entry selected in it; the pane's width is shared by every list of the tab. */
export function Split({ list, detail }: { list: ReactNode; detail?: ReactNode }) {
  const layoutRef = useRef<HTMLDivElement>(null);
  const pane = usePaneWidth('capybara:pane:performance', 46);
  return (
    <div
      ref={layoutRef}
      className={`pf-split${detail ? ' with-detail' : ''}`}
      style={{ '--pane-width': `${pane.width}%` } as CSSProperties}
    >
      {list}
      {detail && (
        <aside className="detail pf-detail">
          <ResizeHandle
            container={layoutRef}
            width={pane.width}
            min={25}
            max={75}
            onChange={pane.setWidth}
            onCommit={pane.save}
            onReset={pane.reset}
            label="Resize the details pane"
          />
          {detail}
        </aside>
      )}
    </div>
  );
}

export function DetailHead({ title, note, actions, onClose }: { title: ReactNode; note?: string; actions?: ReactNode; onClose: () => void }) {
  return (
    <div className="detail-head pf-dhead">
      <span className="pf-dtitle">{title}</span>
      {note && <span className="note">{note}</span>}
      <div className="pane-actions">
        {actions}
        <button type="button" className="btn small icon" onClick={onClose} aria-label="Close details">
          ✕
        </button>
      </div>
    </div>
  );
}

export function KeyValues({ rows }: { rows: Array<[string, ReactNode] | false | null | undefined | ''> }) {
  return (
    <dl className="kv">
      {rows.map(
        (row) =>
          row && (
            <div key={row[0]} className="kv-row">
              <dt>{row[0]}</dt>
              <dd>{row[1]}</dd>
            </div>
          ),
      )}
    </dl>
  );
}
