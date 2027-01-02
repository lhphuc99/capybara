import { perfRowKey, requestOfResource, type PerfNavigationView, type PerfResourceEntry } from '@capybara-devtools/protocol';
import { useMemo } from 'react';
import { EmptyMessage } from '../../components/EmptyMessage';
import { formatBytes, splitUrl } from '../../format';
import { WATERFALL_LEGEND, formatAt, formatMs, resourceParts, resourceSearchText } from '../../perf';
import { TimingSteps, timingSummary } from '../network/TimingTab';
import { reveal } from '../../reveal';
import { Duration, Legend, WaterfallAxis, WaterfallBar, type Mark } from './charts';
import { PerfList } from './PerfList';
import { DetailHead, KeyValues, Split, clockOf, filtered, startedText, type PerfContext } from './shared';

export type ResourceFilter = 'all' | 'fetch' | 'script' | 'css' | 'img' | 'other';
export type ResourceOrder = 'time' | 'slowest';

export const RESOURCE_FILTERS: Array<{ id: ResourceFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'fetch', label: 'Fetch/XHR' },
  { id: 'script', label: 'Scripts' },
  { id: 'css', label: 'CSS' },
  { id: 'img', label: 'Images' },
  { id: 'other', label: 'Other' },
];

const KINDS: Record<Exclude<ResourceFilter, 'all' | 'other'>, string[]> = {
  fetch: ['fetch', 'xmlhttprequest', 'beacon'],
  script: ['script'],
  css: ['link', 'css'],
  img: ['img', 'image', 'imageset', 'video', 'audio'],
};

export function resourceMatches(entry: PerfResourceEntry, filter: ResourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'other') return !Object.values(KINDS).some((types) => types.includes(entry.type));
  return KINDS[filter].includes(entry.type);
}

export const resourceKey = perfRowKey.resources;

/** The path for the page's own origin, else the host too. */
export function resourceName(entry: PerfResourceEntry, pageHost: string | undefined): string {
  const { path, host } = splitUrl(entry.url);
  return host && host !== pageHost ? `${host}${path}` : path || entry.url;
}

/** FCP and LCP as lines on the waterfall, at their times in the navigation. */
export function paintMarks(navigation: PerfNavigationView | undefined): Mark[] {
  const start = navigation?.start ?? 0;
  const marks: Mark[] = [];
  const fcp = navigation?.metrics.FCP;
  const lcp = navigation?.metrics.LCP;
  if (fcp) marks.push({ label: 'FCP', at: start + fcp.value });
  if (lcp) marks.push({ label: 'LCP', at: start + lcp.value });
  return marks;
}

