import { METRIC_THRESHOLDS, baselineMetric, handlerLabel, lcpElementFacts, metricConditions, type PerfMetricEntry, type PerfMetricName } from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import {
  METRICS,
  METRIC_NAMES,
  RATING_TONE,
  compare,
  fileOf,
  formatAt,
  formatMetric,
  formatMs,
  formatScore,
  interactionParts,
  largestPart,
  metricCause,
  metricValue,
  readableName,
  type Part,
} from '../../perf';
import { BigBar, Legend, RatingPill, Track } from './charts';
import { interactionStory } from './Interactions';
import { splitUrl } from '../../format';
import { reveal } from '../../reveal';
import { useServerSideOfPage } from '../../servers';
import { usePlaces } from '../../source/locate';
import { MetricInfo } from './MetricInfo';
import { shiftKey } from './Shifts';
import { ConditionsTag, HighlightButton, supports, type PerfContext } from './shared';
import { OpenSourceButton, PlaceLink } from '../../source/Source';

/** The baseline's value of one of the page's Web Vitals, or what has to happen first. A route's are not the page's, which the baseline has. */
const against = (ctx: PerfContext, name: PerfMetricName) =>
  ctx.baseline && ctx.wholePage ? baselineMetric(ctx.slice, ctx.baseline, { id: ctx.sessionId, url: ctx.pageUrl }, name) : undefined;

/** Why a metric has no value yet, short for the card's pill and longer for its line; `more` is for the tooltip. */
function missing(ctx: PerfContext, name: PerfMetricName): { pill: string; text: string; more?: string } {
  const entryType = { LCP: 'largest-contentful-paint', INP: 'event', CLS: 'layout-shift', FCP: 'paint', TTFB: 'navigation' }[name];
  if (!supports(ctx, entryType)) return { pill: 'missing', text: 'not in this browser' };
  const soft = ctx.navigation?.type === 'soft-navigation';
  // "Waiting" would never end: a page that loads out of view is not timed painting.
  if ((name === 'LCP' || name === 'FCP') && ctx.env?.background && !soft) {
    return { pill: 'missing', text: 'the page loaded in the background', more: ': browsers time no paint for a page that is not in view. Reload it where you can see it' };
  }
  switch (name) {
    case 'LCP':
      return { pill: 'waiting', text: 'once the largest element paints' };
    case 'INP':
      return { pill: 'waiting', text: 'after a click, tap or key press' };
    case 'CLS':
      return { pill: 'waiting', text: 'once something moves' };
    case 'FCP':
      return { pill: 'waiting', text: soft ? 'once the route paints' : 'once the page paints' };
    case 'TTFB':
      return { pill: soft ? 'n/a' : 'waiting', text: soft ? 'route changes load no document' : 'with the first byte' };
  }
}

