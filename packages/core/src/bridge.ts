/**
 * Set by Capybara's Chrome bridge in a page it reads, as `{ network: true, until }` (epoch ms): while `until` is ahead,
 * the bridge records the page's fetch and XHR requests from the browser itself, with what only the browser knows,
 * and the SDK leaves them to it. The bridge renews it as it runs; once it lapses, the SDK records them again.
 */
export const BRIDGE_GLOBAL = '__CAPYBARA_BRIDGE__';

/** Where the network plugin tells the bridge that it leaves requests to it, and the app's settings to apply to them. */
export const NETWORK_GLOBAL = '__CAPYBARA_NETWORK__';

/** What the network plugin tells the bridge, as JSON. */
export interface BridgeNetworkInfo {
  version: 1;
  /** A pattern as `{ source, flags }`. */
  ignoreUrls: Array<string | { source: string; flags: string }>;
  redactHeaders: string[];
  maxBodySize: number;
}

/** Whether the bridge records the page's fetch and XHR now. */
export function bridgeRecordsNetwork(): boolean {
  const flag = (globalThis as Record<string, unknown>)[BRIDGE_GLOBAL] as { network?: unknown; until?: unknown } | null | undefined;
  return flag !== null && typeof flag === 'object' && flag.network === true && typeof flag.until === 'number' && flag.until > Date.now();
}

/**
 * Whether the browser sends a request at all. One that fails before, as on a malformed URL, a scheme fetch does not
 * take, a GET with a body or a signal already aborted, never reaches the browser's network log: the SDK records it.
 */
export function reachesNetwork(url: string, method: string, hasBody: boolean, aborted: boolean): boolean {
  if (aborted) return false;
  if (hasBody && (method === 'GET' || method === 'HEAD')) return false;
  try {
    return /^(https?|data|blob):$/.test(new URL(url).protocol);
  } catch {
    return false;
  }
}
