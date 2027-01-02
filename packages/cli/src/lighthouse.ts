import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFF_GLOBAL } from '@capybara-devtools/core';
import type { LighthouseFinding, LighthouseInstall, LighthouseItem, LighthouseSummary, PerfAction, PerfRecordingPayload } from '@capybara-devtools/protocol';
import { findBrowsers, launchBrowser, type Browser } from './chrome-launch.js';
import { capybaraDataDir } from './data-dir.js';
import { debug } from './debug.js';
import { installLighthouse, isLighthouseInstalled, lighthouseDir, lighthouseInstall } from './lighthouse-install.js';
import { within } from './recorder.js';
import type { RecordingStore } from './recordings.js';

/** What makes the page the one its user is signed in to. */
export interface PageSeed {
  origin: string;
  /** As `Network.setCookies` takes them. */
  cookies: object[];
  localStorage: Array<[string, string]>;
  sessionStorage: Array<[string, string]>;
}

export interface LighthouseJob {
  folder: string;
  /** Where the browser answers, `http://127.0.0.1:<port>`. */
  browser: string;
  url: string;
  device: 'mobile' | 'desktop';
  seed?: PageSeed;
  offGlobal: string;
}

export type LighthouseReply = { lhr: LighthouseResult; html: string } | { error: string };

const MEASURE_MS = 150_000;
const PROFILE = 'capybara-lighthouse-';
const LEFT_BEHIND_MS = 60 * 60_000;
/** Listed; the report has them all. */
const MAX_FINDINGS = 40;
const MAX_ITEMS = 5;
const MAX_TEXT = 300;
/** Apps whose last result is remembered, to say what changed. */
const MAX_KNOWN = 100;

/** Lighthouse's words for these leave out what most likely is the matter. */
const FAILURES: Record<string, (url: URL) => string> = {
  CHROME_INTERSTITIAL_ERROR: (url) => `The browser could not open ${url.href}: is its server running, and its certificate one the browser knows?`,
  FAILED_DOCUMENT_REQUEST: (url) => `${url.href} did not load: is its server running?`,
};

type LighthouseAction = Extract<PerfAction, { kind: 'lighthouse' }>;

export interface LighthouseHost {
  store: RecordingStore;
  tell(sessionId: string, recording: PerfRecordingPayload): void;
  dataDir?: string;
  browsers?: () => Browser[];
  install?: typeof installLighthouse;
  /** Measures the page; a test gives what Lighthouse would. */
  measure?: (job: Omit<LighthouseJob, 'browser'>, browser: Browser, signal: AbortSignal) => Promise<LighthouseReply>;
}

/** Runs Lighthouse for whoever asks, one page at a time, and keeps its report as a recording of the session. */
export class LighthouseRunner {
  private running: { id: string; stop: AbortController; ended: Promise<void> } | undefined;
  private starting = false;
  private readonly known = new Map<string, LighthouseSummary & { at: number }>();

  constructor(private readonly host: LighthouseHost) {}

  /** Whether there is a browser to run it in. */
  available(): boolean {
    return this.browsers().length > 0;
  }

  owns(id: string): boolean {
    return this.running?.id === id;
  }

  stop(id: string): void {
    if (this.running?.id === id) this.running.stop.abort();
  }

  async close(): Promise<void> {
    this.running?.stop.abort();
    await this.running?.ended;
  }

