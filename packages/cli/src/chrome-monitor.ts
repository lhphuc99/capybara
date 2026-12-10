import { PERF_MAX_MONITOR_MS, type PerfSamplesPayload } from '@capybara-devtools/protocol';
import { debug } from './debug.js';

const SAMPLE_MS = 1_000;

/** What the monitor reads of a tab. */
export interface MonitorHost {
  call<T>(method: string, params?: object): Promise<T>;
  emit(payload: PerfSamplesPayload): void;
}

interface Metric {
  name: string;
  value: number;
}

/**
 * Chrome's own numbers of a page (`Performance.getMetrics`, as DevTools' Performance monitor shows them), once a
 * second while someone watches: cheap, and answered even while the page is busy (spike 07). Durations and counts add
 * up from `Performance.enable`, so rates are taken between two readings.
 */
export class ChromeMonitor {
  private until = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private previous: Map<string, number> | undefined;
  private reading = false;

  constructor(private readonly host: MonitorHost) {}

  get watching(): boolean {
    return this.timer !== undefined;
  }

  /** Watches until `ttl` ms from now, at most 60 s: viewers cannot be told apart, so the latest end of all leases wins. */
  lease(ttl: number): number {
    const ms = Math.min(Math.max(Number(ttl) || 0, 0), PERF_MAX_MONITOR_MS);
    this.until = Math.max(this.until, Date.now() + ms);
    if (!this.timer && ms > 0) {
      this.previous = undefined;
      this.host.call('Performance.enable', { timeDomain: 'timeTicks' }).catch((error: unknown) => debug('Could not start the Performance monitor', error));
      this.timer = setInterval(() => void this.sample(), SAMPLE_MS);
      this.timer.unref?.();
    }
    return this.until;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.until = 0;
    this.previous = undefined;
    this.host.call('Performance.disable').catch(() => {});
  }

  private async sample(): Promise<void> {
    if (Date.now() > this.until) {
      this.stop();
      return;
    }
    if (this.reading) return;
    this.reading = true;
    try {
      const { metrics } = await this.host.call<{ metrics?: Metric[] }>('Performance.getMetrics');
      if (!this.timer || !metrics?.length) return;
      const now = new Map(metrics.map((metric) => [metric.name, metric.value]));
      const values = monitorValues(now, this.previous);
      this.previous = now;
      this.host.emit({ source: 'chrome', samples: [{ t: Date.now(), values }] });
    } catch (error) {
      debug('Could not read the Performance monitor', error);
    } finally {
      this.reading = false;
    }
  }
}

/**
 * A reading as DevTools' Performance monitor shows it: `cpu` is the share of the main thread busy with tasks (%), and
 * `layouts` and `styles` are per second. Rates need the reading before, and are left out after counters started again.
 */
export function monitorValues(now: Map<string, number>, before: Map<string, number> | undefined): Record<string, number> {
  const values: Record<string, number> = {};
  const take = (metric: string, name: string) => {
    const value = now.get(metric);
    if (typeof value === 'number') values[name] = value;
  };
  take('JSHeapUsedSize', 'jsHeap');
  take('Nodes', 'domNodes');
  take('JSEventListeners', 'listeners');
  take('Documents', 'documents');
  take('Frames', 'frames');
  const elapsed = (now.get('Timestamp') ?? 0) - (before?.get('Timestamp') ?? Number.POSITIVE_INFINITY);
  if (!before || !(elapsed > 0)) return values;
  const rate = (metric: string) => {
    const a = now.get(metric);
    const b = before.get(metric);
    return a !== undefined && b !== undefined && a >= b ? (a - b) / elapsed : undefined;
  };
  const busy = rate('TaskDuration');
  if (busy !== undefined) values.cpu = Math.round(Math.min(1, busy) * 1000) / 10;
  const layouts = rate('LayoutCount');
  if (layouts !== undefined) values.layouts = Math.round(layouts * 10) / 10;
  const styles = rate('RecalcStyleCount');
  if (styles !== undefined) values.styles = Math.round(styles * 10) / 10;
  return values;
}
