import { corsReason, type BodyPreview, type NetworkHop } from '@capybara-devtools/protocol';
import { useState } from 'react';
import { networkCommand } from '../../connection';
import { findHeader, formatDuration, preflightFailed, splitUrl } from '../../format';
import type { NetworkEntry, SessionState } from '../../store';
import { BodyView, KeyValues } from './DetailSections';

/** A URL as the list shows it: its path, or all of it when it is on another host than the request's. */
function shortUrl(url: string, host: string): string {
  const parts = splitUrl(url);
  return parts.host === host ? parts.path || '/' : url;
}

/** The redirects the browser followed, in order, then the last answer, whose headers the tab shows below. */
export function RedirectsSection({ entry }: { entry: NetworkEntry }) {
  const hops = entry.redirects ?? [];
  const { host } = splitUrl(entry.url);
  const last = hops.at(-1)?.location ?? entry.url;
  const spent = hops.reduce((total, hop) => total + hop.duration, 0);
  const lastStatus = entry.state === 'failed' ? 'failed' : entry.state === 'pending' && !entry.streaming ? '…' : String(entry.status ?? '');
  return (
    <div className="section">
      <h3>Redirects</h3>
      <ol className="hops">
        {hops.map((hop, index) => (
          <Hop key={index} hop={hop} index={index} host={host} />
        ))}
        <li className="hop">
          <span className="hop-n">{hops.length + 1}</span>
          <span className={`hop-status${entry.state === 'failed' || (entry.status ?? 0) >= 400 ? ' error' : ' ok'}`}>{lastStatus}</span>
          <span className="hop-url">{shortUrl(last, host)}</span>
          <span className="hop-time">{entry.duration !== undefined ? formatDuration(Math.max(0, entry.duration - spent)) : ''}</span>
          <span className="hop-sub">The headers below are this answer’s</span>
        </li>
      </ol>
    </div>
  );
}

function Hop({ hop, index, host }: { hop: NetworkHop; index: number; host: string }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="hop">
      <span className="hop-n">{index + 1}</span>
      <span className="hop-status">{hop.status}</span>
      <span className="hop-url">{shortUrl(hop.url, host)}</span>
      <span className="hop-time">{formatDuration(hop.duration)}</span>
      <span className="hop-sub">
        {hop.location && <>Location: {shortUrl(hop.location, host)} · </>}
        <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>
          Headers {open ? '▾' : '▸'}
        </button>
      </span>
      {open && (
        <div className="hop-headers">
          <KeyValues title="Response headers" rows={Object.entries(hop.responseHeaders)} />
          <KeyValues title="Request headers" rows={Object.entries(hop.requestHeaders)} />
        </div>
      )}
    </li>
  );
}

/** The browser keeps a preflight's answer this long; Chrome no longer than two hours, and 5 s without the header. */
function reuseNote(headers: Record<string, string> | undefined): string {
  const value = Number(findHeader(headers, 'access-control-max-age'));
  if (!Number.isFinite(value)) return 'Without Access-Control-Max-Age, the browser keeps this answer 5 seconds: the same requests in that time go without a preflight.';
  if (value <= 0) return 'Access-Control-Max-Age is 0: every such request is preflighted again.';
  const seconds = Math.min(value, 7_200);
  const span = seconds >= 3_600 ? plural(Math.round(seconds / 3_600), 'hour') : seconds >= 60 ? plural(Math.round(seconds / 60), 'minute') : plural(seconds, 'second');
  return `For the next ${span} the browser reuses this answer: the same requests then go without a preflight.`;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** The OPTIONS request the browser sent first, and what its answer allowed. */
export function PreflightSection({ entry }: { entry: NetworkEntry }) {
  const preflight = entry.preflight!;
  const failed = preflightFailed(entry);
  const status = `${preflight.status ?? ''} ${preflight.statusText ?? ''}`.trim();
  const asked = Object.entries(preflight.requestHeaders ?? {}).filter(([name]) => /^access-control-request-/i.test(name));
  const allowed = Object.entries(preflight.responseHeaders ?? {}).filter(([name]) => /^access-control-/i.test(name));
  const corsError = entry.failure?.corsError;
  return (
    <div className="section">
      <h3>Preflight</h3>
      {preflight.error ? (
        <p className="hop-lead">
          The browser asked first, with OPTIONS, and got no answer: <code>{preflight.error}</code>
        </p>
      ) : (
        <p className="hop-lead">
          The browser asked first, with OPTIONS: <strong className={failed ? 'text-error' : undefined}>{status}</strong> in {formatDuration(preflight.duration)},{' '}
          {failed ? 'and the answer did not allow this request' : 'before this request'}
          {failed && corsError?.startsWith('Preflight') ? `: ${corsReason(corsError)}.` : '.'}
        </p>
      )}
      {asked.length > 0 && <KeyValues title="Asked for" rows={asked} />}
      {!preflight.error && <KeyValues title="Allowed" rows={allowed} empty="No Access-Control-* headers in the answer" />}
      {!preflight.error && !failed && <p className="note">{reuseNote(preflight.responseHeaders)}</p>}
    </div>
  );
}

type LazyState = { state: 'idle' } | { state: 'reading' } | { state: 'read'; body: BodyPreview } | { state: 'error'; message: string };

/** A page's own document, script or style sheet: left in the browser until someone asks. */
export function LazyBody({ entry, session }: { entry: NetworkEntry; session: SessionState }) {
  const [read, setRead] = useState<LazyState>({ state: 'idle' });
  if (read.state === 'read') return <BodyView body={read.body} empty="No response body" copyable />;
  const live = session.meta.connected;
  const run = () => {
    setRead({ state: 'reading' });
    networkCommand(session.meta.info.id, 'body', { id: entry.id }).then(
      (body) => setRead({ state: 'read', body }),
      (error: Error) => setRead({ state: 'error', message: error.message }),
    );
  };
  return (
    <div className="section">
      <p className="note">
        Capybara leaves the page’s own documents, scripts and style sheets in the browser, and reads one when you ask, while the browser still keeps it.
      </p>
      <div className="diagnose-bar">
        <button type="button" className="btn small primary" disabled={!live || read.state === 'reading'} onClick={run}>
          {read.state === 'reading' ? 'Reading…' : 'Read the body'}
        </button>
        {read.state === 'error' ? (
          <span className="note diagnose-error">{read.message}</span>
        ) : (
          !live && <span className="note">The page is gone, and its bodies with it.</span>
        )}
      </div>
    </div>
  );
}
