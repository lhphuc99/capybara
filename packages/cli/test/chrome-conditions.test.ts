import { describe, expect, it, vi } from 'vitest';
import { conditionCalls, FULL_SPEED, type Conditions } from '../src/chrome-conditions.js';
import { ChromeMonitor, monitorValues } from '../src/chrome-monitor.js';

const slowed: Conditions = { cpu: 4, network: 'slow-4g', cacheDisabled: true, overlays: ['fps'] };
const methods = (type: string, next: Conditions, before?: Conditions) => conditionCalls(type, next, before).map((call) => call.method);

describe('conditions per target', () => {
  it('slows each kind of target where Chrome 158 takes it', () => {
    expect(methods('page', slowed)).toEqual([
      'Emulation.setCPUThrottlingRate',
      'Network.emulateNetworkConditionsByRule',
      'Network.overrideNetworkState',
      'Network.setCacheDisabled',
      'Overlay.setShowFPSCounter',
    ]);
    // A frame of another site runs in its own process; overlays draw over the page only.
    expect(methods('iframe', slowed)).toEqual(['Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditionsByRule', 'Network.overrideNetworkState', 'Network.setCacheDisabled']);
    // Workers take no CPU slowdown, and their navigator follows the page's.
    expect(methods('worker', slowed)).toEqual(['Network.emulateNetworkConditionsByRule', 'Network.setCacheDisabled']);
    expect(methods('shared_worker', slowed)).toEqual(['Network.emulateNetworkConditionsByRule', 'Network.setCacheDisabled']);
    // Capybara leaves a service worker's Network domain off: a rule there does nothing without it.
    expect(methods('service_worker', slowed)).toEqual(['Network.enable', 'Network.emulateNetworkConditionsByRule', 'Network.setCacheDisabled']);
    expect(methods('other', slowed)).toEqual([]);
  });

  it('sends DevTools’ numbers for a preset, one rule for every request after one leaving Capybara alone', () => {
    const [cpu, rule, state] = conditionCalls('page', { ...FULL_SPEED, cpu: 6, network: 'slow-4g' }, FULL_SPEED, { exempt: '*://*:7357/*' });
    expect(cpu!.params).toEqual({ rate: 6 });
    expect(rule!.params).toEqual({
      emulateOfflineServiceWorker: false,
      matchedNetworkConditions: [
        { urlPattern: '*://*:7357/*', latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        { urlPattern: '', latency: 562.5, downloadThroughput: 180_000, uploadThroughput: 84_375, connectionType: 'cellular4g' },
      ],
    });
    expect(state!.params).toEqual({ offline: false, latency: 562.5, downloadThroughput: 180_000, uploadThroughput: 84_375, connectionType: 'cellular4g' });
    const offline = conditionCalls('page', { ...FULL_SPEED, network: 'offline' });
    expect(offline[0]!.params).toEqual({
      emulateOfflineServiceWorker: true,
      matchedNetworkConditions: [{ urlPattern: '', latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: 'none', offline: true }],
    });
    expect(offline[1]!.params).toMatchObject({ offline: true });
  });

  it('sends only what changed, and undoes each part as it was set', () => {
    expect(conditionCalls('page', { ...slowed, cpu: 6 }, slowed)).toEqual([{ method: 'Emulation.setCPUThrottlingRate', params: { rate: 6 }, control: 'cpu' }]);
    const off = conditionCalls('page', FULL_SPEED, slowed);
    expect(off.map((call) => [call.method, call.params])).toEqual([
      ['Emulation.setCPUThrottlingRate', { rate: 1 }],
      ['Network.emulateNetworkConditionsByRule', { emulateOfflineServiceWorker: false, matchedNetworkConditions: [] }],
      // The real connection again.
      ['Network.overrideNetworkState', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
      ['Network.setCacheDisabled', { cacheDisabled: false }],
      ['Overlay.setShowFPSCounter', { show: false }],
    ]);
    expect(methods('service_worker', FULL_SPEED, slowed)).toEqual(['Network.emulateNetworkConditionsByRule', 'Network.setCacheDisabled', 'Network.disable']);
    // Still needed for the cache: the service worker's Network domain stays on.
    expect(methods('service_worker', { ...slowed, network: 'off' }, slowed)).toEqual(['Network.emulateNetworkConditionsByRule']);
    expect(conditionCalls('page', { ...FULL_SPEED, overlays: ['paint', 'layout-shifts'] }).map((call) => [call.method, call.params])).toEqual([
      ['Overlay.setShowPaintRects', { result: true }],
      ['Overlay.setShowLayoutShiftRegions', { result: true }],
    ]);
  });
});

describe('Performance monitor', () => {
  const reading = (values: Record<string, number>) => new Map(Object.entries(values));

  it('reads what DevTools’ monitor shows, rates between two readings', () => {
    const first = reading({ Timestamp: 100, TaskDuration: 1, LayoutCount: 10, RecalcStyleCount: 4, JSHeapUsedSize: 5_000_000, Nodes: 900, JSEventListeners: 12, Documents: 2, Frames: 1 });
    expect(monitorValues(first, undefined)).toEqual({ jsHeap: 5_000_000, domNodes: 900, listeners: 12, documents: 2, frames: 1 });
    const second = reading({ Timestamp: 102, TaskDuration: 1.76, LayoutCount: 16, RecalcStyleCount: 9, JSHeapUsedSize: 5_100_000, Nodes: 950, JSEventListeners: 12, Documents: 2, Frames: 1 });
    expect(monitorValues(second, first)).toEqual({ jsHeap: 5_100_000, domNodes: 950, listeners: 12, documents: 2, frames: 1, cpu: 38, layouts: 3, styles: 2.5 });
    // Counters start again with a new document: no rate from that reading.
    const after = reading({ Timestamp: 103, TaskDuration: 0.1, LayoutCount: 1, RecalcStyleCount: 1, JSHeapUsedSize: 1_000_000, Nodes: 20 });
    expect(monitorValues(after, second)).toEqual({ jsHeap: 1_000_000, domNodes: 20 });
  });

  it('reads once a second while a lease holds, the latest end of all, then turns the domain off', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const calls: string[] = [];
      const emitted: unknown[] = [];
      let tick = 0;
      const monitor = new ChromeMonitor({
        call: async <T>(method: string) => {
          calls.push(method);
          tick++;
          return (method === 'Performance.getMetrics' ? { metrics: [{ name: 'Timestamp', value: tick }, { name: 'TaskDuration', value: tick * 0.2 }, { name: 'Nodes', value: 10 }] } : {}) as T;
        },
        emit: (payload) => emitted.push(payload),
      });
      expect(monitor.lease(5_000)).toBe(1_005_000);
      // A second viewer's shorter lease does not cut the first one's.
      expect(monitor.lease(2_000)).toBe(1_005_000);
      expect(calls).toEqual(['Performance.enable']);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(calls.filter((method) => method === 'Performance.getMetrics')).toHaveLength(3);
      expect(emitted.at(-1)).toMatchObject({ source: 'chrome', samples: [{ values: { domNodes: 10, cpu: 20 } }] });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(calls.at(-1)).toBe('Performance.disable');
      expect(monitor.watching).toBe(false);
      // Sixty seconds at most, as the SDK's.
      expect(monitor.lease(600_000)).toBe(Date.now() + 60_000);
      monitor.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
