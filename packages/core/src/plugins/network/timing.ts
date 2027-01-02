import type { NetworkTimingPayload } from '@capybara-devtools/protocol';
import type { PluginContext } from '../../client.js';
import { now } from '../../utils.js';

export interface RequestTiming {
  /** Waits for the browser's Resource Timing entry of a request the plugin recorded, and reports its steps. */
  track(id: string, url: string, start: number): void;
  stop(): void;
}

/** The entry comes once the whole body is in, which for a slow download can take a while. */
const WAIT_MS = 60_000;
const MAX_TRACKED = 500;
/** The browser's clock for the entry and `now()` for the call can differ by a rounding step. */
const SLACK_MS = 1;

/** Undefined where the runtime reports no resource entries (React Native before 0.84, old browsers). */
export function requestTiming(ctx: PluginContext): RequestTiming | undefined {
  const Observer = (globalThis as { PerformanceObserver?: any }).PerformanceObserver;
  if (typeof Observer !== 'function' || !Observer.supportedEntryTypes?.includes('resource')) return undefined;
  const tracked: Array<{ id: string; url: string; start: number }> = [];
  let observer: { observe(options: object): void; disconnect(): void } | undefined;
  try {
    observer = new Observer((list: { getEntries(): any[] }) => {
      for (const entry of list.getEntries()) {
        // React Native times nothing but requests, and does not say so.
        if (entry.initiatorType !== undefined && entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') continue;
        // The latest request to the URL that began before the browser did.
        let index = -1;
        for (let i = tracked.length - 1; i >= 0; i--) {
          const request = tracked[i]!;
          if (request.url === entry.name && request.start <= entry.startTime + SLACK_MS) {
            index = i;
            break;
          }
        }
        if (index < 0) continue;
        const [request] = tracked.splice(index, 1);
        try {
          ctx.emit('network.timing', timingOf(request!.id, entry));
        } catch {
          // never surface SDK failures to the app
        }
      }
    });
    // Not buffered: only requests recorded from now on are matched.
    observer?.observe({ type: 'resource' });
  } catch {
    return undefined;
  }
  return {
    track(id, url, start) {
      const cutoff = now() - WAIT_MS;
      while (tracked.length > 0 && (tracked.length >= MAX_TRACKED || tracked[0]!.start < cutoff)) tracked.shift();
      tracked.push({ id, url, start });
    },
    stop() {
      observer?.disconnect();
      tracked.length = 0;
    },
  };
}

function timingOf(id: string, entry: any): NetworkTimingPayload {
  const round = (value: number) => Math.round(value * 10) / 10;
  // React Native gives its entries no duration.
  const total = round(entry.duration || Math.max(0, entry.responseEnd - entry.startTime) || 0);
  // Another origin's request without Timing-Allow-Origin: every step reads 0.
  if (!(entry.requestStart > 0)) return { id, hidden: true, total, ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }) };
  // React Native has no step for DNS, and its one for connecting lasts until the response on Android: both are in the
  // wait for it.
  const dns = typeof entry.domainLookupStart === 'number' ? entry.domainLookupEnd - entry.domainLookupStart : undefined;
  const connect = dns === undefined ? undefined : entry.connectEnd - entry.connectStart;
  // Safari starts the entry after its service worker is done with it.
  const worker = entry.workerStart > 0 ? Math.max(0, entry.fetchStart - Math.max(entry.workerStart, entry.startTime)) : undefined;
  return {
    id,
    queued: round(Math.max(0, entry.requestStart - entry.startTime - (dns ?? 0) - (connect ?? 0) - (worker ?? 0))),
    ...(dns !== undefined && { dns: round(dns) }),
    ...(connect !== undefined && { connect: round(connect) }),
    ...(entry.secureConnectionStart > 0 && { tls: round(entry.connectEnd - entry.secureConnectionStart) }),
    waiting: round(entry.responseStart - entry.requestStart),
    download: round(entry.responseEnd - entry.responseStart),
    total,
    ...(entry.nextHopProtocol && { protocol: entry.nextHopProtocol }),
    ...(((entry.transferSize === 0 && entry.decodedBodySize > 0) || entry.deliveryType === 'cache') && { cached: true }),
    ...(worker !== undefined && { worker: round(worker) }),
  };
}
