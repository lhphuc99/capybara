import { callSiteOf, compareVersions, frameText, readsWithoutSdk, siteLabel, siteLines } from '@capybara-devtools/protocol';
import { CopyButton } from '../../components/CopyButton';
import { treeKeyDown } from '../../components/JsonTree';
import { JsStackRows, SessionIdContext } from '../../components/JsStack';
import { OpenSourceButton } from '../../source/Source';
import type { NetworkEntry, SessionState } from '../../store';

/** The SDK version that first sent call sites. */
const SITES_SINCE = '0.11.0';

/**
 * Where in the app's code a request, WebSocket or EventSource was made: the line that called `fetch` (or opened the
 * XHR, created the socket), and the calls that led there, the app's frames open and the rest folded.
 */
export function InitiatorTab({ entry, session }: { entry: NetworkEntry; session: SessionState }) {
  const site = callSiteOf(session, entry);
  const sessionId = session.meta.info.id;
  if (!site) return <p className="note">{whyNoSite(entry, session)}</p>;
  const label = siteLabel(site);
  const lines = siteLines(site);
  const safari = /\bSafari\//.test(session.meta.info.userAgent ?? '') && !/\b(?:Chrome|Chromium|Edg)\//.test(session.meta.info.userAgent ?? '');
  return (
    <SessionIdContext.Provider value={sessionId}>
      <section className="initiator" aria-label="Initiator">
        <div className="initiator-head">
          <span className="initiator-label">Called from</span>
          {label?.pending ? (
            <span className="t-muted">finding the source files…</span>
          ) : label ? (
            <>
              {label.open?.name && <span className="f-name">{label.open.name}</span>}
              <span className="initiator-where">{label.where ?? site.mapped?.via ?? label.text}</span>
              <OpenSourceButton sessionId={sessionId} position={label.open} />
            </>
          ) : (
            <span className="t-muted">no frames came with it</span>
          )}
          <span className="spacer" />
          <CopyButton
            className="btn small"
            label="Copy the stack"
            text={() => lines.map((line) => (line.kind === 'frame' ? `    at ${frameText(line.frame)}` : `    ${line.text}`)).join('\n')}
            toast="Copied the stack"
          >
            Copy
          </CopyButton>
        </div>
        {site.mapped?.via && (
          <p className="note">
            No frame of the app’s own code: {site.mapped.via} sent it from its own code, after a <code>.then</code> or a timer, when the call
            that started it was no longer on the stack.
          </p>
        )}
        {lines.length > 0 && (
          <div className="tree" role="tree" tabIndex={-1} onKeyDown={treeKeyDown}>
            <JsStackRows lines={lines} depth={0} />
          </div>
        )}
        {safari && label?.open && (
          <p className="note">
            Safari leaves out the frame of a function that ends by returning a call, as <code>{'() => fetch(url)'}</code> does: the line can be
            the one that called that function.
          </p>
        )}
      </section>
    </SessionIdContext.Provider>
  );
}

function whyNoSite(entry: NetworkEntry, session: SessionState): string {
  const { info } = session.meta;
  if (entry.resent) return 'Capybara had the app send it: no line of the app’s own code did.';
  if (entry.observed === 'events') return "React Native's native code loaded this image: no call in the app's JavaScript made the request.";
  if (readsWithoutSdk(info)) return 'Metro reported this request without the JavaScript stack that made it, as Expo Go does for every request.';
  const older = compareVersions(info.sdk.version, SITES_SINCE);
  if (older !== undefined && older < 0) return `This app's SDK (${info.sdk.version}) does not tell where requests are made; ${SITES_SINCE} and later do.`;
  if (entry.socket?.existing) return 'The socket was open before Capybara started watching, so the call that opened it was not seen.';
  return 'No call site came with it: the app turned call sites off (network: { callSites: false }), or made it where the SDK could not see the call, as through a constructor a library kept from before the SDK started.';
}
