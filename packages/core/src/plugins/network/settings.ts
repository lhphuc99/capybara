import { MAX_BODY_SIZE, REDACTED } from '@capybara-devtools/protocol';
import { bridgeRecordsNetwork } from '../../bridge.js';
import type { CallSites } from '../../call-sites.js';
import { failureExplainer, type FailureExplainer } from './failure.js';
import type { Mocks } from './mock.js';
import type { Resend } from './resend.js';
import type { RequestTiming } from './timing.js';

export interface NetworkPluginOptions {
  /** Patch `fetch`. Where fetch runs on XHR (whatwg-fetch), its requests are recorded once, by the XHR patch, as fetch. */
  fetch?: boolean;
  xhr?: boolean;
  /** Record WebSocket connections and their messages. Default true. */
  websocket?: boolean;
  /** Requests and WebSockets whose URL contains one of these strings or matches one of these patterns are not recorded. */
  ignoreUrls?: Array<string | RegExp>;
  /** Request and response bodies are cut after this many characters. Default 128 KiB. */
  maxBodySize?: number;
  /** WebSocket messages are cut after this many characters. Default 16 KiB. */
  maxMessageSize?: number;
  /** Header names (case-insensitive) whose values are replaced with "[redacted]". */
  redactHeaders?: string[];
  /** How long each step of a request took, from the browser's Resource Timing, where it reports it. Default true. */
  timing?: boolean;
  /**
   * Read a body that streams (server-sent events, NDJSON) as the app reads it, by handing the app a Response of the
   * SDK's over the real body. Default true; false reads NDJSON from a copy as before, and no event stream.
   */
  streams?: boolean;
  /** Record the browser's EventSource connections and their events. Default true. */
  eventSource?: boolean;
  /** Record navigator.sendBeacon. Default true. */
  beacon?: boolean;
  /**
   * React Native: record the images <Image> fails to load, which native code fetches out of fetch's and XHR's sight,
   * from the component's error events. Default true. `'all'` records those that load too: a long list of pictures
   * then fills the history that logs and requests share.
   */
  images?: boolean | 'all';
  /** Tell where in the app's code each request, WebSocket and EventSource was made. Default true. */
  callSites?: boolean;
  /**
   * Let Capybara answer, change, delay, fail or block requests as the mock rules set in it say. Nothing is mocked until
   * someone sets a rule there. Default true, and false in a production build, where `true` turns it on.
   */
  mock?: boolean;
  /**
   * Let Capybara send a request again from the app, as it was or edited, when someone asks for it there. Default true,
   * and false in a production build, where `true` turns it on.
   */
  resend?: boolean;
}

export interface Settings {
  maxBody: number;
  streams: boolean;
  isIgnored(url: string): boolean;
  redact(headers: Record<string, string>): Record<string, string>;
  failures: FailureExplainer;
  timing?: RequestTiming;
  sites?: CallSites;
  /** Capybara's Chrome bridge records fetch and XHR now: requests that reach the network are left to it. */
  yielded(): boolean;
  mocks?: Mocks;
  resend?: Resend;
}

export function resolveSettings(options: NetworkPluginOptions): Settings {
  const patterns = options.ignoreUrls ?? [];
  const redacted = new Set((options.redactHeaders ?? []).map((name) => name.toLowerCase()));
  return {
    maxBody: options.maxBodySize ?? MAX_BODY_SIZE,
    streams: options.streams !== false,
    isIgnored: (url) =>
      patterns.some((pattern) => {
        if (typeof pattern === 'string') return url.includes(pattern);
        pattern.lastIndex = 0;
        return pattern.test(url);
      }),
    redact: (headers) => {
      if (redacted.size === 0) return headers;
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(headers)) {
        out[name] = redacted.has(name.toLowerCase()) ? REDACTED : value;
      }
      return out;
    },
    failures: failureExplainer(),
    yielded: bridgeRecordsNetwork,
  };
}
