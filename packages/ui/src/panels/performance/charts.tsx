import { METRIC_THRESHOLDS, type PerfMetricName, type PerfRating } from '@capybara-devtools/protocol';
import type { CSSProperties, ReactNode } from 'react';
import { RATING_LABEL, RATING_TONE, axisTicks, formatMs, labelShift, trackMax, type ChartColor, type Part } from '../../perf';

// Charts are HTML positioned in percent of their cell, so they need no measuring and follow any width. Only the
// sparkline is SVG, stretched to its box.

const pct = (value: number) => `${Math.max(0, Math.min(100, value * 100))}%`;

export function fill(color: ChartColor): string {
  return `pf-c${color}`;
}

/** Circle, square, triangle: the rating reads without its colour too. */
export function Shape({ rating }: { rating: PerfRating }) {
  return (
    <svg className="pf-shape" viewBox="0 0 8 8" aria-hidden>
      {rating === 'good' ? (
        <circle cx="4" cy="4" r="3.6" />
      ) : rating === 'needs-improvement' ? (
        <rect x="0.6" y="0.6" width="6.8" height="6.8" rx="1.2" />
      ) : (
        <path d="M4 0.3 7.8 7.6H0.2Z" />
      )}
    </svg>
  );
}

export function RatingPill({ rating }: { rating: PerfRating }) {
  return (
    <span className={`state-pill ${RATING_TONE[rating]} pf-rate`} title={RATING_LABEL[rating]}>
      <Shape rating={rating} />
      <span className="pf-rtext">{RATING_LABEL[rating]}</span>
    </span>
  );
}

export function RatingMark({ rating }: { rating: PerfRating }) {
  return (
    <span className={`pf-mark ${RATING_TONE[rating]}`} title={RATING_LABEL[rating]}>
      <Shape rating={rating} />
    </span>
  );
}

/** A duration with the shape of its rating when that is not good. */
export function Duration({ value, rating }: { value: number; rating?: PerfRating }) {
  return (
    <span className="pf-dur">
      {rating && rating !== 'good' && <RatingMark rating={rating} />}
      {formatMs(value)}
    </span>
  );
}

export function Swatch({ color }: { color: ChartColor }) {
  return <span className={`pf-sw ${fill(color)}`} />;
}

export function Legend({ parts, values = false }: { parts: readonly Part[]; values?: boolean }) {
  return (
    <span className="pf-legend">
      {parts.map((part) => (
        <span key={part.label}>
          <Swatch color={part.color} />
          {part.label}
          {values && <b>{formatMs(part.value)}</b>}
        </span>
      ))}
    </span>
  );
}

/** Good, needs improvement and poor as three zones, with the value as a needle. */
export function Track({ name, value }: { name: PerfMetricName; value: number }) {
  const max = trackMax(name);
  const [good, poor] = METRIC_THRESHOLDS[name];
  const a = good / max;
  const b = poor / max;
  const label = (threshold: number) => (name === 'CLS' ? String(threshold) : formatMs(threshold));
  return (
    <div className="pf-track" aria-hidden>
      <i className="good" style={{ width: `calc(${pct(a)} - 1px)` }} />
      <i className="ni" style={{ left: `calc(${pct(a)} + 1px)`, width: `calc(${pct(b - a)} - 2px)` }} />
      <i className="poor" style={{ left: `calc(${pct(b)} + 1px)` }} />
      <span className="pf-needle" style={{ left: pct(Math.min(value, max) / max) }} />
      <span className="pf-track-label" style={{ left: pct(a) }}>
        {label(good)}
      </span>
      <span className="pf-track-label" style={{ left: pct(b) }}>
        {label(poor)}
      </span>
    </div>
  );
}

/**
 * Segments one after another from `offset`, each `value / max` of the cell wide. A gap separates touching segments;
 * only the last one, the end of the data, is rounded.
 */
function segments(parts: readonly Part[], max: number, offset = 0): ReactNode[] {
  const shown = parts.filter((part) => part.value > 0);
  let at = offset;
  return shown.map((part, index) => {
    const last = index === shown.length - 1;
    const style: CSSProperties = {
      left: pct(at / max),
      width: last ? `max(2px, ${pct(part.value / max)})` : `max(1.5px, calc(${pct(part.value / max)} - 2px))`,
    };
    at += part.value;
    return <i key={part.label} className={`${fill(part.color)}${last ? ' end' : ''}`} style={style} title={`${part.label} ${formatMs(part.value)}`} />;
  });
}

