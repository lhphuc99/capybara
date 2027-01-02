import type { CoverageFile } from '@capybara-devtools/protocol';
import { coverageBySource, type ScriptCoverage } from './coverage-bytes.js';
import { debug } from './debug.js';
import { displayPath, scriptOf } from './source-maps.js';

interface StyleSheet {
  styleSheetId: string;
  sourceURL: string;
  length: number;
  isInline?: boolean;
  ownerNode?: number;
}

export interface CoverageHost {
  call<T>(method: string, params?: object, timeout?: number): Promise<T>;
  listen(method: string, listener: (params: unknown) => void): void;
  /** The page's dev server, when it runs on this computer: its source maps tell which files a bundle is made of. */
  origin(): string | undefined;
  /** Something else needs the DOM domain on, as Chrome's overlays do. */
  keepsDom(): boolean;
}

const MAP_TIMEOUT_MS = 15_000;
const MAX_SCRIPTS = 5_000;
/** At a time: a dev server serves modules one by one. */
const AT_ONCE = 20;

/** Has Chrome note which code and which CSS rules the page uses from here on; the returned function reads them. */
export async function startCoverage(host: CoverageHost): Promise<() => Promise<CoverageFile[]>> {
  const sheets = new Map<string, StyleSheet>();
  host.listen('CSS.styleSheetAdded', (params) => {
    const { header } = params as { header: StyleSheet };
    sheets.set(header.styleSheetId, header);
  });
  host.listen('CSS.styleSheetRemoved', (params) => void sheets.delete((params as { styleSheetId: string }).styleSheetId));
  await host.call('Profiler.enable');
  await host.call('Profiler.startPreciseCoverage', { callCount: false, detailed: true, allowTriggeredUpdates: false });
  await host.call('DOM.enable');
  await host.call('CSS.enable', {}, 15_000);
  await host.call('CSS.startRuleUsageTracking');

  return async () => {
    const { result } = await host.call<{ result: ScriptCoverage[] }>('Profiler.takePreciseCoverage', {}, 30_000);
    const { ruleUsage } = await host.call<{ ruleUsage: Array<{ styleSheetId: string; startOffset: number; endOffset: number; used: boolean }> }>('CSS.stopRuleUsageTracking', {}, 30_000);
    const styles = await styleFiles(host, sheets, ruleUsage);
    for (const [method, off] of [
      ['Profiler.stopPreciseCoverage', true],
      ['Profiler.disable', true],
      ['CSS.disable', true],
      ['DOM.disable', !host.keepsDom()],
    ] as const) {
      if (off) void host.call(method).catch((error: unknown) => debug(`${method} failed`, error));
    }
    const origin = host.origin() ?? '';
    const scripts = result.filter((script) => /^https?:/.test(script.url)).slice(0, MAX_SCRIPTS);
    const files: CoverageFile[] = [...styles];
    const signal = AbortSignal.timeout(MAP_TIMEOUT_MS);
    for (let i = 0; i < scripts.length; i += AT_ONCE) {
      const batch = scripts.slice(i, i + AT_ONCE);
      const loaded = await Promise.all(batch.map((script) => (origin ? scriptOf(script.url, origin, signal) : undefined)));
      for (const [index, script] of batch.entries()) files.push(...coverageBySource(script, loaded[index], origin));
    }
    return files;
  };
}

async function styleFiles(host: CoverageHost, sheets: Map<string, StyleSheet>, usage: Array<{ styleSheetId: string; startOffset: number; endOffset: number; used: boolean }>): Promise<CoverageFile[]> {
  const used = new Map<string, number>();
  const seen = new Set<string>();
  for (const rule of usage) {
    // A rule that several media or layers repeat is told of more than once.
    const key = `${rule.styleSheetId} ${rule.startOffset}`;
    if (!rule.used || seen.has(key)) continue;
    seen.add(key);
    used.set(rule.styleSheetId, (used.get(rule.styleSheetId) ?? 0) + rule.endOffset - rule.startOffset);
  }
  return Promise.all(
    [...sheets.values()]
      .filter((sheet) => !/^(?:chrome|devtools)[\w-]*:/.test(sheet.sourceURL))
      .map(async (sheet): Promise<CoverageFile> => ({ file: await styleName(host, sheet), kind: 'css', total: sheet.length, used: Math.min(sheet.length, used.get(sheet.styleSheetId) ?? 0) })),
  );
}

/** A dev server puts a style sheet in the page as a `<style>` element, which names the file it is from. */
async function styleName(host: CoverageHost, sheet: StyleSheet): Promise<string> {
  const origin = host.origin() ?? '';
  if (sheet.ownerNode !== undefined && (sheet.isInline || !sheet.sourceURL)) {
    const attributes = await host.call<{ node: { attributes?: string[] } }>('DOM.describeNode', { backendNodeId: sheet.ownerNode }).then(
      ({ node }) => node.attributes ?? [],
      (): string[] => [],
    );
    const at = attributes.indexOf('data-vite-dev-id');
    if (at >= 0 && attributes[at + 1]) return attributes[at + 1]!;
    return '<style> in the page';
  }
  return sheet.sourceURL ? displayPath(sheet.sourceURL, origin) : '<style> made by a script';
}
