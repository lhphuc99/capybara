import { readsWithoutSdk, SERVER_LINK_METRIC, type NetworkTimingPayload } from '@capybara-devtools/protocol';
import { findHeader, formatTime, splitUrl } from '../../format';
import { axisTicks, formatMs, labelShift, tickLabel, type ChartColor } from '../../perf';
import { Swatch, fill } from '../performance/charts';
import type { NetworkEntry, SessionState } from '../../store';

export type TimingValues = Omit<NetworkTimingPayload, 'id'>;

interface Step {
  label: string;
  group: string;
  start: number;
  duration: number;
  color: ChartColor;
}

/** The page's service worker answered it, as far as the browser tells: one that left it to the cache looks the same. */
const byServiceWorker = (timing: TimingValues) => timing.worker !== undefined && timing.cached === true;

/** Each step on the request's own time axis; TLS is the end of connecting, as Chrome draws it. */
export function timingSteps(timing: TimingValues): { steps: Step[]; total: number; reused: boolean } {
  const before = timing.queued ?? 0;
  const worker = timing.worker ?? 0;
  const queued = before + worker;
  const dns = timing.dns ?? 0;
  const connect = timing.connect ?? 0;
  const tls = Math.min(timing.tls ?? 0, connect);
  const sent = timing.sent ?? 0;
  const waiting = timing.waiting ?? 0;
  const download = timing.download ?? 0;
  const steps: Step[] = [];
  const add = (label: string, group: string, start: number, duration: number, color: ChartColor) => {
    if (duration > 0) steps.push({ label, group, start, duration, color });
  };
  add('Queueing', 'Resource scheduling', 0, before, 'q');
  add('Starting service worker', 'Resource scheduling', before, worker, 'l');
  add('DNS lookup', 'Connection start', queued, dns, 5);
  add('Initial connection', 'Connection start', queued + dns, connect, 6);
  add('TLS', 'Connection start', queued + dns + connect - tls, tls, 2);
  const requested = queued + dns + connect;
  add('Request sent', 'Request and response', requested, sent, 1);
  add(byServiceWorker(timing) ? 'Waiting for service worker' : 'Waiting for server', 'Request and response', requested + sent, waiting, 4);
  add('Content download', 'Request and response', requested + sent + waiting, download, 3);
  const end = requested + sent + waiting + download;
  return { steps, total: Math.max(timing.total ?? 0, end), reused: dns + connect === 0 };
}

/** The steps as rows on one axis, grouped as DevTools groups them, then the total. */
export function TimingSteps({ timing }: { timing: TimingValues }) {
  const { steps, total, reused } = timingSteps(timing);
  const span = Math.max(total, 1);
  const pct = (value: number) => `${Math.max(0, Math.min(100, (value / span) * 100))}%`;
  const ticks = axisTicks(span).filter((tick) => tick <= span);
  const step = (ticks[1] ?? span) - (ticks[0] ?? 0);
  const groups = ['Resource scheduling', 'Connection start', 'Request and response'];
  return (
    <div>
      <div className="pf-trow axis">
        <span />
        <span className="pf-axis">
          {ticks.map((tick) => (
            <i key={tick} style={{ left: pct(tick), transform: labelShift(tick / span) }}>
              {tickLabel(tick, step)}
            </i>
          ))}
        </span>
        <span />
      </div>
      {groups.map((group) => {
        const rows = steps.filter((step) => step.group === group);
        if (rows.length === 0 && !(group === 'Connection start' && reused)) return null;
        return (
          <div key={group}>
            <div className="pf-tgroup">{group}</div>
            {rows.length === 0 && <div className="note">Reused an open connection.</div>}
            {rows.map((step) => (
              <div key={step.label} className="pf-trow">
                <span className="pf-tlabel">
                  <Swatch color={step.color} />
                  {step.label}
                </span>
                <span className="pf-tbar">
                  <i className={fill(step.color)} style={{ left: pct(step.start), width: pct(step.duration) }} />
                </span>
                <span className="num">{formatMs(step.duration)}</span>
              </div>
            ))}
          </div>
        );
      })}
      <div className="pf-ttotal">
        <span>Total</span>
        <span />
        <span className="num">{formatMs(total)}</span>
      </div>
    </div>
  );
}

/** What took most of a request's time, as a heading and a sentence. */
export function timingSummary(timing: TimingValues, host: string, serverTiming: ServerTiming[]): { title: string; text: string; color: ChartColor } {
  const { total } = timingSteps(timing);
  const connection = (timing.dns ?? 0) + (timing.connect ?? 0);
  const candidates: Array<[string, number, ChartColor]> = [
    [byServiceWorker(timing) ? 'Waiting for the service worker' : 'Waiting for the server', timing.waiting ?? 0, 4],
    ['Downloading the response', timing.download ?? 0, 3],
    ['Setting up the connection', connection, 6],
    ['Waiting in the browser', timing.queued ?? 0, 'q'],
    ['Starting the service worker', timing.worker ?? 0, 'l'],
  ];
  const [label, value, color] = candidates.reduce((largest, candidate) => (candidate[1] > largest[1] ? candidate : largest));
  const title = `${label}: ${formatMs(value)} of ${formatMs(total)}`;
  const timed = serverTiming.filter((metric) => metric.dur !== undefined).sort((a, b) => b.dur! - a.dur!)[0];
  const text =
    label === 'Waiting for the service worker'
      ? "The page's service worker answered it: this is its own work, with what it asked the network or a cache for."
      : label === 'Starting the service worker'
        ? "The page's service worker was not running, and has to be before any request of the page goes out. Navigation preload, or answering without it what it has no part in, avoids the wait."
    : label === 'Waiting for the server'
      ? `The time from sending the request to the first byte of the answer: the server's work plus the round trip.${timed ? ` Its Server-Timing header says ${timed.desc ?? timed.name} took ${formatMs(timed.dur)}.` : ''}`
      : label === 'Downloading the response'
        ? 'The answer took that long to arrive after its first byte: a large body, or a slow link.'
        : label === 'Setting up the connection'
          ? `A new connection to ${host || 'the server'}: DNS ${formatMs(timing.dns ?? 0)}, connecting ${formatMs(timing.connect ?? 0)}${timing.tls ? `, TLS included` : ''}. Later requests to it can reuse the connection.`
          : 'The browser held the request back before sending it, e.g. behind other requests to the same host, or behind work it gave a higher priority.';
  return { title, text, color };
}

