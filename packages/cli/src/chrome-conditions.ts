import { PERF_NETWORK_PRESETS, type PerfControlName, type PerfNetworkPreset, type PerfOverlay } from '@capybara-devtools/protocol';

/** What a tab runs under, as Capybara set it. */
export interface Conditions {
  cpu: number;
  network: PerfNetworkPreset | 'off';
  cacheDisabled: boolean;
  overlays: PerfOverlay[];
}

export const FULL_SPEED: Conditions = { cpu: 1, network: 'off', cacheDisabled: false, overlays: [] };

export interface ConditionCall {
  method: string;
  params: object;
  /** What it does, so that a browser without it loses that control. */
  control: PerfControlName;
}

/**
 * Where each takes effect, as spike 19 found in Chrome 158: CPU in each page and each frame of another site, each in
 * its own process (never a worker); network rules and the disabled cache in every target, a service worker only with
 * its Network domain on; `navigator.connection` in pages and frames, their dedicated workers following; overlays in
 * the page only.
 */
const CPU = new Set(['page', 'iframe']);
const NETWORK = new Set(['page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
const NAVIGATOR = new Set(['page', 'iframe']);

const OVERLAYS: Record<PerfOverlay, { method: string; key: string }> = {
  paint: { method: 'Overlay.setShowPaintRects', key: 'result' },
  'layout-shifts': { method: 'Overlay.setShowLayoutShiftRegions', key: 'result' },
  fps: { method: 'Overlay.setShowFPSCounter', key: 'show' },
};

/** Commands that exist in every browser Capybara reads but may lack, asked with no parameters: one that is there refuses them. */
export const CONTROL_PROBES: Array<{ control: PerfControlName; method: string }> = [
  { control: 'cpu', method: 'Emulation.setCPUThrottlingRate' },
  { control: 'network', method: 'Network.emulateNetworkConditionsByRule' },
  { control: 'cache', method: 'Network.setCacheDisabled' },
  { control: 'overlays', method: 'Overlay.setShowFPSCounter' },
  { control: 'trace', method: 'Tracing.getCategories' },
  { control: 'profile', method: 'Profiler.setSamplingInterval' },
  { control: 'heap', method: 'HeapProfiler.getObjectByHeapObjectId' },
  { control: 'coverage', method: 'Profiler.takePreciseCoverage' },
];

/**
 * The network rule as DevTools sets it, one pattern for every request, after one that leaves `exempt` at full speed:
 * the first rule that matches wins (spike 19), so the SDK's socket to Capybara is neither slowed down nor cut off.
 */
function networkRule(network: Conditions['network'], exempt: string | undefined): object {
  if (network === 'off') return { emulateOfflineServiceWorker: false, matchedNetworkConditions: [] };
  const preset = PERF_NETWORK_PRESETS[network];
  return {
    emulateOfflineServiceWorker: preset.offline === true,
    matchedNetworkConditions: [
      ...(exempt ? [{ urlPattern: exempt, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }] : []),
      {
        urlPattern: '',
        latency: preset.latency,
        downloadThroughput: preset.download,
        uploadThroughput: preset.upload,
        connectionType: preset.connectionType,
        ...(preset.offline && { offline: true }),
      },
    ],
  };
}

/** What `navigator.onLine` and `navigator.connection` say; without throttling they read the real connection again. */
function networkState(network: Conditions['network']): object {
  if (network === 'off') return { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  const preset = PERF_NETWORK_PRESETS[network];
  return { offline: preset.offline === true, latency: preset.latency, downloadThroughput: preset.download, uploadThroughput: preset.upload, connectionType: preset.connectionType };
}

/**
 * The calls that take a target of this type from `before` to `next`, in order; from full speed for one just attached.
 * `networkOn`: the target's Network domain is on already, as Capybara turns it on in every target but service workers.
 * `exempt`: a URL pattern the network conditions leave out, Capybara's own address.
 */
export function conditionCalls(
  type: string,
  next: Conditions,
  before: Conditions = FULL_SPEED,
  { networkOn = type !== 'service_worker', exempt }: { networkOn?: boolean; exempt?: string } = {},
): ConditionCall[] {
  const calls: ConditionCall[] = [];
  if (CPU.has(type) && next.cpu !== before.cpu) calls.push({ method: 'Emulation.setCPUThrottlingRate', params: { rate: next.cpu }, control: 'cpu' });
  if (NETWORK.has(type)) {
    // A rule or cache setting of a target whose Network domain is off does nothing (spike 07).
    const needed = (conditions: Conditions) => conditions.network !== 'off' || conditions.cacheDisabled;
    if (!networkOn && needed(next) && !needed(before)) calls.push({ method: 'Network.enable', params: {}, control: 'network' });
    if (next.network !== before.network) {
      calls.push({ method: 'Network.emulateNetworkConditionsByRule', params: networkRule(next.network, exempt), control: 'network' });
      if (NAVIGATOR.has(type)) calls.push({ method: 'Network.overrideNetworkState', params: networkState(next.network), control: 'network' });
    }
    if (next.cacheDisabled !== before.cacheDisabled) calls.push({ method: 'Network.setCacheDisabled', params: { cacheDisabled: next.cacheDisabled }, control: 'cache' });
    if (!networkOn && !needed(next) && needed(before)) calls.push({ method: 'Network.disable', params: {}, control: 'network' });
  }
  if (type === 'page') {
    for (const [overlay, { method, key }] of Object.entries(OVERLAYS) as Array<[PerfOverlay, (typeof OVERLAYS)[PerfOverlay]]>) {
      const on = next.overlays.includes(overlay);
      if (on !== before.overlays.includes(overlay)) calls.push({ method, params: { [key]: on }, control: 'overlays' });
    }
  }
  return calls;
}

export function sameConditions(a: Conditions, b: Conditions): boolean {
  return (
    a.cpu === b.cpu &&
    a.network === b.network &&
    a.cacheDisabled === b.cacheDisabled &&
    a.overlays.length === b.overlays.length &&
    a.overlays.every((overlay) => b.overlays.includes(overlay))
  );
}
