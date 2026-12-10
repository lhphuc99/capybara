import type { PerfConditions, PerfEnvPayload, PerfNetworkPreset } from './index.js';

export interface PerfNetworkSpec {
  label: string;
  /** Milliseconds added before each response. */
  latency: number;
  /** Bytes per second each way. */
  download: number;
  upload: number;
  /** What `navigator.connection` then says. */
  connectionType: 'cellular3g' | 'cellular4g' | 'none';
  offline?: true;
}

/** DevTools 158's presets (`SPEED_FAST_4G`, `SPEED_SLOW_4G`, `SPEED_3G`, `OFFLINE`), by its own numbers. */
export const PERF_NETWORK_PRESETS: Record<PerfNetworkPreset, PerfNetworkSpec> = {
  'fast-4g': { label: 'Fast 4G', latency: 165, download: 1_012_500, upload: 168_750, connectionType: 'cellular4g' },
  'slow-4g': { label: 'Slow 4G', latency: 562.5, download: 180_000, upload: 84_375, connectionType: 'cellular4g' },
  '3g': { label: '3G', latency: 2_000, download: 50_000, upload: 50_000, connectionType: 'cellular3g' },
  offline: { label: 'Offline', latency: 0, download: 0, upload: 0, connectionType: 'none', offline: true },
};

/** The CPU slowdowns offered: DevTools calibrates 4× and 6× to mid-range and low-end phones. */
export const PERF_CPU_RATES = [1, 2, 4, 6, 20] as const;
export const PERF_MAX_CPU_RATE = 20;

/** Why a disabled cache shows more requests than people get. */
export const PERF_CACHE_NOTE = 'With the cache disabled, each request to another origin sends its CORS preflight again every time.';

export function isPerfNetworkPreset(value: unknown): value is PerfNetworkPreset {
  return typeof value === 'string' && Object.hasOwn(PERF_NETWORK_PRESETS, value);
}

/** The parts of `conditions` that change what a page measures, as people read them; none at full speed. */
export function describeConditions(conditions: PerfConditions | undefined): string[] {
  if (!conditions) return [];
  const parts: string[] = [];
  if (typeof conditions.cpu === 'number' && conditions.cpu > 1) parts.push(`CPU ${conditions.cpu}×`);
  if (conditions.network) parts.push(isPerfNetworkPreset(conditions.network) ? PERF_NETWORK_PRESETS[conditions.network].label : conditions.network);
  if (conditions.cacheDisabled) parts.push('cache disabled');
  return parts;
}

/** E.g. `CPU 4× · Slow 4G`, and '' at full speed: two measurements compare when their labels are the same. */
export function conditionsLabel(conditions: PerfConditions | undefined): string {
  return describeConditions(conditions).join(' · ');
}

/** The conditions of a session at a moment (epoch ms): those set last before it; none before Capybara set any. */
export function conditionsAt(env: Pick<PerfEnvPayload, 'conditions' | 'earlier'> | undefined, at: number): PerfConditions | undefined {
  if (!env?.conditions) return undefined;
  let found: PerfConditions | undefined;
  for (const period of [...(env.earlier ?? []), env.conditions]) if (period.since <= at) found = period;
  return found;
}