export interface ServerTiming {
  name: string;
  dur?: number;
  desc?: string;
}

/** Parses `db;dur=53;desc="Database", app;dur=47`, the Server-Timing header. */
export function parseServerTiming(header: string | undefined): ServerTiming[] {
  if (!header) return [];
  const metrics: ServerTiming[] = [];
  for (const item of header.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    const [name, ...params] = item.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((part) => part.trim());
    if (!name) continue;
    const metric: ServerTiming = { name };
    for (const param of params) {
      const [key, ...rest] = param.split('=');
      const value = rest.join('=').trim().replace(/^"(.*)"$/, '$1');
      if (key?.trim().toLowerCase() === 'dur' && Number.isFinite(Number(value))) metric.dur = Number(value);
      if (key?.trim().toLowerCase() === 'desc' && value) metric.desc = value;
    }
    metrics.push(metric);
  }
  return metrics;
}

/** The request's steps from the browser's Resource Timing, with what took most of the time. */
export function TimingTab({ entry, session }: { entry: NetworkEntry; session: SessionState }) {
  const timing = entry.timing;
  const host = splitUrl(entry.url).host;
  // Capybara's own, by which it finds the server's side, tells nothing of time.
  const serverTiming = parseServerTiming(findHeader(entry.responseHeaders, 'server-timing')).filter(({ name }) => name !== SERVER_LINK_METRIC);

  if (!timing) {
    return (
      <p className="note">
        {entry.state === 'pending' || entry.streaming
          ? 'The steps come once the whole response is in.'
          : entry.state === 'failed'
            ? 'The browser gives no steps for a request that failed.'
            : readsWithoutSdk(session.meta.info)
              ? 'Capybara reads this app without its SDK, which is where the steps come from.'
              : 'The browser gave no steps for this request. Apps with a Capybara SDK older than 0.9 send none.'}
      </p>
    );
  }

  const meta = [
    `Started ${formatTime(entry.ts)}`,
    timing.protocol && (timing.protocol === 'h2' ? 'HTTP/2' : timing.protocol === 'h3' ? 'HTTP/3' : timing.protocol.toUpperCase()),
    byServiceWorker(timing) ? 'from the service worker' : timing.cached ? 'from the cache' : 'not from the cache',
  ].filter(Boolean);

  return (
    <>
      <p className="note" style={{ margin: '0 0 10px' }}>
        {meta.join(' · ')}
      </p>
      {timing.hidden ? (
        <div className="diagnosis pf-why">
          <div className="diagnosis-head">
            <strong>Total {formatMs(timing.total)}, steps hidden</strong>
          </div>
          {host && host === splitUrl(session.meta.info.url ?? '').host ? (
            <p>The browser gives only the total, as Safari does for what the page’s service worker answered.</p>
          ) : (
            <p>
              {host || 'The server'} is another origin and does not send Timing-Allow-Origin, so the browser gives only the total. Add{' '}
              <code>Timing-Allow-Origin</code> to its responses to see the steps.
            </p>
          )}
        </div>
      ) : (
        <>
          <TimingWhy timing={timing} host={host} serverTiming={serverTiming} />
          <TimingSteps timing={timing} />
        </>
      )}
      {serverTiming.length > 0 && (
        <section className="section" style={{ marginTop: 16 }}>
          <h3>
            Server timing <span className="pf-h3note">from the Server-Timing header</span>
          </h3>
          <dl className="kv">
            {serverTiming.map((metric) => (
              <div key={metric.name} className="kv-row">
                <dt>{metric.name}</dt>
                <dd>{[metric.dur !== undefined && formatMs(metric.dur), metric.desc].filter(Boolean).join(' · ') || '—'}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <p className="note" style={{ margin: '12px 0 0' }}>
        From the browser's Resource Timing, measured in the page.
      </p>
    </>
  );
}

function TimingWhy({ timing, host, serverTiming }: { timing: TimingValues; host: string; serverTiming: ServerTiming[] }) {
  const { title, text, color } = timingSummary(timing, host, serverTiming);
  return (
    <div className="diagnosis pf-why" style={{ borderLeftColor: color === 'q' ? undefined : `var(--chart-${color})` }}>
      <div className="diagnosis-head">
        <strong>{title}</strong>
      </div>
      <p>{text}</p>
    </div>
  );
}
