import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { CLIENT_GLOBAL, observePerformance, type PerfCollectorKind } from '@capybara-devtools/core';

/** Called by the collector in the page with each batch it measured. */
export const PERF_BINDING = '__capybaraPerf';

const KINDS = new Set<string>([
  'perf.navigation',
  'perf.metric',
  'perf.interaction',
  'perf.shift',
  'perf.frame',
  'perf.resources',
  'perf.timing',
  'perf.page',
  'perf.presses',
]);
/** A batch is a few KB; a page sending more is not the collector. */
const MAX_REPORT = 512 * 1024;

const require = createRequire(import.meta.url);
const sources = new Map<string, string>();

/** web-vitals' build that runs as a plain script, installed with Capybara. */
export function installedWebVitals(): string {
  // The package exports no path to its IIFE build, which sits beside the build it does export.
  return join(dirname(require.resolve('web-vitals/attribution')), 'web-vitals.attribution.iife.js');
}

/**
 * Runs in a page read through Chrome, before the page's own scripts: Web Vitals and the page's performance entries,
 * as the SDK measures them, sent back through `PERF_BINDING`. Only in the top frame. It leaves no global of its own
 * but a symbol, and stops once the page turns out to run the SDK, which measures the page itself.
 */
export function collectorSource(webVitals = installedWebVitals()): string {
  const cached = sources.get(webVitals);
  if (cached) return cached;
  const vitals = readFileSync(webVitals, 'utf8').replace(/\/\/# sourceMappingURL=\S+\s*$/, '');
  const source = `(() => {
  // A frame's own load and Web Vitals are not the page's: it runs there too when it shares the page's process.
  if (globalThis.top !== globalThis) return;
  const ran = Symbol.for('capybara.perf');
  // A popup's first document is reused for the page opened in it, so this runs twice in one global there.
  if (globalThis[ran]) return;
  globalThis[ran] = true;
  const send = globalThis[${JSON.stringify(PERF_BINDING)}];
  if (typeof send !== 'function') return;
  const vitals = (() => {
${vitals}
return webVitals;
  })();
  const sdk = () => typeof globalThis.${CLIENT_GLOBAL} === 'object' && globalThis.${CLIENT_GLOBAL} !== null;
  let stop;
  const emit = (kind, payload) => {
    if (sdk()) {
      if (stop) stop();
      return;
    }
    try {
      send(JSON.stringify({ kind, payload, ts: Date.now(), mono: performance.now() }));
    } catch {}
  };
  stop = (${observePerformance.toString()})(emit, () => true, {
    threshold: 16,
    resources: true,
    ignore: [],
    devModules: true,
    vitals,
    react: true,
  });
})();`;
  sources.set(webVitals, source);
  return source;
}

/** A batch from the collector, checked: the page could call the binding with anything. */
export function parsePerfReport(payload: unknown): { kind: PerfCollectorKind; payload: Record<string, unknown>; ts?: number; mono?: number } | undefined {
  if (typeof payload !== 'string' || payload.length > MAX_REPORT) return undefined;
  try {
    const report = JSON.parse(payload) as { kind?: unknown; payload?: unknown; ts?: unknown; mono?: unknown };
    if (!report || typeof report.kind !== 'string' || !KINDS.has(report.kind)) return undefined;
    if (!report.payload || typeof report.payload !== 'object' || Array.isArray(report.payload)) return undefined;
    const { ts, mono } = report;
    const dated = typeof ts === 'number' && typeof mono === 'number' && Number.isFinite(ts) && Number.isFinite(mono);
    return { kind: report.kind as PerfCollectorKind, payload: report.payload as Record<string, unknown>, ...(dated && { ts, mono }) };
  } catch {
    return undefined;
  }
}