export function Vitals({ ctx, selected, onSelect }: { ctx: PerfContext; selected: PerfMetricName | null; onSelect: (name: PerfMetricName | null) => void }) {
  const metrics = ctx.navigation?.metrics ?? {};
  return (
    <div className="pf-vitals">
      {METRICS.map((name) => {
        const metric = metrics[name];
        if (!metric) {
          const why = missing(ctx, name);
          return (
            <div key={name} className="pf-vital">
              <div className="pf-card" title={`${METRIC_NAMES[name]}: ${why.text}${why.more ?? ''}`}>
                <span className="pf-card-head">
                  <span className="pf-card-name">{name}</span>
                  <span className="state-pill muted">{why.pill}</span>
                </span>
                <span className="pf-card-value missing">—</span>
                <span className="pf-track" />
                <span className="pf-card-sub">{why.text}</span>
              </div>
              <NameInfo name={name} />
            </div>
          );
        }
        const [number, unit] = metricValue(name, metric.value);
        const pressed = name === 'INP' && ctx.inpId !== undefined ? ctx.lists.interactions.find((entry) => entry.id === ctx.inpId)?.target : undefined;
        const cause = metricCause(metric, pressed);
        const then = against(ctx, name);
        const before = then && 'value' in then ? then.value : undefined;
        const delta = before === undefined ? undefined : compare(metric.value, before, name === 'CLS');
        const waits = then && 'wait' in then ? then : undefined;
        const waiting = waits ? ` The baseline measured ${formatMetric(name, ctx.baseline!.metrics[name]!)}; to compare, ${waits.wait}.` : '';
        return (
          <div key={name} className="pf-vital">
            <button
              type="button"
              className="pf-card"
              aria-pressed={selected === name}
              title={`${METRIC_NAMES[name]}: ${formatMetric(name, metric.value)}. Click for what it is made of.${waiting}`}
              onClick={() => onSelect(selected === name ? null : name)}
            >
              <span className="pf-card-head">
                <span className="pf-card-name">{name}</span>
                <RatingPill rating={metric.rating} />
              </span>
              <span className="pf-card-value">
                {number}
                {unit && <small>{unit}</small>}
                {delta && (
                  <span className={`pf-delta ${delta.better ? 'better' : 'worse'}`} title={`The baseline measured ${formatMetric(name, before!)}`}>
                    {delta.text} <span className="pf-delta-from">from {formatMetric(name, before!)}</span>
                  </span>
                )}
                {/* Not the baseline's number: beside a page that has not done the same yet, it would read as a gain. */}
                {waits && <span className="pf-delta pf-delta-wait">{waits.hint}</span>}
              </span>
              <Track name={name} value={metric.value} />
              <span className="pf-card-sub">{cause ?? METRIC_NAMES[name]}</span>
              <ConditionsTag label={metricConditions(ctx.slice, metric, ctx.navigation?.start)} />
            </button>
            <NameInfo name={name} />
          </div>
        );
      })}
    </div>
  );
}

/**
 * The (i) of a card, right after its name. A card is a button and cannot hold another, so the (i) lies over the
 * card's head, in a row that starts with an unseen copy of the name to take the name's room.
 */
function NameInfo({ name }: { name: PerfMetricName }) {
  return (
    <span className="pf-info-row">
      <span className="pf-info-spacer" aria-hidden="true">
        {name}
      </span>
      <MetricInfo name={name} />
    </span>
  );
}

const goodText = (name: PerfMetricName) => {
  const good = METRIC_THRESHOLDS[name][0];
  return `good is ${name === 'CLS' ? good : formatMs(good)} or less`;
};

/** What the server itself says of the page's request, where Capybara reads that server too. */
function OnTheServer({ ctx }: { ctx: PerfContext }) {
  const side = useServerSideOfPage(ctx.navigation);
  if (!side) return null;
  const { incoming, work } = side;
  const took = incoming.headersAt ?? incoming.duration;
  const slowest = work.flatMap(({ request }) => (request?.duration === undefined ? [] : [request])).sort((a, b) => b.duration! - a.duration!)[0];
  const label = handlerLabel(incoming);
  return (
    <>
      On the server, {label ? <b>{label}</b> : 'it'} {took === undefined ? 'is still at work' : <>answered after {formatMs(took)}</>}
      {slowest && (
        <>
          ; the longest it waited for was <b className="pf-sel">{splitUrl(slowest.url).path}</b>, {formatMs(slowest.duration!)}
        </>
      )}
      .{' '}
      <button type="button" className="link-button" onClick={() => reveal(side.session, { tab: 'network', key: incoming.id })}>
        What the server did →
      </button>
    </>
  );
}