  /** `seed` is asked for only when the page is to be measured signed in. */
  async run(sessionId: string, action: LighthouseAction, seed?: () => Promise<PageSeed>): Promise<{ id: string } | { install: LighthouseInstall }> {
    const url = addressOf(action.url);
    if (action.device !== 'mobile' && action.device !== 'desktop') throw new Error('The device is mobile or desktop');
    const [browser] = this.browsers();
    if (!browser) throw new Error('Lighthouse takes Chrome, Edge, Brave or Chromium on this computer');
    const dataDir = this.host.dataDir ?? capybaraDataDir();
    const installed = isLighthouseInstalled(dataDir);
    if (!installed && action.install !== true) return { install: lighthouseInstall(dataDir) };
    if (this.running || this.starting) throw new Error('Lighthouse is running already: one page at a time, as another would slow it down');
    this.starting = true;
    try {
      const signedIn = action.signedIn === true ? await seed?.() : undefined;
      if (action.signedIn && !signedIn) throw new Error('Only a page read through Chrome can be measured signed in');
      if (signedIn && signedIn.origin !== url.origin) throw new Error(`The sign-in is of ${signedIn.origin}, and does not go to ${url.origin}`);
      const writer = await this.host.store.create('lighthouse');
      const stop = new AbortController();
      let recording: PerfRecordingPayload = { id: writer.id, kind: 'lighthouse', state: 'recording', startedAt: Date.now(), ...(!installed && { progress: 0 }) };
      const tell = (change: Partial<PerfRecordingPayload>) => {
        recording = { ...recording, ...change };
        this.host.tell(sessionId, recording);
      };
      tell({});
      const work = async () => {
        try {
          if (!installed) {
            let told = 0;
            await (this.host.install ?? installLighthouse)({ dataDir, signal: stop.signal, onProgress: (share) => { if (share - told >= 0.1) tell({ progress: (told = share) }); } });
            tell({ progress: undefined });
          }
          const reply = await (this.host.measure ?? measure)({ folder: lighthouseDir(dataDir), url: url.href, device: action.device, ...(signedIn && { seed: signedIn }), offGlobal: OFF_GLOBAL }, browser, stop.signal);
          if ('error' in reply) throw new Error(reply.error);
          const failed = reply.lhr.runtimeError;
          if (failed?.code && failed.code !== 'NO_ERROR') throw new Error(FAILURES[failed.code]?.(url) ?? `Lighthouse could not measure the page: ${plain(failed.message ?? failed.code)}`);
          const summary = this.compared({ ...summarize(reply.lhr, action.device), ...(signedIn && { signedIn: true as const }) });
          await writer.write(reply.html);
          const { size, name } = await writer.finish(sessionId);
          tell({ state: 'done', size, file: name, duration: Date.now() - recording.startedAt, lighthouse: summary, ...(reply.lhr.runWarnings?.length && { notes: reply.lhr.runWarnings.slice(0, 5).map((one) => plain(one)) }) });
        } catch (error) {
          debug('Lighthouse failed', error);
          tell({ state: 'failed', progress: undefined, error: stop.signal.aborted ? 'Stopped' : error instanceof Error ? error.message : String(error) });
          await writer.abort();
        } finally {
          this.running = undefined;
        }
      };
      this.running = { id: writer.id, stop, ended: Promise.resolve() };
      this.running.ended = work();
      return { id: writer.id };
    } finally {
      this.starting = false;
    }
  }

  private browsers(): Browser[] {
    return (this.host.browsers ?? findBrowsers)();
  }

  /** With what the same page came to the last time, also before it was reloaded: that is how one sees what a change did. */
  private compared(summary: LighthouseSummary): LighthouseSummary {
    const { origin, pathname } = new URL(summary.url);
    const key = `${origin}${pathname} ${summary.device} ${summary.signedIn === true}`;
    const last = this.known.get(key);
    this.known.delete(key);
    this.known.set(key, { ...summary, at: Date.now() });
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
    if (!last) return summary;
    const before = <T extends { id: string }>(list: T[], id: string, of: (one: T) => number | null) => {
      const value = list.find((one) => one.id === id);
      const number = value && of(value);
      return typeof number === 'number' ? { before: number } : undefined;
    };
    return {
      ...summary,
      beforeAt: last.at,
      scores: summary.scores.map((one) => ({ ...one, ...before(last.scores, one.id, ({ score }) => score) })),
      metrics: summary.metrics.map((one) => ({ ...one, ...before(last.metrics, one.id, ({ value }) => value) })),
    };
  }
}

function addressOf(text: unknown): URL {
  try {
    const url = new URL(String(text));
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // said below
  }
  throw new Error('Lighthouse measures a page by its address, which starts with http:// or https://');
}

