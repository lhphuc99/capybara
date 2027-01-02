import { serverSessions, serverSide, serverSideOfNavigation, serves, type PerfNavigationView, type ServerSide } from '@capybara-devtools/protocol';
import { useEffect, useMemo } from 'react';
import { loadSession, useStore, type NetworkEntry, type SessionState, type State } from './store';

/** A dev server that restarts is a new session each time; what older ones did is seldom asked for. */
const MAX_SERVERS = 5;

let last: { sessions: State['sessions']; servers: readonly SessionState[] } | undefined;
/** The same list for as long as no server recorded anything, whatever the pages did. */
function serversOf({ sessions }: State): readonly SessionState[] {
  if (last?.sessions === sessions) return last.servers;
  const servers = serverSessions(Object.values(sessions)).slice(0, MAX_SERVERS);
  const before = last?.servers;
  const same = before?.length === servers.length && servers.every((server, index) => server === before[index]);
  last = { sessions, servers: same ? before! : servers };
  return last.servers;
}

/** The servers' sessions, the newest first, with what they recorded: asked for as soon as something shows them. */
export function useServers(): readonly SessionState[] {
  const servers = useStore(serversOf);
  useEffect(() => {
    for (const server of servers) loadSession(server.meta.info.id);
  }, [servers]);
  return servers;
}

/** What a server did to answer a request, when Capybara reads that server too. */
export function useServerSide(entry: NetworkEntry): ServerSide | undefined {
  const servers = useServers();
  return useMemo(() => serverSide(entry, servers), [entry, servers]);
}

export function useServerSideOfPage(navigation: PerfNavigationView | undefined): ServerSide | undefined {
  const servers = useServers();
  return useMemo(() => navigation && serverSideOfNavigation(navigation, servers), [navigation, servers]);
}

export const isServerSession = (session: Pick<SessionState, 'meta'>) => session.meta.info.platform === 'node';

/** The sessions with each server after the newest page it serves. */
export function withServers(sessions: readonly SessionState[]): Array<{ session: SessionState; under: boolean }> {
  const list: Array<{ session: SessionState; under: boolean }> = sessions.filter((session) => !isServerSession(session)).map((session) => ({ session, under: false }));
  for (const server of sessions.filter(isServerSession)) {
    const page = list.findIndex(({ session }) => session.meta.connected === server.meta.connected && serves(server.meta.info, session.meta.info));
    if (page >= 0) list.splice(page + 1, 0, { session: server, under: true });
    else {
      // In its own place by time, as any other app.
      const after = list.findIndex(({ session, under }) => !under && sessions.indexOf(session) > sessions.indexOf(server));
      list.splice(after < 0 ? list.length : after, 0, { session: server, under: false });
    }
  }
  return list;
}
