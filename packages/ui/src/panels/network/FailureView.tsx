import { corsReason, humanize, type NetworkDiagnosis } from '@capybara-devtools/protocol';
import { useState } from 'react';
import { checkUrl, diagnose } from '../../connection';
import type { NetworkEntry, SessionState } from '../../store';

type DiagnosisState =
  | { state: 'idle' }
  | { state: 'running' }
  | { state: 'done'; result: NetworkDiagnosis }
  | { state: 'error'; message: string };

const VERDICTS: Record<NetworkDiagnosis['verdict'], string> = {
  cors: 'Blocked by CORS',
  unreachable: 'The server could not be reached',
  status: 'The server refuses it from this computer too',
  ok: 'CORS allows this request',
  unknown: 'Capybara could not check this request',
};

export function FailureView({ entry, session }: { entry: NetworkEntry; session: SessionState }) {
  const [diagnosis, setDiagnosis] = useState<DiagnosisState>({ state: 'idle' });
  const { info } = session.meta;
  const { title, text } = explainFailure(entry, info.url);
  const cause = entry.failure?.cause;
  // What the browser told, for a page read through Chrome, needs no checking.
  const told = Boolean(entry.failure?.corsError || entry.failure?.blockedReason || entry.failure?.netError);
  // Offline, CSP and mixed-content blocks are already certain, and only pages are subject to CORS. What no inspector
  // recorded, as an image React Native's native code loaded, is asked for by its URL.
  const observed = entry.observed === 'events';
  const checkable =
    observed || (!told && Boolean(info.url) && !entry.failure?.aborted && cause !== 'offline' && cause !== 'csp' && cause !== 'mixed-content');
  const run = () => {
    setDiagnosis({ state: 'running' });
    (observed ? checkUrl(info.id, entry.url) : diagnose(info.id, entry.id)).then(
      (result) => setDiagnosis({ state: 'done', result }),
      (error: Error) => setDiagnosis({ state: 'error', message: error.message }),
    );
  };

  return (
    <>
      <div className="callout error">
        <strong>{title}</strong>
        {text && <p>{text}</p>}
        {entry.error && !entry.failure?.corsError && <p className="failure-message">{entry.error}</p>}
      </div>
      {checkable && diagnosis.state !== 'done' && (
        <div className="diagnose-bar">
          <button type="button" className="btn small primary" disabled={diagnosis.state === 'running'} onClick={run}>
            {diagnosis.state === 'running' ? 'Checking…' : 'Find out why'}
          </button>
          {diagnosis.state === 'error' ? (
            <span className="note diagnose-error">{diagnosis.message}</span>
          ) : (
            <span className="note">
              {observed
                ? "Capybara asks for the URL from this computer, without the app's headers or cookies, and shows what the server answers."
                : "Capybara asks the server again from this computer and applies the browser's rules."}
            </span>
          )}
        </div>
      )}
      {diagnosis.state === 'done' && <DiagnosisView diagnosis={diagnosis.result} onRetry={run} />}
    </>
  );
}

function explainFailure(entry: NetworkEntry, page: string | undefined): { title: string; text?: string } {
  if (entry.observed === 'events') {
    return {
      title: entry.status ? `The image did not load: the server answered ${entry.status}` : 'The image did not load',
      text: "React Native's native code loaded it, so Capybara saw only the error the image gave: no request headers, no body.",
    };
  }
  const failure = entry.failure ?? {};
  const target = originOf(entry.url);
  if (failure.aborted) return { title: 'Cancelled', text: 'The app aborted the request before it finished, for example with an AbortController.' };
  if (failure.timeout) return { title: 'Timed out', text: "No answer within the request's timeout." };
  if (failure.corsError) {
    const answered = entry.wireStatus !== undefined ? ` The server did answer, with ${entry.wireStatus}; its headers are in the Headers tab.` : '';
    return { title: 'Blocked by CORS', text: `The browser kept the answer from the page: ${corsReason(failure.corsError)}.${answered}` };
  }
  if (failure.blockedReason && failure.cause !== 'csp' && failure.cause !== 'mixed-content') {
    return { title: 'Blocked by the browser', text: blockedText(failure.blockedReason) };
  }
  if (failure.netError) {
    const known = netErrorText(failure.netError, target);
    if (known) return known;
  }
  switch (failure.cause) {
    case 'offline':
      return { title: 'The browser is offline', text: 'The request failed while the browser had no network connection.' };
    case 'csp':
      return { title: 'Blocked by Content-Security-Policy', text: `The page's policy does not allow connections to ${target}. Add it to connect-src.` };
    case 'mixed-content':
      return { title: 'Blocked as mixed content', text: `The page is served over HTTPS, so the browser does not let it call ${target} over plain HTTP. Use https:// for this URL.` };
    case 'cross-origin':
      return {
        title: 'Cross-origin request failed',
        text:
          `Browsers do not tell a page why a cross-origin request failed. Usually it is CORS: the server's answer did not allow ${page ? originOf(page) : 'the page'}, but the server may also be unreachable.` +
          (failure.credentials ? ' The request sends cookies, so the server also has to answer with Access-Control-Allow-Credentials: true and cannot allow *.' : ''),
      };
  }
  return { title: 'Request failed' };
}

