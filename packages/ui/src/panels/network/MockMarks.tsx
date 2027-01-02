import { formOf, useMocks, useSidePane } from '../../mocks';
import { reveal } from '../../reveal';
import type { NetworkEntry, SessionState } from '../../store';

const TAGS = { respond: 'mocked', modify: 'changed', delay: 'delayed', fail: 'failed by a mock', block: 'blocked by a mock', skipped: 'not mocked' } as const;

/** On a request's row: that what the app got is not all the server's. */
export function MockTag({ mock }: { mock: NonNullable<NetworkEntry['mock']> }) {
  return (
    <span className={`net-tag mocked${mock.action === 'skipped' ? ' skipped' : ''}`} title={mock.why ? `${mock.label}: ${mock.why}` : mock.label}>
      {TAGS[mock.action]}
    </span>
  );
}

const SAID = { respond: 'Answered by a mock', modify: 'Changed by a mock', delay: 'Delayed by a mock', fail: 'Failed by a mock', block: 'Blocked by a mock', skipped: 'A mock did not apply' } as const;

/** In its details: which rule, and the way to it while it is there. */
export function MockLine({ mock, session }: { mock: NonNullable<NetworkEntry['mock']>; session: SessionState }) {
  const [, setView] = useSidePane();
  const { book, allowed } = useMocks(session);
  const rule = book.rules.find((one) => one.id === mock.rule);
  return (
    <p className="mock-said">
      <span>
        {SAID[mock.action]}: <code>{mock.label}</code>
        {mock.why && `. ${mock.why}`}
      </span>
      {rule && allowed && (
        <button type="button" className="link-button" onClick={() => setView({ form: formOf(rule, { ruleId: rule.id }) })}>
          Edit it
        </button>
      )}
    </p>
  );
}

/** On the row of a request Capybara had the app send. */
export function ResentTag() {
  return (
    <span className="net-tag" title="Sent from Capybara, by the app">
      resent
    </span>
  );
}

export function ResentLine({ resent, session }: { resent: NonNullable<NetworkEntry['resent']>; session: SessionState }) {
  const from = resent.of === undefined ? undefined : session.network.find((entry) => entry.id === resent.of);
  return (
    <p className="mock-said resent">
      <span>{from ? 'Sent again from Capybara, after an earlier request.' : 'Sent from Capybara, by the app.'}</span>
      {from && (
        <button type="button" className="link-button" onClick={() => reveal(session.meta.info.id, { tab: 'network', key: from.id })}>
          Show that one
        </button>
      )}
    </p>
  );
}

/** At the top of the window while rules are on, whichever tab is open: an app that is mocked can look broken. */
export function MocksChip({ session, onOpen }: { session: SessionState; onOpen: () => void }) {
  const { on } = useMocks(session);
  const [, setView] = useSidePane();
  if (on === 0) return null;
  return (
    <button
      type="button"
      className="pf-cchip mocks-chip"
      title={`${on === 1 ? 'A mock changes' : `${on} mocks change`} what this app gets for its requests`}
      onClick={() => {
        setView('list');
        onOpen();
      }}
    >
      Mocks on <span className="n">{on}</span>
    </button>
  );
}