/** What a metric is made of, under the cards, with what to do about its largest part. */
export function MetricExplain({ ctx, metric, onClose }: { ctx: PerfContext; metric: PerfMetricEntry; onClose: () => void }) {
  let parts: Part[] | undefined;
  let text: ReactNode = null;
  let actions: ReactNode = null;
  let subject: string | undefined;
  let facts: string | undefined;
  const interaction = metric.name === 'INP' && ctx.inpId !== undefined ? ctx.lists.interactions.find((entry) => entry.id === ctx.inpId) : undefined;
  // Where the app's code renders the element that painted last, or handles the press that was the slowest: class
  // names alone seldom tell.
  const rendered = metric.name === 'LCP' ? metric.attribution : interaction?.target;
  const places = useMemo(() => [rendered?.source], [rendered?.source]);
  const placed = usePlaces(ctx.sessionId, places);
  const component = readableName(rendered?.component, ctx.env?.build === 'production');
  const then = against(ctx, metric.name);

  switch (metric.name) {
    case 'LCP': {
      const a = metric.attribution;
      if (!a) break;
      subject = a.target;
      parts = [
        { label: 'Time to first byte', value: a.ttfb, color: 5 },
        { label: 'Load delay', value: a.loadDelay, color: 'q' },
        { label: 'Load time', value: a.loadDuration, color: 3 },
        { label: 'Render delay', value: a.renderDelay, color: 2 },
      ];
      const largest = largestPart(parts);
      const what = a.url ? fileOf(a.url) : 'the text';
      facts = a.element ? lcpElementFacts(a.element) : undefined;
      // Load time runs from the request to the last byte, so a slow server shows up in it too.
      const resource = a.url ? ctx.lists.resources.find((entry) => entry.url === a.url) : undefined;
      const serverWait = resource?.waiting ?? 0;
      text =
        largest.label === 'Load time' && serverWait > (resource?.download ?? 0) ? (
          <>
            Loading {what} took {formatMs(a.loadDuration)}, {formatMs(serverWait)} of it waiting for the server to start sending it: make the server
            answer sooner, or cache the image.
          </>
        ) : largest.label === 'Time to first byte' ? (
          <>The server took {formatMs(a.ttfb)} before the page began to arrive: speed up the document's response first.</>
        ) : largest.label === 'Load delay' ? (
          a.element?.lazy ? (
            <>
              {what} began loading {formatMs(a.loadDelay)} after the first byte: it has loading="lazy", so the browser waited for layout to show it in view.
              Remove that from this image.
            </>
          ) : a.element?.background ? (
            <>
              {what} began loading {formatMs(a.loadDelay)} after the first byte: it is a CSS background, which the browser finds only once the styles are in.
              Show it with an &lt;img&gt;, or preload it.
            </>
          ) : (
            <>
              {what} began loading {formatMs(a.loadDelay)} after the first byte: the browser found it late. Give it fetchpriority="high" or preload it, and put it
              in the HTML rather than adding it from JavaScript.
            </>
          )
        ) : largest.label === 'Load time' ? (
          <>Downloading {what} took {formatMs(a.loadDuration)}: send it smaller, in a modern format and at the size it is shown.</>
        ) : (
          <>
            {a.url ? `${what} was in, but` : 'The text'} painted {formatMs(a.renderDelay)} later: scripts or styles held rendering back, or JavaScript added the
            element late.
          </>
        );
      break;
    }
    case 'INP': {
      const a = metric.attribution;
      if (!a) break;
      subject = a.target;
      parts = interactionParts(a);
      const largest = largestPart(parts);
      text = interaction ? (
        interactionStory(ctx, interaction)
      ) : largest.label === 'Input delay' ? (
          <>The page was busy when the {a.type === 'keyboard' ? 'key press' : 'click'} came, and it waited {formatMs(a.inputDelay)} before its handlers ran.</>
        ) : largest.label === 'Processing' ? (
          <>The event handlers, and what React rendered for them, took {formatMs(a.processing)}.</>
        ) : (
          <>After the handlers, painting the next frame took {formatMs(a.presentation)}: style, layout and paint of what changed.</>
        );
      if (ctx.inpId !== undefined) {
        actions = (
          <button type="button" className="link-button" onClick={() => ctx.open('interactions', String(ctx.inpId))}>
            Open the interaction →
          </button>
        );
      }
      break;
    }
    case 'CLS': {
      const a = metric.attribution;
      subject = a?.target;
      text =
        metric.value === 0 ? (
          <>Nothing has moved without input.</>
        ) : (
          <>
            {a?.target ? (
              <>
                The largest shift{a.value !== undefined && ` (${formatScore(a.value)})`} moved <span className="pf-sel">{a.target}</span>
                {a.time !== undefined && ` at ${formatAt(a.time)}`}.{' '}
              </>
            ) : null}
            CLS adds up the shifts of the worst 5 seconds. Reserve room for content that arrives late: width and height on images, a minimum height for what
            fills in.
          </>
        );
      // A run of shifts is one entry: the largest one can be any of its frames.
      const largest = a?.time !== undefined ? ctx.lists.shifts.find((shift) => a.time! >= shift.start - 1 && a.time! <= shift.start + (shift.duration ?? 0) + 1) : undefined;
      if (largest) {
        actions = (
          <button type="button" className="link-button" onClick={() => ctx.open('shifts', shiftKey(largest))}>
            Open the shift →
          </button>
        );
      }
      break;
    }
    case 'FCP': {
      const a = metric.attribution;
      if (!a) break;
      parts = [
        { label: 'Time to first byte', value: a.ttfb, color: 5 },
        { label: 'First byte to paint', value: a.toFcp, color: 2 },
      ];
      text =
        a.toFcp >= a.ttfb ? (
          <>After the first byte the page took {formatMs(a.toFcp)} to paint: stylesheets and scripts that block rendering load first.</>
        ) : (
          <>Most of it is the wait for the first byte, {formatMs(a.ttfb)}: the server's response.</>
        );
      break;
    }
    case 'TTFB': {
      const a = metric.attribution;
      if (!a) break;
      parts = [
        { label: 'Waiting', value: a.waiting, color: 'q' },
        { label: 'Cache', value: a.cache, color: 'n' },
        { label: 'DNS', value: a.dns, color: 5 },
        { label: 'Connection', value: a.connection, color: 6 },
        { label: 'Request', value: a.request, color: 4 },
      ];
      text = (
        <>
          The server took {formatMs(a.request)} from the request to the first byte of the page. <OnTheServer ctx={ctx} />
        </>
      );
      break;
    }
  }

  return (
    <div className={`pf-explain ${RATING_TONE[metric.rating]}`}>
      <div className="pf-explain-head">
        <strong>
          {metric.name} {formatMetric(metric.name, metric.value)}
        </strong>
        <MetricInfo name={metric.name} />
        <RatingPill rating={metric.rating} />
        <span className="note">{goodText(metric.name)}</span>
        <div className="pane-actions">
          {rendered?.source && <OpenSourceButton sessionId={ctx.sessionId} position={placed(rendered.source)} />}
          {subject && <HighlightButton ctx={ctx} selector={subject} />}
          {actions}
          <button type="button" className="btn small icon" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
      </div>
      {subject && metric.name !== 'CLS' && (
        <p>
          <span className="pf-sel">{subject}</span>
          {(component || rendered?.source) && (
            <span className="pf-explain-where">
              {component && (
                <>
                  {' '}
                  in <b>{component}</b>
                </>
              )}
              {rendered?.source && (
                <>
                  {' · '}
                  <PlaceLink sessionId={ctx.sessionId} place={rendered.source} position={placed(rendered.source)} />
                </>
              )}
            </span>
          )}
        </p>
      )}
      {facts && <p className="note pf-explain-facts">{facts}</p>}
      {parts && (
        <>
          <BigBar parts={parts} />
          <Legend parts={parts.filter((part) => part.value > 0)} values />
        </>
      )}
      {text && <p>{text}</p>}
      {/* Said where a number is looked into: it is worth what its source is. */}
      <p className="note pf-explain-source">Measured by Google’s web-vitals library, the way Chrome measures it.</p>
      {then && (
        <p className="note pf-explain-then">
          The baseline measured {formatMetric(metric.name, ctx.baseline!.metrics[metric.name]!)}.{'wait' in then && ` To compare, ${then.wait}.`}
        </p>
      )}
    </div>
  );
}