/** In a browser of its own with an empty profile, out of sight: nothing of the user's is opened, slowed down or cleared. */
async function measure(job: Omit<LighthouseJob, 'browser'>, browser: Browser, signal: AbortSignal): Promise<LighthouseReply> {
  await sweep();
  const profile = await mkdtemp(join(tmpdir(), PROFILE));
  let opened: ChildProcess | undefined;
  let child: ChildProcess | undefined;
  const loopback = /^https:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[^/]+\.localhost)(?::|\/|$)/i.test(job.url);
  try {
    const endpoint = await launchBrowser(browser, profile, {
      headless: true,
      args: [
        '--mute-audio',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-component-update',
        // It has no password to keep, and must not have the system ask its user for the keychain.
        '--use-mock-keychain',
        '--password-store=basic',
        // A dev server's own certificate, which the browser does not know.
        ...(loopback ? ['--ignore-certificate-errors'] : []),
      ],
      onSpawn: (one) => (opened = one),
    });
    signal.throwIfAborted();
    const script = ['./lighthouse-child.js', './lighthouse-child.mjs'].map((file) => fileURLToPath(new URL(file, import.meta.url))).find((file) => existsSync(file));
    if (!script) throw new Error('This Capybara came without what runs Lighthouse');
    const running = (child = fork(script, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [] }));
    let said = '';
    running.stderr?.on('data', (data: Buffer) => (said = (said + data.toString()).slice(-2_000)));
    return await within(
      new Promise<LighthouseReply>((done, fail) => {
        signal.addEventListener('abort', () => fail(new Error('Stopped')), { once: true });
        running.once('message', (reply) => done(reply as LighthouseReply));
        running.once('error', fail);
        running.once('exit', () => {
          debug('Lighthouse ended', said);
          fail(new Error('Lighthouse ended before it was through'));
        });
        running.send({ ...job, browser: `http://127.0.0.1:${endpoint.port}` } satisfies LighthouseJob);
      }),
      MEASURE_MS,
      `Lighthouse was not through after ${MEASURE_MS / 1_000} s`,
    );
  } finally {
    child?.kill('SIGKILL');
    await close(opened);
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((error: unknown) => debug('Could not delete a browser profile', error));
  }
}