export function PhaseBar({ parts, max, ticks = [] }: { parts: readonly Part[]; max: number; ticks?: number[] }) {
  return (
    <div className="pf-phase">
      {ticks.map((tick) => (
        <i key={tick} className="pf-tick" style={{ left: pct(tick / max) }} />
      ))}
      {segments(parts, max)}
    </div>
  );
}

/**
 * Labels for a bar column's scale; `title` shows at the left when the first label leaves room for it. On a long scale
 * the ticks come close together, and a label the next one would run into is left out.
 */
export function Axis({ max, ticks, title, format = formatMs }: { max: number; ticks: number[]; title?: string; format?: (value: number) => string }) {
  const labels = ticks.filter((tick, index) => index === ticks.length - 1 || (ticks[index + 1]! - tick) / max > 0.17);
  return (
    <span className="pf-axis">
      {title && (ticks[0] ?? 0) / max > 0.3 && <span className="pf-axis-title">{title}</span>}
      {labels.map((tick) => (
        <i key={tick} style={{ left: pct(tick / max), transform: labelShift(tick / max) }}>
          {format(tick)}
        </i>
      ))}
    </span>
  );
}

export interface Mark {
  label: string;
  at: number;
}

/** One resource on the page's time axis, from `from` to `to`, with lines where the page painted. */
export function WaterfallBar({ parts, start, from, to, marks = [] }: { parts: readonly Part[]; start: number; from: number; to: number; marks?: Mark[] }) {
  const span = Math.max(to - from, 1);
  return (
    <div className="pf-wf">
      {marks.map((mark) => (
        <span key={mark.label} className="pf-vline" style={{ left: pct((mark.at - from) / span) }} />
      ))}
      {segments(parts, span, start - from)}
    </div>
  );
}

export function WaterfallAxis({ from, to, marks = [] }: { from: number; to: number; marks?: Mark[] }) {
  const span = Math.max(to - from, 1);
  const seconds = span >= 2_000;
  const ticks = axisTicks(span)
    .filter((tick) => tick < span)
    .map((tick) => from + tick);
  // A tick under a mark's label would collide with it.
  const free = ticks.filter((tick) => marks.every((mark) => Math.abs(mark.at - tick) / span > 0.08));
  return (
    <span className="pf-axis">
      {free.map((tick) => (
        <i key={tick} style={{ left: pct((tick - from) / span), transform: labelShift((tick - from) / span) }}>
          {seconds ? `${Number((tick / 1_000).toFixed(2))} s` : `${Math.round(tick)} ms`}
        </i>
      ))}
      {marks.map((mark) => (
        <i key={mark.label} className="mark" style={{ left: pct((mark.at - from) / span), transform: labelShift((mark.at - from) / span) }}>
          {mark.label}
        </i>
      ))}
    </span>
  );
}

/** A value as a bar `width` pixels long at most, for lists of times or scores. */
export function HBar({ value, max, width, color = 1 }: { value: number; max: number; width: number; color?: ChartColor }) {
  return <span className={`pf-hbar ${fill(color)}`} style={{ width: Math.max(3, max > 0 ? (value / max) * width : 0) }} />;
}

/** A bar of several parts filling its width: the parts of one metric or one request. */
export function BigBar({ parts }: { parts: readonly Part[] }) {
  const total = parts.reduce((sum, part) => sum + Math.max(0, part.value), 0);
  return <div className="pf-bigbar">{total > 0 && segments(parts, total)}</div>;
}

/** The last minute of a sampled number, with a dot on the latest value. */
export function Sparkline({ values, min, max }: { values: number[]; min?: number; max?: number }) {
  if (values.length < 2) return <div className="pf-spark-none">{values.length === 1 ? 'one sample so far' : 'waiting for samples'}</div>;
  const low = min ?? Math.min(...values);
  const high = max ?? Math.max(...values);
  const range = high - low || 1;
  const x = (index: number) => (index / (values.length - 1)) * 100;
  const y = (value: number) => 2 + (1 - (Math.min(Math.max(value, low), high) - low) / range) * 18;
  const points = values.map((value, index) => `${x(index).toFixed(2)},${y(value).toFixed(2)}`);
  const last = values.at(-1)!;
  return (
    <div className="pf-spark">
      <svg viewBox="0 0 100 22" preserveAspectRatio="none" aria-hidden>
        <path className="area" d={`M${points.join('L')}L100,22L0,22Z`} />
        <path className="line" d={`M${points.join('L')}`} vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="pf-spark-dot" style={{ left: '100%', top: `${(y(last) / 22) * 100}%` }} />
    </div>
  );
}
