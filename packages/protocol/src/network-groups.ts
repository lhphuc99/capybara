import { devServerOf } from './perf-insights.js';
import type { NetworkEntry } from './session-model.js';

/** The kinds of request a list can be narrowed to, as browsers group them. */
export type NetworkGroup = 'fetch' | 'doc' | 'css' | 'js' | 'font' | 'img' | 'media' | 'ws' | 'other';

export const NETWORK_GROUPS: ReadonlyArray<{ group: NetworkGroup; label: string }> = [
  { group: 'fetch', label: 'Fetch/XHR' },
  { group: 'doc', label: 'Doc' },
  { group: 'css', label: 'CSS' },
  { group: 'js', label: 'JS' },
  { group: 'font', label: 'Font' },
  { group: 'img', label: 'Img' },
  { group: 'media', label: 'Media' },
  { group: 'ws', label: 'WS' },
  { group: 'other', label: 'Other' },
];

/** The group of a request: from what the browser loaded it as when it told, otherwise from what made it. */
export function networkGroupOf(entry: Pick<NetworkEntry, 'resource' | 'initiator'>): NetworkGroup {
  switch (entry.resource ?? entry.initiator) {
    case 'fetch':
    case 'xhr':
    case 'eventsource':
      return 'fetch';
    case 'document':
      return 'doc';
    case 'stylesheet':
      return 'css';
    case 'script':
      return 'js';
    case 'font':
      return 'font';
    case 'image':
      return 'img';
    case 'media':
      return 'media';
    case 'websocket':
      return 'ws';
    default:
      return 'other';
  }
}

/** A dev server's own connections, which the SDK leaves out: Vite's hot reload, Next.js's overlay and hot reload. */
const DEV_PROTOCOLS = new Set(['vite-hmr', 'vite-ping']);
const DEV_URLS = [/\/__nextjs_[\w-]+(\?|$)/, /\/_next\/(?:webpack-)?hmr(\?|$)/];

/**
 * The requests that are modules a dev server (Vite, Next.js) serves one by one, hundreds per page load: the page's
 * own scripts and style sheets, from its own origin, on a page whose requests show such a server; and the server's
 * own connections. As the Performance tab, the Network tab leaves them out unless asked.
 */
export function devModules(entries: readonly NetworkEntry[], pageUrl: string | undefined): Set<string> {
  const modules = new Set<string>();
  const origin = pageUrl ? originOf(pageUrl) : undefined;
  if (!origin || !devServerOf(entries)) return modules;
  for (const entry of entries) {
    if (isDevConnection(entry) || ((entry.resource === 'script' || entry.resource === 'stylesheet') && originOf(entry.url) === origin)) modules.add(entry.id);
  }
  return modules;
}

/** Hot reload and the like, whoever recorded it: an older SDK does not know every path a newer dev server uses. */
export function isDevConnection(entry: Pick<NetworkEntry, 'url' | 'socket'>): boolean {
  return (entry.socket?.protocol !== undefined && DEV_PROTOCOLS.has(entry.socket.protocol)) || DEV_URLS.some((pattern) => pattern.test(entry.url));
}

/** Without the URL type, which the protocol's code does not assume. */
function originOf(url: string): string | undefined {
  return /^([a-z][\w+.-]*:\/\/[^/?#]+)/i.exec(url)?.[1]?.toLowerCase();
}
