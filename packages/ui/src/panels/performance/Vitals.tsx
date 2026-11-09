import { METRIC_THRESHOLDS, type PerfMetricEntry, type PerfMetricName } from '@capybara-devtools/protocol';
import type { ReactNode } from 'react';
import {
  METRICS,
  METRIC_NAMES,
  RATING_TONE,
  fileOf,
  formatAt,
  formatMetric,
  formatMs,
  formatScore,
  interactionParts,
  largestPart,
  metricCause,
  metricValue,
  type Part,
} from '../../perf';
import { BigBar, Legend, RatingPill, Track } from './charts';
import { interactionStory } from './Interactions';
import { shiftKey } from './Shifts';
import { HighlightButton, supports, type PerfContext } from './shared';

/** Why a metric has no value yet, short for the card's pill and longer for its line. */
function missing(ctx: PerfContext, name: PerfMetricName): { pill: string; text: string } {
  const entryType = { LCP: 'largest-contentful-paint', INP: 'event', CLS: 'layout-shift', FCP: 'paint', TTFB: 'navigation' }[name];
  if (!supports(ctx, entryType)) return { pill: 'missing', text: 'not in this browser' };
  const soft = ctx.navigation?.type === 'soft-navigation';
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
            <div key={name} className="pf-card" title={`${METRIC_NAMES[name]}: ${why.text}`}>
              <span className="pf-card-head">
                <span className="pf-card-name">{name}</span>
                <span className="state-pill muted">{why.pill}</span>
              </span>
              <span className="pf-card-value missing">—</span>
              <span className="pf-track" />
              <span className="pf-card-sub">{why.text}</span>
            </div>
          );
        }
        const [number, unit] = metricValue(name, metric.value);
        const cause = metricCause(metric);
        return (
          <button
            key={name}
            type="button"
            className="pf-card"
            aria-pressed={selected === name}
            title={`${METRIC_NAMES[name]}: ${formatMetric(name, metric.value)}. Click for what it is made of.`}
            onClick={() => onSelect(selected === name ? null : name)}
          >
            <span className="pf-card-head">
              <span className="pf-card-name">{name}</span>
              <RatingPill rating={metric.rating} />
            </span>
            <span className="pf-card-value">
              {number}
              {unit && <small>{unit}</small>}
            </span>
            <Track name={name} value={metric.value} />
            <span className="pf-card-sub">{cause ?? METRIC_NAMES[name]}</span>
          </button>
        );
      })}
    </div>
  );
}

const goodText = (name: PerfMetricName) => {
  const good = METRIC_THRESHOLDS[name][0];
  return `good is ${name === 'CLS' ? good : formatMs(good)} or less`;
};

/** What a metric is made of, under the cards, with what to do about its largest part. */
export function MetricExplain({ ctx, metric, onClose }: { ctx: PerfContext; metric: PerfMetricEntry; onClose: () => void }) {
  let parts: Part[] | undefined;
  let text: ReactNode = null;
  let actions: ReactNode = null;
  let subject: string | undefined;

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
          <>
            {what} began loading {formatMs(a.loadDelay)} after the first byte: the browser found it late. Preload it, or put it in the HTML rather than
            adding it from JavaScript.
          </>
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
      const interaction = ctx.inpId === undefined ? undefined : ctx.lists.interactions.find((entry) => entry.id === ctx.inpId);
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
      const largest = a?.time !== undefined ? ctx.lists.shifts.find((shift) => Math.abs(shift.start - a.time!) < 1) : undefined;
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
      text = <>The server took {formatMs(a.request)} from the request to the first byte of the page.</>;
      break;
    }
  }

  return (
    <div className={`pf-explain ${RATING_TONE[metric.rating]}`}>
      <div className="pf-explain-head">
        <strong>
          {metric.name} {formatMetric(metric.name, metric.value)}
        </strong>
        <RatingPill rating={metric.rating} />
        <span className="note">{goodText(metric.name)}</span>
        <div className="pane-actions">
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
        </p>
      )}
      {parts && (
        <>
          <BigBar parts={parts} />
          <Legend parts={parts.filter((part) => part.value > 0)} values />
        </>
      )}
      {text && <p>{text}</p>}
    </div>
  );
}
