import { inNavigation, inpInteraction, perfAppKey, wholePage, type PerfBaseline, type PerfMetricName, type PerfNavigationView, type PerfSlice } from '@capybara-devtools/protocol';
import { useEffect, useMemo, useState } from 'react';
import { SearchInput } from '../components/SearchInput';
import { appCommand, takeBaseline } from '../connection';
import { ConditionsBar, ConditionsToggle } from './performance/ChromeControls';
import { formatClock, formatTime, makeMatcher, splitUrl } from '../format';
import { navigationLabel, navigationsNewestFirst, pathOf, perfAvailability } from '../perf';
import { readPref, writePref } from '../prefs';
import { clearPerformance, useStore, type SessionState } from '../store';
import { showToast } from '../toast';
import { PerfBanners, PerfEmpty } from './performance/Banners';
import { FramesView, type FrameOrder } from './performance/Frames';
import { InteractionsView, interactionMatches, type InteractionFilter, type InteractionOrder } from './performance/Interactions';
import { Overview } from './performance/Overview';
import { RendersView, type RenderMode } from './performance/Renders';
import { RESOURCE_FILTERS, ResourcesView, resourceMatches, type ResourceFilter, type ResourceOrder } from './performance/Resources';
import { ShiftsView, type ShiftFilter } from './performance/Shifts';
import { TimelineView } from './performance/Timeline';
import { TimingsView, type TimingFilter } from './performance/Timings';
import type { PerfContext, View } from './performance/shared';

const VIEW_KEY = 'capybara:perf:view';

const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'interactions', label: 'Interactions' },
  { id: 'shifts', label: 'Layout shifts' },
  { id: 'frames', label: 'Frames' },
  { id: 'resources', label: 'Resources' },
  { id: 'timings', label: 'Timings' },
  { id: 'renders', label: 'Renders' },
];

const PLACEHOLDERS: Record<View, string> = {
  overview: 'Filter by URL, selector, component or mark',
  timeline: 'Filter by URL, element, script, component or mark',
  interactions: 'Filter by target, event, component or handler',
  shifts: 'Filter by element',
  frames: 'Filter by script, function or file',
  resources: 'Filter by URL or type',
  timings: 'Filter by name',
  renders: 'Filter by component',
};

function initialView(): View {
  const saved = readPref(VIEW_KEY);
  return VIEWS.some((view) => view.id === saved) ? (saved as View) : 'overview';
}

interface Filters {
  interactions: InteractionFilter;
  interactionOrder: InteractionOrder;
  shifts: ShiftFilter;
  frameOrder: FrameOrder;
  resources: ResourceFilter;
  resourceOrder: ResourceOrder;
  devModules: boolean;
  timings: TimingFilter;
  renders: RenderMode;
}

const FILTERS: Filters = {
  interactions: 'all',
  interactionOrder: 'slowest',
  shifts: 'all',
  frameOrder: 'longest',
  resources: 'all',
  resourceOrder: 'time',
  devModules: false,
  timings: 'all',
  renders: 'commits',
};

export function PerformancePanel({ session }: { session: SessionState }) {
  const serverVersion = useStore((s) => s.server?.version);
  const availability = perfAvailability(session.meta.info, session.perf, serverVersion);
  if (availability !== 'ready') return <PerfEmpty availability={availability} session={session} />;
  return <PerformanceTab session={session} />;
}

/** Something chosen in one session; another session starts from nothing chosen. */
interface Chosen<T> {
  sessionId: string;
  value: T;
}