/** Chrome's reasons for blocking a request before it left, in words. */
function blockedText(reason: string): string {
  if (reason.startsWith('corp-')) return "The answer's Cross-Origin-Resource-Policy does not let this page use it.";
  if (reason.startsWith('coep-')) return 'The page requires Cross-Origin-Embedder-Policy, which this answer does not meet.';
  switch (reason) {
    case 'content-type':
      return 'Its Content-Type does not fit how the page uses it, and the answer says X-Content-Type-Options: nosniff.';
    case 'integrity':
      return 'It does not match the integrity hash the page gave for it.';
    case 'subresource-filter':
      return "The browser's ad filter stopped it.";
    case 'inspector':
      return 'Request blocking in the browser stopped it.';
    case 'origin':
      return 'The browser does not let the page load from this origin.';
    default:
      return `The browser stopped it: ${humanize(reason)}.`;
  }
}

/** The errors of Chrome's network stack people meet most, in words. */
function netErrorText(error: string, target: string): { title: string; text: string } | undefined {
  if (error.startsWith('net::ERR_CERT_')) return { title: "The server's certificate was refused", text: `The browser does not trust the certificate of ${target} (${error}).` };
  switch (error) {
    case 'net::ERR_CONNECTION_REFUSED':
      return { title: 'The server could not be reached', text: `Nothing answered at ${target}: the connection was refused. Is the server running? (${error})` };
    case 'net::ERR_NAME_NOT_RESOLVED':
      return { title: 'The server could not be reached', text: `The browser could not find the address of ${target} (${error}).` };
    case 'net::ERR_INTERNET_DISCONNECTED':
      return { title: 'The browser is offline', text: 'The request failed while the browser had no network connection.' };
    case 'net::ERR_CONNECTION_RESET':
    case 'net::ERR_CONNECTION_CLOSED':
    case 'net::ERR_EMPTY_RESPONSE':
      return { title: 'The connection dropped', text: `${target} closed the connection before it answered (${error}).` };
    case 'net::ERR_TIMED_OUT':
    case 'net::ERR_CONNECTION_TIMED_OUT':
      return { title: 'Timed out', text: `${target} did not answer in time (${error}).` };
    case 'net::ERR_BLOCKED_BY_CLIENT':
      return { title: 'Blocked by an extension of the browser', text: 'An extension, such as an ad blocker, stopped it.' };
    case 'net::ERR_ABORTED':
      return { title: 'Cancelled', text: 'It stopped before it finished: the page went away, or its code cancelled it.' };
    default:
      return undefined;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function DiagnosisView({ diagnosis, onRetry }: { diagnosis: NetworkDiagnosis; onRetry: () => void }) {
  return (
    <div className={`diagnosis verdict-${diagnosis.verdict}`}>
      <div className="diagnosis-head">
        <strong>{VERDICTS[diagnosis.verdict]}</strong>
        <span className="spacer" />
        <button type="button" className="btn small" onClick={onRetry}>
          Check again
        </button>
      </div>
      <p>{diagnosis.summary}</p>
      {diagnosis.checks.length > 0 && (
        <ul className="checks">
          {diagnosis.checks.map((check, index) => (
            <li key={index} className={`check ${check.outcome}`}>
              <span className="check-mark" role="img" aria-label={check.outcome}>
                {check.outcome === 'pass' ? '✓' : check.outcome === 'fail' ? '✕' : '•'}
              </span>
              <span className="check-label">{check.label}</span>
              {check.detail !== diagnosis.summary && <span className="check-detail">{check.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {diagnosis.sent.length > 0 && (
        <div className="section">
          <h3>Sent from this computer</h3>
          <ul className="sent">
            {diagnosis.sent.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
