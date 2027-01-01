import type { ServerResponse } from 'node:http';

/** The metric of `Server-Timing` that carries the request's id to the page, whose SDK records the answer's headers. */
export const LINK_METRIC = 'capy';

/**
 * Adds the id to the answer's `Server-Timing` as its headers go out, next to what the app puts there. Not before: a
 * framework that finds the header set leaves the app's own out, as Next.js does for a route handler.
 */
export function tagResponse(response: ServerResponse, id: string): void {
  const value = `${LINK_METRIC};desc="${id}"`;
  const original = response.writeHead;
  response.writeHead = function writeHead(this: ServerResponse, ...args: unknown[]) {
    try {
      if (!this.headersSent) addTiming(this, args, value);
    } catch {
      // the answer matters more than its tag
    }
    return (original as (...args: unknown[]) => ServerResponse).apply(this, args);
  } as ServerResponse['writeHead'];
}

function addTiming(response: ServerResponse, args: unknown[], value: string): void {
  // Headers given to writeHead itself win over those set before.
  const given = args.find((arg) => typeof arg === 'object' && arg !== null) as Record<string, unknown> | unknown[] | undefined;
  if (Array.isArray(given)) {
    // Names and values in turn, or pairs of them.
    if (Array.isArray(given[0])) given.push(['Server-Timing', value]);
    else given.push('Server-Timing', value);
    return;
  }
  const name = given && Object.keys(given).find((key) => key.toLowerCase() === 'server-timing');
  if (given && name) given[name] = [given[name], value].flat().join(', ');
  else response.appendHeader('Server-Timing', value);
}