export function ResourcesView({
  ctx,
  filter,
  devModules,
  order,
  selectedKey,
  onSelect,
}: {
  ctx: PerfContext;
  filter: ResourceFilter;
  devModules: boolean;
  order: ResourceOrder;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const all = ctx.lists.resources;
  const hidden = useMemo(() => (devModules ? 0 : all.filter((entry) => entry.dev).length), [all, devModules]);
  const items = useMemo(() => {
    const shown = filtered(all, ctx.matcher, resourceSearchText).filter((entry) => (devModules || !entry.dev) && resourceMatches(entry, filter));
    return order === 'slowest' ? shown.sort((a, b) => b.duration - a.duration) : shown;
  }, [all, ctx.matcher, devModules, filter, order]);
  const marks = useMemo(() => paintMarks(ctx.navigation), [ctx.navigation]);
  const range = useMemo(() => {
    let from = Number.POSITIVE_INFINITY;
    let to = 0;
    for (const entry of items) {
      from = Math.min(from, entry.start);
      to = Math.max(to, entry.start + entry.duration);
    }
    for (const mark of marks) to = Math.max(to, mark.at);
    const start = ctx.navigation?.start ?? 0;
    return { from: Math.min(Number.isFinite(from) ? from : start, start), to: Math.max(to, start + 1) };
  }, [items, marks, ctx.navigation]);
  const shownMarks = marks.filter((mark) => mark.at >= range.from && mark.at <= range.to);
  const selected = selectedKey === null ? undefined : all.find((entry) => resourceKey(entry) === selectedKey);
  const lcpUrl = ctx.navigation?.metrics.LCP?.attribution?.url;
  const skipped = ctx.slice.skipped.resources;

  const list = (
    <PerfList
      ctx={ctx}
      list="resources"
      items={items}
      rowKey={resourceKey}
      columns="pf-rs"
      label="Resources"
      strip={
        <div className="pf-strip">
          <span className="pf-ellipsis">
            {items.length === 1 ? '1 resource' : `${items.length} resources`}
            {hidden > 0 && ` · ${hidden} dev-server modules hidden`}
            {skipped ? ` · ${skipped} skipped by the rate limit` : ''}
          </span>
          <Legend parts={WATERFALL_LEGEND} />
        </div>
      }
      selectedKey={selectedKey}
      onSelect={onSelect}
      head={
        <>
          <span>Name</span>
          <span>Type</span>
          <span className="num">Size</span>
          <WaterfallAxis from={range.from} to={range.to} marks={shownMarks} />
          <span className="num">Duration</span>
        </>
      }
      row={(entry) => (
        <>
          <span className="pf-target" title={entry.url}>
            <span>{resourceName(entry, ctx.pageHost)}</span>
            {lcpUrl && entry.url === lcpUrl && <span className="pf-tag accent">LCP</span>}
            {entry.renderBlocking && <span className="pf-tag">blocking</span>}
          </span>
          <span className="pf-ev">{entry.type}</span>
          <span className="num pf-muted">{entry.transfer === 0 && entry.size ? 'cache' : formatBytes(entry.transfer ?? entry.size)}</span>
          <WaterfallBar parts={resourceParts(entry)} start={entry.start} from={range.from} to={range.to} marks={shownMarks} />
          <Duration value={entry.duration} />
        </>
      )}
      empty={
        <EmptyMessage title={all.length === 0 ? 'No resources' : 'No resources match'}>
          <p>
            {all.length === 0
              ? ctx.app
                ? 'The app’s requests show up here, on the same clock as its presses and renders.'
                : 'What the page loads (scripts, styles, images and requests) shows up here.'
              : hidden > 0 && items.length === 0 && filter === 'all' && !ctx.matcher
                ? `All ${hidden} are dev-server modules, which are hidden.`
                : 'Change the filter to see the others.'}
          </p>
        </EmptyMessage>
      }
    />
  );

  return <Split list={list} detail={selected && <ResourceDetail ctx={ctx} entry={selected} lcp={!!lcpUrl && selected.url === lcpUrl} onClose={() => onSelect(null)} />} />;
}

function ResourceDetail({ ctx, entry, lcp, onClose }: { ctx: PerfContext; entry: PerfResourceEntry; lcp: boolean; onClose: () => void }) {
  const clock = clockOf(ctx, entry);
  const steps = entry.waiting !== undefined || entry.download !== undefined;
  const parts = resourceParts(entry);
  const queued = parts.find((part) => part.label === 'Queued')?.value;
  const timing = { queued, dns: entry.dns, connect: entry.connect, tls: entry.tls, waiting: entry.waiting, download: entry.download, total: entry.duration, worker: entry.worker, cached: entry.transfer === 0 };
  const host = splitUrl(entry.url).host;
  const summary = steps ? timingSummary(timing, host, []) : undefined;
  const request = requestOfResource(ctx.session, entry)?.id;
  return (
    <>
      <DetailHead
        title={resourceName(entry, ctx.pageHost)}
        note={clock ? `${formatAt(entry.start)} · ${clock}` : formatAt(entry.start)}
        actions={
          request && (
            <button type="button" className="btn small" onClick={() => reveal(ctx.sessionId, { tab: 'network', key: request }, { tab: 'performance', list: 'resources', key: resourceKey(entry) })}>
              Open in Network
            </button>
          )
        }
        onClose={onClose}
      />
      <div className="detail-body">
        {lcp && (
          <p className="callout" style={{ margin: '0 0 12px' }}>
            The Largest Contentful Paint of this page is this {entry.type === 'img' ? 'image' : 'resource'}: loading it faster paints the page sooner.
          </p>
        )}
        {summary ? (
          <>
            <div className="diagnosis pf-why" style={{ borderLeftColor: summary.color === 'q' ? undefined : `var(--chart-${summary.color})` }}>
              <div className="diagnosis-head">
                <strong>{summary.title}</strong>
              </div>
              <p>{summary.text}</p>
            </div>
            <TimingSteps timing={timing} />
          </>
        ) : (
          <div className="diagnosis pf-why">
            <div className="diagnosis-head">
              <strong>Total {formatMs(entry.duration)}, steps hidden</strong>
            </div>
            <p>{host || 'The server'} is another origin and does not send Timing-Allow-Origin, so the browser gives only the total.</p>
          </div>
        )}
        <section className="section" style={{ marginTop: 16 }}>
          <h3>Resource</h3>
          <KeyValues
            rows={[
              ['URL', entry.url],
              ['Type', entry.type],
              entry.status !== undefined && ['Status', String(entry.status)],
              entry.protocol && ['Protocol', entry.protocol],
              entry.transfer !== undefined && ['Transferred', entry.transfer === 0 ? 'nothing, from a cache' : formatBytes(entry.transfer)],
              entry.size !== undefined && ['Size', formatBytes(entry.size)],
              entry.renderBlocking && ['Render-blocking', 'yes: the page did not paint until it was in'],
              ['Started', startedText(ctx, entry.start, clock)],
              entry.dev && ['Dev server', 'a module the dev server serves one by one; a build bundles it'],
            ]}
          />
        </section>
      </div>
    </>
  );
}