function PerformanceTab({ session }: { session: SessionState }) {
  const sessionId = session.meta.info.id;
  const slice = session.perf;
  const [view, setView] = useState<View>(initialView);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(FILTERS);
  const [navigationChoice, setNavigationChoice] = useState<Chosen<number> | null>(null);
  const [selection, setSelection] = useState<Chosen<{ view: View; key: string }> | null>(null);
  const [metricChoice, setMetricChoice] = useState<Chosen<PerfMetricName> | null>(null);

  useEffect(() => writePref(VIEW_KEY, view), [view]);

  // Everything since the page loaded unless a route was picked: a slow click that changes the route stays in view.
  const chosenId = navigationChoice?.sessionId === sessionId ? navigationChoice.value : undefined;
  const picked = slice.navigations.find((navigation) => navigation.id === chosenId);
  const { navigations: known } = slice;
  const whole = useMemo(() => wholePage({ navigations: known }), [known]);
  const navigation = picked ?? whole;
  const selectedKey = selection?.sessionId === sessionId && selection.value.view === view ? selection.value.key : null;
  const metric = metricChoice?.sessionId === sessionId ? metricChoice.value : null;
  const matcher = useMemo(() => makeMatcher(query), [query]);
  const lists = useNavigationLists(slice, picked);
  const env = slice.env.sdk ?? slice.env.chrome;
  const pageHost = splitUrl(session.meta.info.url ?? navigation?.url ?? '').host || undefined;

  const inp = navigation?.metrics.INP;
  const inpId = useMemo(() => inpInteraction(lists.interactions, inp)?.id, [lists.interactions, inp]);

  const baseline = useStore((state) => state.baselines[perfAppKey(session.meta.info)]);
  const ctx: PerfContext = {
    sessionId,
    connected: session.meta.connected,
    slice,
    navigation,
    env,
    pageHost,
    lists,
    matcher,
    inpId,
    baseline,
    wholePage: !picked,
    pageUrl: session.meta.info.url,
    open(next, key) {
      setView(next);
      setSelection(key === undefined ? null : { sessionId, value: { view: next, key } });
    },
  };

  const select = (key: string | null) => setSelection(key === null ? null : { sessionId, value: { view, key } });
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((current) => ({ ...current, [key]: value }));

  useEffect(() => {
    if (selectedKey === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelection(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedKey]);

  const counts: Partial<Record<View, number>> = {
    interactions: lists.interactions.length,
    shifts: lists.shifts.length,
    frames: lists.frames.length,
    resources: filters.devModules ? lists.resources.length : lists.resources.filter((entry) => !entry.dev).length,
    timings: lists.timings.length,
    renders: lists.commits.length,
  };
  const navigations = navigationsNewestFirst(slice);
  const recorded =
    slice.interactions.length + slice.shifts.length + slice.frames.length + slice.resources.length + slice.timings.length + slice.commits.length + slice.samples.length;

  return (
    <section className="panel">
      <div className="toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder={PLACEHOLDERS[view]} invalid={matcher?.invalid} />
        {view === 'interactions' && (
          <Chips
            value={filters.interactions}
            onChange={(value) => set('interactions', value)}
            options={[
              ['all', 'All', lists.interactions.length],
              ['click', 'Clicks and taps', lists.interactions.filter((entry) => interactionMatches(entry, 'click')).length],
              ['key', 'Keys', lists.interactions.filter((entry) => interactionMatches(entry, 'key')).length],
              ['slow', '200 ms or more', lists.interactions.filter((entry) => interactionMatches(entry, 'slow')).length],
            ]}
          />
        )}
        {view === 'shifts' && (
          <Chips
            value={filters.shifts}
            onChange={(value) => set('shifts', value)}
            options={[
              ['all', 'All', lists.shifts.length],
              ['counted', 'Counted in CLS', lists.shifts.filter((entry) => !entry.hadRecentInput).length],
            ]}
          />
        )}
        {view === 'resources' && (
          <Chips
            value={filters.resources}
            onChange={(value) => set('resources', value)}
            options={RESOURCE_FILTERS.map(({ id, label }) => [
              id,
              label,
              lists.resources.filter((entry) => (filters.devModules || !entry.dev) && resourceMatches(entry, id)).length,
            ])}
          />
        )}
        {(view === 'resources' || view === 'timeline') && lists.resources.some((entry) => entry.dev) && (
          <button
            type="button"
            className="chip"
            aria-pressed={filters.devModules}
            title="Modules the dev server serves one by one, which a production build bundles"
            onClick={() => set('devModules', !filters.devModules)}
          >
            Dev-server modules
          </button>
        )}
        {view === 'timings' && (
          <Chips
            value={filters.timings}
            onChange={(value) => set('timings', value)}
            options={[
              ['all', 'All', lists.timings.length],
              ['mark', 'Marks', lists.timings.filter((entry) => entry.kind === 'mark').length],
              ['measure', 'Measures', lists.timings.filter((entry) => entry.kind === 'measure').length],
            ]}
          />
        )}
        {view === 'renders' && (
          <Chips
            value={filters.renders}
            onChange={(value) => {
              set('renders', value);
              setSelection(null);
            }}
            options={[
              ['commits', 'Commits'],
              ['components', 'Components'],
            ]}
          />
        )}
        <span className="spacer" />
        {view === 'interactions' && (
          <Order value={filters.interactionOrder} onChange={(value) => set('interactionOrder', value)} options={[['slowest', 'Slowest first'], ['time', 'In order']]} />
        )}
        {view === 'frames' && <Order value={filters.frameOrder} onChange={(value) => set('frameOrder', value)} options={[['longest', 'Longest first'], ['time', 'In order']]} />}
        {view === 'resources' && (
          <Order value={filters.resourceOrder} onChange={(value) => set('resourceOrder', value)} options={[['time', 'In order'], ['slowest', 'Slowest first']]} />
        )}
        {view === 'overview' && navigation && <span className="note">{navigationNote(navigation, env?.timeOrigin, session, picked ? 0 : slice.navigations.length - 1)}</span>}
        <ConditionsToggle session={session} />
        <ReloadButton session={session} />
        <BaselineButton sessionId={sessionId} baseline={baseline} />
        <button type="button" className="btn" onClick={() => clearPerformance(sessionId)} disabled={recorded === 0} title="Clear what was recorded, to measure again after a change. Web Vitals stay until the page reloads.">
          Clear
        </button>
      </div>
      <ConditionsBar session={session} />
      <div className="pf-subbar">
        <div className="subtabs" role="tablist" aria-label="Performance">
          {VIEWS.map(({ id, label }) => (
            <button key={id} type="button" role="tab" className="tab" aria-selected={view === id} onClick={() => setView(id)}>
              {label}
              {counts[id] ? <span className="count">{counts[id]!.toLocaleString('en-US')}</span> : null}
            </button>
          ))}
        </div>
        {navigations.length > 1 && navigation && (
          <select
            className="pf-select"
            aria-label="Navigation"
            value={picked ? picked.id : 'all'}
            onChange={(event) => {
              setNavigationChoice(event.target.value === 'all' ? null : { sessionId, value: Number(event.target.value) });
              setSelection(null);
            }}
          >
            <option value="all">All routes ({navigations.length})</option>
            {navigations.map((known, index) => (
              <option key={known.id} value={known.id}>
                {navigationLabel(known)}
                {index === 0 ? ' (latest)' : ''}
              </option>
            ))}
          </select>
        )}
      </div>
      <PerfBanners ctx={ctx} appName={session.meta.info.appName} />
      {view === 'overview' ? (
        <Overview ctx={ctx} metric={metric} onMetric={(name) => setMetricChoice(name === null ? null : { sessionId, value: name })} />
      ) : view === 'timeline' ? (
        <TimelineView ctx={ctx} navigation={picked} devModules={filters.devModules} />
      ) : view === 'interactions' ? (
        <InteractionsView ctx={ctx} filter={filters.interactions} order={filters.interactionOrder} selectedKey={selectedKey} onSelect={select} />
      ) : view === 'shifts' ? (
        <ShiftsView ctx={ctx} filter={filters.shifts} selectedKey={selectedKey} onSelect={select} />
      ) : view === 'frames' ? (
        <FramesView ctx={ctx} order={filters.frameOrder} selectedKey={selectedKey} onSelect={select} />
      ) : view === 'resources' ? (
        <ResourcesView
          ctx={ctx}
          filter={filters.resources}
          devModules={filters.devModules}
          order={filters.resourceOrder}
          selectedKey={selectedKey}
          onSelect={select}
        />
      ) : view === 'timings' ? (
        <TimingsView ctx={ctx} filter={filters.timings} selectedKey={selectedKey} onSelect={select} />
      ) : (
        <RendersView ctx={ctx} mode={filters.renders} selectedKey={selectedKey} onSelect={select} />
      )}
    </section>
  );
}

/**
 * Reloads the page, which LCP, FCP and TTFB compare with a baseline after. The page comes back as a new session, and
 * the UI follows it. Only SDKs that can reload say so.
 */
function ReloadButton({ session }: { session: SessionState }) {
  if (!session.meta.connected || !session.meta.info.plugins?.includes('app')) return null;
  const reload = async () => {
    try {
      await appCommand(session.meta.info.id, 'reload', undefined);
    } catch (error) {
      // The page may go before its answer leaves.
      if (error instanceof Error && /disconnected/.test(error.message)) return;
      showToast(error instanceof Error ? error.message : String(error), 'error');
    }
  };
  return (
    <button type="button" className="btn" title="Reload the page to measure it from its start; the tabs follow it" onClick={() => void reload()}>
      Reload page
    </button>
  );
}

/**
 * Takes what the page measures now as the baseline, which every later measurement is then compared with: the fix
 * loop of changing the code and doing the same again. Pressed while one is kept; pressing it again forgets it.
 */
function BaselineButton({ sessionId, baseline }: { sessionId: string; baseline: PerfBaseline | undefined }) {
  const act = async () => {
    try {
      await takeBaseline(sessionId, baseline !== undefined);
      if (!baseline) showToast('Baseline taken. Change the code, do the same again, and see the difference.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    }
  };
  const vitals = baseline ? Object.keys(baseline.metrics).length : 0;
  return (
    <button
      type="button"
      className="btn pf-baseline"
      aria-pressed={baseline !== undefined}
      title={
        baseline
          ? `Comparing with what ${pathOf(baseline.url) || 'the page'} measured at ${formatTime(baseline.at)}: ${vitals} Web Vitals and ${baseline.interactions.length} interactions. Click to stop comparing.`
          : 'Keep what is measured now, to compare with after you change the code'
      }
      onClick={() => void act()}
    >
      {baseline ? (
        <>
          Baseline {formatClock(baseline.at)} <span aria-hidden>✕</span>
        </>
      ) : (
        'Set baseline'
      )}
    </button>
  );
}

/** Entries of the navigation shown, each list worked out again only when it or the navigations change. */
function useNavigationLists(slice: PerfSlice, navigation: PerfNavigationView | undefined): PerfContext['lists'] {
  // Where a navigation ends is where the next one starts, so every list depends on all of them.
  const { navigations } = slice;
  const interactions = useMemo(() => within(navigations, slice.interactions, navigation), [navigations, slice.interactions, navigation]);
  const shifts = useMemo(() => within(navigations, slice.shifts, navigation), [navigations, slice.shifts, navigation]);
  const frames = useMemo(() => within(navigations, slice.frames, navigation), [navigations, slice.frames, navigation]);
  const resources = useMemo(() => within(navigations, slice.resources, navigation), [navigations, slice.resources, navigation]);
  const timings = useMemo(() => within(navigations, slice.timings, navigation), [navigations, slice.timings, navigation]);
  const commits = useMemo(() => within(navigations, slice.commits, navigation), [navigations, slice.commits, navigation]);
  return useMemo(() => ({ interactions, shifts, frames, resources, timings, commits }), [interactions, shifts, frames, resources, timings, commits]);
}

function within<T extends { start: number }>(navigations: PerfNavigationView[], list: T[], navigation: PerfNavigationView | undefined): T[] {
  return navigation ? inNavigation({ navigations }, list, navigation) : list;
}

/** `routes` is how many route changes are shown along with the page load. */
function navigationNote(navigation: PerfNavigationView, timeOrigin: number | undefined, session: SessionState, routes: number): string {
  const { host, path } = splitUrl(navigation.url || session.meta.info.url || '');
  const at = timeOrigin !== undefined && navigation.start !== undefined ? timeOrigin + navigation.start : session.meta.info.startedAt;
  const type = navigation.type === 'unknown' ? undefined : navigation.type.replace(/-/g, ' ');
  const since = routes > 0 ? (routes === 1 ? 'and 1 route change since' : `and ${routes} route changes since`) : undefined;
  return [`${host}${path}`, `loaded ${formatClock(at)}`, type, since].filter(Boolean).join(' · ');
}

function Chips<T extends string>({ value, onChange, options }: { value: T; onChange: (value: T) => void; options: Array<[T, string, number?]> }) {
  return (
    <div className="chips">
      {options.map(([id, label, count]) => (
        <button key={id} type="button" className="chip" aria-pressed={value === id} onClick={() => onChange(id)}>
          {label}
          {count !== undefined && <span className="n">{count.toLocaleString('en-US')}</span>}
        </button>
      ))}
    </div>
  );
}

function Order<T extends string>({ value, onChange, options }: { value: T; onChange: (value: T) => void; options: Array<[T, string]> }) {
  return (
    <select className="pf-select" aria-label="Order" value={value} onChange={(event) => onChange(event.target.value as T)}>
      {options.map(([id, label]) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </select>
  );
}

