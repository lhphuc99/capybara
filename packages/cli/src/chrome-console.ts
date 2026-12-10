import { issueLine, type EventKind, type EventPayloads, type LogLevel } from '@capybara-devtools/protocol';
import type { CallFrame } from './cdp.js';

/** Lines of one page load told once: the browser repeats an issue for every request it touches. */
const MAX_SEEN = 1_000;

export interface ConsoleHost {
  emit<K extends EventKind>(kind: K, payload: EventPayloads[K], ts?: number): void;
  site(frames: CallFrame[] | undefined): number | undefined;
  /** The request of the page load with this URL, the latest. */
  requestFor(url: string): string | undefined;
}

interface LogEntry {
  source: string;
  level: string;
  text: string;
  category?: string;
  timestamp: number;
  url?: string;
  networkRequestId?: string;
  stackTrace?: { callFrames?: CallFrame[] };
}

const LEVELS: Record<string, LogLevel> = { verbose: 'debug', info: 'info', warning: 'warn', error: 'error' };

/**
 * What the browser itself reports of a page, which the page never sees: a request CORS blocked, a cookie it refused,
 * mixed content, a deprecated API. Each becomes a log of source `browser`, with the request it is about.
 */
export class ChromeConsole {
  private readonly seen = new Set<string>();

  constructor(private readonly host: ConsoleHost) {}

  onEvent(method: string, params: unknown): void {
    if (method === 'Log.entryAdded') this.entry((params as { entry: LogEntry }).entry);
    else if (method === 'Audits.issueAdded') this.issue((params as { issue: { code: string; details: Record<string, any>; issueId?: string } }).issue);
  }

  private entry(entry: LogEntry): void {
    // "N log entries are not shown": the browser's note of what it dropped before Capybara came.
    if (!entry || entry.timestamp === 0) return;
    // A request CORS blocked is told twice; this one says only `net::ERR_FAILED`, the other says why.
    if (entry.source === 'network' && entry.category === 'cors') return;
    const request = entry.networkRequestId ?? this.requestIn(entry.text);
    const site = this.host.site(entry.stackTrace?.callFrames);
    // A failed load names its URL beside the message, as browsers show it; other entries' URL is the page's.
    const url = entry.source === 'network' && entry.url ? entry.url : undefined;
    this.log(LEVELS[entry.level] ?? 'log', url ? [entry.text, url] : [entry.text], Math.round(entry.timestamp), { request, site });
  }

  private issue(issue: { code: string; details: Record<string, any>; issueId?: string }): void {
    const line = issueLine(issue);
    if (!line) return;
    this.log(line.level, [line.text], Date.now(), { request: line.request, issue: issue.code });
  }

  private log(level: LogLevel, args: string[], ts: number, extra: { request?: string; issue?: string; site?: number }): void {
    const key = args.join('\n');
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
    this.host.emit(
      'log',
      {
        level,
        source: 'browser',
        args,
        ...(extra.request && { request: extra.request }),
        ...(extra.issue && { issue: extra.issue }),
        ...(extra.site !== undefined && { site: extra.site }),
      },
      ts,
    );
  }

  /** The request a message names by its URL, as CORS and mixed content messages do: the last URL quoted that the page loaded. */
  private requestIn(text: string): string | undefined {
    const urls = [...text.matchAll(/'((?:https?|wss?):\/\/[^']+)'/g)].map((match) => match[1]!);
    for (let i = urls.length - 1; i >= 0; i--) {
      const id = this.host.requestFor(urls[i]!);
      if (id) return id;
    }
    return undefined;
  }
}
