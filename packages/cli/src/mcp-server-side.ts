import { handlerLabel, serverSessions, serverSideItems, serves, type NetworkEntry, type ServerSession, type ServerSide, type SessionMeta } from '@capybara-devtools/protocol';
import { readSession } from './mcp-history.js';
import type { ViewerConnection } from './mcp-connection.js';
import type { Redactor } from './mcp-redact.js';
import { duration, indent } from './mcp-text.js';

/** A dev server that restarts is a new session each time; what older ones did is seldom asked for. */
const MAX_SERVERS = 3;
const MAX_LINES = 60;

/** The servers' sessions with what they recorded, for what one did to answer a request of the session read. */
export async function readServers(connection: ViewerConnection, sessions: readonly SessionMeta[]): Promise<ServerSession[]> {
  const servers = serverSessions(sessions.filter((meta) => meta.eventCount > 0).map((meta) => ({ meta }))).slice(0, MAX_SERVERS);
  const read = await Promise.all(servers.map(async ({ meta }) => ({ ...readSession(await connection.history(meta.info.id)), meta })));
  return read;
}

/** What in the server answered: `server action reserve, in app/server/actions.ts`. */
function answeredBy(incoming: NetworkEntry): string | undefined {
  const label = handlerLabel(incoming);
  const file = incoming.handler?.file;
  return label && `${label}${incoming.handler?.name && incoming.handler.route ? ` on ${incoming.handler.route}` : ''}${file ? `, in ${file}` : ''}`;
}

/** What a server did to answer `entry`; `entry` itself when this is read in the server's own session. */
export function serverSideText(side: ServerSide, entry: NetworkEntry, redact: Redactor): string {
  const { incoming } = side;
  const own = incoming === entry;
  const took = incoming.headersAt ?? incoming.duration;
  const waited = entry.headersAt ?? entry.duration;
  const by = answeredBy(incoming);
  const lines = [own ? `Answered${by ? ` by ${by}` : ''}${took === undefined ? ': not yet' : ` after ${duration(took)}`}.` : `On the server (session ${side.session}, request id ${incoming.id}): ${by ?? 'its handler is not known'}.`];
  if (side.approximate) lines.push('Matched by address and time alone: the answer does not name the request, and this is the only one that fits.');
  if (!own && took !== undefined) lines.push(`It answered after ${duration(took)}${waited === undefined ? '' : ` of the ${duration(waited)} the page waited`}.`);
  const items = serverSideItems(side, { redact });
  if (items.length === 0) lines.push('It logged nothing and made no requests for it.');
  else {
    lines.push('What it did for it, oldest first:');
    for (const item of items.slice(0, MAX_LINES)) {
      const id = item.ref.tab === 'logs' ? `log ${item.ref.key}` : `id ${item.ref.key}`;
      lines.push(`  +${duration(Math.max(0, item.at - incoming.ts))}  ${item.label}${item.count ? ` ×${item.count}` : ''}  ${item.tone === 'error' ? '✗ ' : ''}${item.title}${item.note ? ` · ${item.note}` : ''}  (${id})`);
    }
    if (items.length > MAX_LINES) lines.push(`  ${items.length - MAX_LINES} more; get_network and get_logs of that session list them.`);
    const stacks = side.work.flatMap(({ log }) => log?.args.flatMap((arg) => (typeof arg === 'object' && arg !== null && '$t' in arg && arg.$t === 'error' && typeof arg.stack === 'string' ? [arg.stack] : [])) ?? []);
    if (stacks[0]) lines.push('The first error:', indent(redact.text(stacks[0].split('\n').slice(0, 8).join('\n')), '    '));
    if (!own) lines.push(`Read one further with session: ${side.session}, and get_logs (seq) or get_request (id).`);
  }
  return lines.join('\n');
}

/** For a page load's first byte: how long the server itself took, and what it waited for longest. */
export function firstByteText(side: ServerSide, redact: Redactor): string {
  const { incoming, work } = side;
  const took = incoming.headersAt ?? incoming.duration;
  const slowest = work.flatMap(({ request }) => (request?.duration === undefined ? [] : [request])).sort((a, b) => b.duration! - a.duration!)[0];
  return [
    `On the server: ${answeredBy(incoming) ?? 'the page'} ${took === undefined ? 'has not answered' : `answered after ${duration(took)}`}`,
    slowest && `the longest it waited for was ${slowest.method} ${redact.url(slowest.url)}, ${duration(slowest.duration)}`,
    `get_request with session: ${side.session} and id: ${incoming.id} lists what it did`,
  ]
    .filter(Boolean)
    .join('; ');
}

/** How a server's session and its pages go together, for the list of sessions. */
export function servedNote(session: SessionMeta, sessions: readonly SessionMeta[]): string | undefined {
  const { info } = session;
  if (info.platform !== 'node') {
    const server = sessions.find((other) => other.connected && serves(other.info, info));
    return server && `served by ${server.info.id}`;
  }
  const pages = sessions.filter((other) => other.connected && serves(info, other.info)).map((other) => other.info.id);
  return `a server${info.serves?.length ? ` at ${info.serves.slice(0, 3).join(', ')}` : ''}${pages.length > 0 ? `, of ${pages.join(', ')}` : ''}`;
}