/** Profiles a Capybara that was killed left behind. */
async function sweep(): Promise<void> {
  const names = await readdir(tmpdir()).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(PROFILE)) continue;
    const path = join(tmpdir(), name);
    const made = (await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now();
    if (Date.now() - made > LEFT_BEHIND_MS) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

async function close(browser: ChildProcess | undefined): Promise<void> {
  if (!browser?.pid) return;
  if (browser.exitCode === null && browser.signalCode === null) {
    // Capybara itself may be about to end, and waits for this.
    browser.ref();
    const gone = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill('SIGKILL');
    await within(gone, 5_000, 'The browser did not close').catch((error: unknown) => debug('Lighthouse', error));
  }
  try {
    // Its helpers, which still write to its profile; it was started as the head of a group of its own.
    if (process.platform !== 'win32') process.kill(-browser.pid, 'SIGKILL');
  } catch {
    // they went with it
  }
}

// ---------------------------------------------------------------------------
// What the report comes to
// ---------------------------------------------------------------------------

/** What is read of Lighthouse's result (LHR 13). */
export interface LighthouseResult {
  lighthouseVersion: string;
  finalDisplayedUrl?: string;
  requestedUrl?: string;
  runtimeError?: { code?: string; message?: string };
  runWarnings?: string[];
  categories: Record<string, { id: string; title: string; score: number | null; auditRefs: Array<{ id: string; weight: number; group?: string; acronym?: string }> }>;
  audits: Record<string, LighthouseAudit>;
}

interface LighthouseAudit {
  id: string;
  title: string;
  description?: string;
  score: number | null;
  scoreDisplayMode: string;
  displayValue?: string;
  numericValue?: number;
  metricSavings?: Record<string, number>;
  details?: { type?: string; items?: unknown[]; overallSavingsMs?: number; overallSavingsBytes?: number };
}

const PASSES = 0.9;

export function summarize(lhr: LighthouseResult, device: LighthouseSummary['device']): LighthouseSummary {
  const categories = Object.values(lhr.categories);
  const findings: Array<LighthouseFinding & { rank: number }> = [];
  const metrics: LighthouseSummary['metrics'] = [];
  let passed = 0;
  for (const category of categories) {
    for (const ref of category.auditRefs) {
      const audit = lhr.audits[ref.id];
      if (!audit || ref.group === 'hidden') continue;
      if (ref.group === 'metrics') {
        if (ref.weight > 0) metrics.push({ id: ref.acronym ?? audit.id, title: audit.title, text: (audit.displayValue ?? '').replace(/\u00a0/g, ' '), value: Math.round((audit.numericValue ?? 0) * 1_000) / 1_000, score: percent(audit.score) });
        continue;
      }
      // The rest say nothing of this page: not applicable, to be looked at by hand, or for information.
      if (audit.score === null || audit.scoreDisplayMode === 'informative') continue;
      if (audit.score >= PASSES) {
        passed++;
        continue;
      }
      const { details } = audit;
      const savedMs = Math.round(Math.max(details?.overallSavingsMs ?? 0, ...Object.entries(audit.metricSavings ?? {}).map(([metric, saved]) => (metric === 'CLS' ? 0 : saved))));
      const savedBytes = Math.round(details?.overallSavingsBytes ?? 0);
      const items = itemsOf(details?.items);
      findings.push({
        id: audit.id,
        category: category.id,
        title: plain(audit.title).replace(/\.$/, ''),
        description: plain(audit.description ?? ''),
        ...(audit.displayValue && { display: plain(audit.displayValue) }),
        ...(savedMs > 0 && { savedMs }),
        ...(savedBytes > 0 && { savedBytes }),
        items: items.slice(0, MAX_ITEMS),
        ...(items.length > MAX_ITEMS && { count: items.length }),
        // The milliseconds of the slowest finding pass the heaviest check of another category: they are ranked within one.
        rank: category.id === 'performance' ? savedMs * 1_000 + savedBytes / 1_024 + (1 - audit.score) : ref.weight + (1 - audit.score),
      });
    }
  }
  const order = new Map(categories.map(({ id }, index) => [id, index]));
  findings.sort((a, b) => order.get(a.category)! - order.get(b.category)! || b.rank - a.rank);
  return {
    version: lhr.lighthouseVersion,
    device,
    url: lhr.finalDisplayedUrl ?? lhr.requestedUrl ?? '',
    scores: categories.map(({ id, title, score }) => ({ id, title, score: percent(score) })),
    metrics,
    findings: findings.slice(0, MAX_FINDINGS).map(({ rank: _, ...one }) => one),
    passed,
  };
}

const percent = (score: number | null) => (score === null ? null : Math.round(score * 100));

function itemsOf(items: unknown[] | undefined): LighthouseItem[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item): LighthouseItem[] => {
    if (typeof item !== 'object' || item === null) return [];
    const one = item as Record<string, any>;
    // A list of tables, each with its own.
    if (one.type === 'table' || (one.type === 'list-section' && one.value)) return itemsOf(one.type === 'table' ? one.items : [one.value]);
    const node = one.node ?? (one.type === 'node' ? one : undefined);
    const place = [one.source, one.sourceLocation, one.location].find((given) => typeof given?.url === 'string');
    const at = place ? `${place.url}${typeof place.line === 'number' ? `:${place.line + 1}` : ''}` : undefined;
    const said = [one.description, one.message, one.label, one.name, one.issueType, one.reason, one.statistic].find((text) => typeof text === 'string' && text !== '');
    const text = node ? (node.nodeLabel && node.nodeLabel !== node.selector ? `${node.nodeLabel}` : node.selector) : (said ?? one.url ?? at);
    if (typeof text !== 'string' || text === '') return [];
    const detail = node ? (node.snippet ?? node.selector) : said !== undefined ? (one.url ?? at) : undefined;
    return [
      {
        text: cut(plain(text)),
        ...(typeof detail === 'string' && detail !== text && { detail: cut(detail) }),
        ...(one.wastedBytes > 0 && { wastedBytes: Math.round(one.wastedBytes) }),
        ...(one.wastedMs > 0 && { wastedMs: Math.round(one.wastedMs) }),
      },
    ];
  });
}

const cut = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

/** Lighthouse writes Markdown, with a link to read more at the end of each text. */
function plain(text: string): string {
  return text
    .replace(/\s*\[(?:Learn|Read|See)[^\]]*\]\([^)]*\)\.?/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\u00a0/g, ' ')
    .trim();
}
