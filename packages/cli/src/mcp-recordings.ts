import {
  formatBytes,
  RECORDING_DEFAULT_SECONDS,
  RECORDING_MAX_SECONDS,
  RECORDING_NAMES,
  topFunctions,
  WORK_GROUPS,
  nativeApp,
  type HeapAnswer,
  type HeapClass,
  type HeapGrowthRow,
  type HeapPath,
  type LighthouseInstall,
  type LighthouseSummary,
  type PerfRecordingEntry,
  type PerfRecordingPayload,
  type PerfSlice,
  type ProfileFunction,
  type RecordedFunction,
  type SessionMeta,
  type SourcePosition,
  type WorkTimes,
} from '@capybara-devtools/protocol';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ViewerConnection } from './mcp-connection.js';
import type { Redactor } from './mcp-redact.js';
import { clock, duration, sessionHeader } from './mcp-text.js';

const MAX_LISTED = 20;
const WORK_NAMES: Record<keyof WorkTimes, string> = { script: 'JavaScript', style: 'style', layout: 'layout', paint: 'paint', gc: 'garbage collection', other: 'other' };

const workText = (work: WorkTimes) => WORK_GROUPS.filter((group) => (work[group] ?? 0) >= 0.5).map((group) => `${WORK_NAMES[group]} ${duration(work[group]!)}`).join(', ') || 'nothing';
const placeOf = (at: SourcePosition | undefined) => (at ? ` at ${at.file}:${at.line}` : '');
const functionText = (one: RecordedFunction) => `${one.name} ${duration(one.self)}${placeOf(one.at) || (one.kind === 'package' && one.package !== one.name ? ` (${one.package ?? 'a package'})` : one.kind === 'browser' ? (one.line === undefined ? ' (native code)' : ' (code without a file)') : '')}`;

/** One recording: what it came to, and how to look further into it. */
export function recordingText(recording: PerfRecordingPayload, redact: Redactor, url: string): string[] {
  const name = RECORDING_NAMES[recording.kind];
  const head = `${name} ${recording.id}  ${clock(recording.startedAt)}${recording.duration !== undefined && recording.kind !== 'heap' ? `  ${duration(recording.duration)}` : ''}${recording.reload ? '  from a reload' : ''}${recording.conditions ? `  at ${recording.conditions}` : ''}`;
  if (recording.state === 'failed') return [`${head}  failed: ${recording.error ?? 'no reason given'}`];
  if (recording.state !== 'done') return [`${head}  still ${recording.state === 'saving' ? 'being saved' : 'recording'}`];
  const lines = [head];
  const { trace, cpu, heap, coverage, lighthouse } = recording;
  if (lighthouse) lines.push(...lighthouseLines(lighthouse, redact));
  if (trace) {
    lines.push(`  Main thread: ${workText(trace.work)}; ${trace.layouts} layouts, ${trace.styles} style updates, ${trace.gc.count} garbage collections.`);
    if (trace.longTasks === 0) lines.push('  No task of 50 ms or more.');
    else {
      lines.push(`  ${trace.longTasks === 1 ? '1 task' : `${trace.longTasks} tasks`} of 50 ms or more${trace.longTasks > trace.tasks.length ? `; the ${trace.tasks.length} longest` : ''}:`);
      for (const task of trace.tasks) lines.push(`  - at ${duration(task.start)}: ${duration(task.duration)} (${workText(task.work)})${task.top ? `, most in ${functionText(task.top)}` : ''}`);
    }
  }
  const functions = (trace ?? cpu)?.functions ?? [];
  if (functions.length > 0) lines.push(`  Functions by their own time: ${functions.map(functionText).join(', ')}.`);
  if (heap) lines.push(`  ${formatBytes(heap.used)} of objects, ${heap.nodes.toLocaleString('en-US')} of them. get_heap_summary with recording ${recording.id} lists them by class.`);
  if (coverage) {
    for (const kind of ['js', 'css'] as const) {
      const { total, used } = coverage[kind];
      if (total > 0) lines.push(`  ${kind === 'js' ? 'JavaScript' : 'CSS'}: ${formatBytes(total - used)} of ${formatBytes(total)} was not used (${Math.round(((total - used) / total) * 100)}%).`);
    }
    lines.push('  Most unused, by source file (sizes as served, not compressed):');
    for (const file of coverage.files) lines.push(`  - ${redact.url(file.file)}${file.package ? ` (${file.package})` : ''}: ${formatBytes(file.total - file.used)} of ${formatBytes(file.total)}`);
    if (coverage.count > coverage.files.length) lines.push(`  and ${coverage.count - coverage.files.length} more files.`);
  }
  if (recording.truncated) lines.push('  It stopped early, at the largest size kept.');
  for (const note of recording.notes ?? []) lines.push(`  ${note}`);
  lines.push(recording.gone ? '  Its file was deleted to make room for newer ones.' : `  The file, while Capybara runs and on its computer only: ${url}`);
  return lines;
}

function lighthouseLines({ version, device, url, signedIn, scores, metrics, findings, passed, beforeAt }: LighthouseSummary, redact: Redactor): string[] {
  const change = (now: number | null, before: number | undefined) => (now === null || before === undefined || now === before ? '' : ` (was ${before})`);
  const lines = [
    `  Lighthouse ${version} on ${redact.url(url)}, as on ${device === 'mobile' ? 'a mid-range phone on slow 4G' : 'a desktop computer'}, ${signedIn ? 'signed in as the page it was asked from' : 'on a first visit'}${beforeAt === undefined ? '' : `; compared with ${clock(beforeAt)}`}.`,
    `  Scores of 100: ${scores.map(({ title, score, before }) => `${title} ${score ?? 'none'}${change(score, before)}`).join(', ')}.`,
    `  ${metrics.map(({ id, text, value, before }) => `${id} ${text}${before !== undefined && Math.abs(value - before) >= (id === 'CLS' ? 0.01 : 50) ? ` (was ${id === 'CLS' ? before.toFixed(2) : duration(before)})` : ''}`).join(', ')}.`,
  ];
  for (const { id, title } of scores) {
    const own = findings.filter((one) => one.category === id);
    if (own.length === 0) continue;
    lines.push(`  ${title}, to fix:`);
    for (const one of own) {
      const saved = [one.savedMs && duration(one.savedMs), one.savedBytes && formatBytes(one.savedBytes)].filter(Boolean).join(', ');
      lines.push(`  - ${one.title}${saved ? `, saves ${saved}` : one.display ? `: ${one.display}` : ''}`);
      for (const item of one.items.slice(0, 3)) {
        const wasted = [item.wastedMs && duration(item.wastedMs), item.wastedBytes && formatBytes(item.wastedBytes)].filter(Boolean).join(', ');
        lines.push(`      ${redact.url(item.text)}${item.detail ? `  ${redact.url(item.detail)}` : ''}${wasted ? `  (${wasted})` : ''}`);
      }
      const more = (one.count ?? one.items.length) - Math.min(one.items.length, 3);
      if (more > 0) lines.push(`      and ${more} more`);
    }
  }
  lines.push(`  ${passed} checks passed.`);
  return lines;
}

/** Section `recordings` of get_performance: the list, or the functions of one in a span of it. */
export async function recordingsText(
  slice: PerfSlice,
  redact: Redactor,
  connection: ViewerConnection,
  sessionId: string,
  { recording: id, from, to }: { recording?: string; from?: number; to?: number },
): Promise<string[]> {
  if (id === undefined) {
    if (slice.recordings.length === 0) return ['Nothing is recorded yet. record_performance records a trace, a CPU profile, coverage or a heap snapshot of a page read through Chrome, a CPU profile or a heap snapshot of a React Native app run from Metro, and a CPU profile of a Flutter app started with flutter run.'];
    return [...slice.recordings].slice(-MAX_LISTED).flatMap((one) => recordingText(one, redact, connection.recordingUrl(one.id)));
  }
  const recording = pick(slice.recordings, id);
  const lines = recordingText(recording, redact, connection.recordingUrl(recording.id));
  if ((recording.kind !== 'trace' && recording.kind !== 'cpu') || recording.state !== 'done') return lines;
  const { profile } = await connection.recordingView(recording.id);
  if (!profile) return [...lines, '  No JavaScript ran while it was recorded.'];
  const range = { from: profile.start + (from ?? 0), to: profile.start + (to ?? Number.POSITIVE_INFINITY) };
  const rows = topFunctions(profile, { ...range, limit: 60, packages: false }).filter((row) => row.kind === 'app' && row.url && row.line !== undefined);
  const found = await connection.locate(sessionId, rows.map((row) => ({ url: row.url!, line: row.line!, column: row.column ?? 1 }))).catch(() => []);
  const located = new Map(rows.map((row, index) => [`${row.url} ${row.line}:${row.column ?? 1}`, found[index] ?? null]));
  const placeFor = (place: { url?: string; line?: number; column?: number }) => located.get(`${place.url} ${place.line}:${place.column ?? 1}`);
  const functions = topFunctions(profile, { ...range, limit: 20, located: (place) => placeFor(place) });
  const line = (row: ProfileFunction) => `  - ${row.name}: ${duration(row.self)} of its own, ${duration(row.total)} with what it called${row.kind === 'app' ? placeOf(placeFor(row) ?? undefined) : ''}`;
  return [...lines, `  Functions${from !== undefined || to !== undefined ? ` from ${duration(from ?? 0)} to ${to === undefined ? 'its end' : duration(to)} of the recording` : ''}, by their own time:`, ...functions.map(line)];
}

function pick(recordings: readonly PerfRecordingEntry[], id: string): PerfRecordingEntry {
  const found = recordings.find((one) => one.id === id) ?? recordings.find((one) => one.id.startsWith(id));
  if (found) return found;
  throw new Error(`This session has no recording ${id}. get_performance with section recordings lists them.`);
}

const classLine = (row: HeapClass) => `- ${row.name}: ${row.count.toLocaleString('en-US')} objects, ${formatBytes(row.self)}${row.detached ? `, ${row.detached.toLocaleString('en-US')} of them elements in no page` : ''}`;
const growthLine = (row: HeapGrowthRow) => `- ${row.name}: ${row.added.toLocaleString('en-US')} new objects, ${row.before.count.toLocaleString('en-US')} → ${row.count.toLocaleString('en-US')}, ${formatBytes(row.before.self)} → ${formatBytes(row.self)}`;
const pathText = (path: HeapPath, redact: Redactor) =>
  `- ${redact.text(path.steps.map((step, index) => `${index > 0 ? (step.via === undefined ? ' … ' : ` → ${/^\[/.test(step.via) ? '' : '.'}${step.via} `) : ''}${step.name}`).join(''))}${path.same ? ` (and ${path.same} more the same way)` : ''}`;

export function heapText(answer: HeapAnswer, redact: Redactor, { limit = 25, search }: { limit?: number; search?: (name: string) => boolean } = {}): string[] {
  const own = <T extends HeapClass>(rows: T[]) => rows.filter((row) => (search ? search(row.name) : !row.engine));
  if ('paths' in answer) return answer.paths.length === 0 ? ['Nothing of that class is there, or nothing new since the other snapshot.'] : ['The shortest way from the global object to its newest objects; cutting it anywhere lets them go:', ...answer.paths.map((path) => pathText(path, redact))];
  if ('growth' in answer) {
    const rows = own(answer.growth.rows);
    return [`The heap went from ${formatBytes(answer.growth.sizeBefore)} to ${formatBytes(answer.growth.size)}. What grew, the most first:`, ...rows.slice(0, limit).map(growthLine), ...(rows.length === 0 ? ['- nothing of its own code'] : []), 'holders names what keeps the objects of one class there.'];
  }
  const rows = own(answer.overview.classes);
  return [
    `${formatBytes(answer.overview.size)} in all${answer.overview.detached > 0 ? `; ${answer.overview.detached.toLocaleString('en-US')} elements are kept that are in no page` : ''}. By the size of the objects themselves, without what they hold:`,
    ...rows.slice(0, limit).map(classLine),
    'To find a leak: have what is suspected done a few times, take another snapshot, and pass this one as compare_with.',
  ];
}

export interface RecordingToolContext {
  connection: ViewerConnection;
  redact: Redactor;
  run: (produce: () => Promise<string>) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
  /** The session asked for, or the only one. */
  pick(id: string | undefined): Promise<SessionMeta>;
  recordings(sessionId: string): Promise<readonly PerfRecordingEntry[]>;
}

const session = z.string().optional().describe('Session id from list_sessions. Default: the connected app, when there is one.');

export function registerHeapTool(server: McpServer, { connection, redact, run, pick: pickSession, recordings }: RecordingToolContext): void {
  server.registerTool(
    'get_heap_summary',
    {
      title: 'Read a heap snapshot',
      description:
        'Reads a heap snapshot record_performance took of a page or a React Native app: its objects by class with their number and size. With compare_with, an earlier snapshot of the same page load, what grew and how many objects are new, which is how a leak shows. With holders, the name of a class, what keeps its newest objects there: the chain of properties from the page’s window down. Never tells the content of strings.',
      inputSchema: {
        session,
        recording: z.string().optional().describe('The snapshot, by its id. Default: the newest.'),
        compare_with: z.string().optional().describe('An earlier snapshot of the same page load, by its id.'),
        holders: z.string().optional().describe('A class as the lists name it, e.g. CartItem or <li>.'),
        search: z.string().optional().describe('Only classes whose name has this text, the engine’s own included.'),
        limit: z.number().int().min(1).max(200).optional().describe('At most this many classes. Default 25.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await pickSession(args.session);
        const heaps = (await recordings(meta.info.id)).filter((one) => one.kind === 'heap' && one.state === 'done' && !one.gone);
        if (heaps.length === 0) throw new Error(`${sessionHeader(meta)} has no heap snapshot. record_performance with what: heap takes one.`);
        const chosen = args.recording === undefined ? heaps.at(-1)! : pick(heaps, args.recording);
        const before = args.compare_with === undefined ? undefined : pick(heaps, args.compare_with);
        const answer = await connection.readHeap(meta.info.id, { id: chosen.id, ...(before && { before: before.id }), ...(args.holders !== undefined && { holders: args.holders }) });
        const { search } = args;
        return [
          `${sessionHeader(meta)}: heap snapshot ${chosen.id} of ${clock(chosen.startedAt)}${before ? `, compared with ${before.id} of ${clock(before.startedAt)}` : ''}${args.holders ? `, what holds ${args.holders}` : ''}.`,
          ...heapText(answer, redact, { limit: args.limit, ...(search !== undefined && { search: (name) => name.toLowerCase().includes(search.toLowerCase()) }) }),
        ].join('\n');
      }),
  );
}

export function registerRecordTool(server: McpServer, { connection, redact, run, pick: pickSession }: RecordingToolContext): void {
  server.registerTool(
    'record_performance',
    {
      title: 'Record a page or an app',
      description:
        'Records a page read through Chrome, waits until it is over, and sums it up with functions and files of the app’s source. what: trace (the default) is all the main thread does, with the long tasks and the function behind each; cpu, which functions run; coverage, how much of each script and style sheet is used; heap, a snapshot of every object, for get_heap_summary. Use reload to record a page load. A React Native app run from Metro records cpu (the default there) or heap, a Flutter app started with flutter run cpu. Anything else has to be done in the page or app while it records: by the user, or by a tool that can press in it. It records the page and changes nothing in it, though a heap snapshot holds the page still for a moment.',
      inputSchema: {
        session,
        what: z.enum(['trace', 'cpu', 'coverage', 'heap']).optional().describe('What to record. Default trace, and cpu for an app.'),
        seconds: z.number().min(1).max(RECORDING_MAX_SECONDS).optional().describe(`For how long; ${RECORDING_DEFAULT_SECONDS} by default. Not for heap.`),
        reload: z.boolean().optional().describe('Reload the page as the recording begins, to have its load in it. The page comes back as a new session.'),
        confirm: z.boolean().optional().describe('Take a snapshot of a heap over 300 MB, which holds the page still for seconds and makes a file of about 1 GB. Ask the user first.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const meta = await pickSession(args.session);
        if (!meta.connected) throw new Error(`${sessionHeader(meta)} is not connected, so it cannot be recorded.`);
        const app = nativeApp(meta.info);
        const what = args.what ?? (app ? 'cpu' : 'trace');
        if (app && (what === 'trace' || what === 'coverage' || (app === 'flutter' && what === 'heap'))) throw new Error(`${sessionHeader(meta)} is an app: it records ${app === 'flutter' ? 'cpu' : 'cpu or heap'}.`);
        const seconds = args.seconds ?? RECORDING_DEFAULT_SECONDS;
        const answer = await connection
          .record(meta.info.id, { kind: 'record', what, ...(what !== 'heap' && { seconds, ...(!app && { reload: args.reload === true }) }), ...(args.confirm && { confirm: true }) }, (what === 'heap' ? 180 : seconds + 90) * 1_000)
          .catch((error: unknown) => {
            if (app && /neither slow this app down/.test(String(error))) {
              throw new Error(`${sessionHeader(meta)} cannot be recorded: that takes ${app === 'flutter' ? 'the app to run with flutter run' : 'Metro, with a development build opened from it'}, on the computer Capybara runs on.`);
            }
            if (/(?:cannot|neither) slow this app down/.test(String(error))) throw new Error(`${sessionHeader(meta)} is not read through Chrome, which recording takes. Open the page in Capybara's Chrome: capybara --chrome <url>, or Open in Chrome in the UI.`);
            throw error;
          });
        if ('heap' in answer) return `The ${app ? 'app' : 'page'} holds ${formatBytes(answer.heap)}: a snapshot of that holds it still for seconds and makes a file about three times as large. Ask the user, then pass confirm: true.`;
        const { recording, sessionId } = answer;
        const lines = recordingText(recording, redact, connection.recordingUrl(recording.id));
        return [`Recorded ${sessionHeader(meta)}${sessionId === meta.info.id ? '' : `, which came back as session ${sessionId}`}.`, ...lines].join('\n');
      }),
  );
}

/** The first run gets Lighthouse from npm, which can be slow. */
const LIGHTHOUSE_MS = 5 * 60_000;

export function registerLighthouseTool(server: McpServer, { connection, redact, run, pick: pickSession }: RecordingToolContext): void {
  server.registerTool(
    'run_lighthouse',
    {
      title: 'Run Lighthouse on a page',
      description:
        'Has Lighthouse load the page of a web session in a browser of its own, out of sight, and score its performance, accessibility, best practices and SEO, with what to fix and what that would save: about ten seconds. Run again on the same page, it says what each score was before, so take one before a change and one after. Use it on a production build for the performance score: a dev server sends far more code. For why a real interaction or page load was slow, get_performance knows more. The first time, Lighthouse has to be downloaded: the answer says how much, and it is fetched only with install.',
      inputSchema: {
        session,
        url: z.string().optional().describe('The address to measure. Default: the page the session is on.'),
        device: z.enum(['mobile', 'desktop']).optional().describe('As on a mid-range phone on slow 4G (mobile, the default) or on a desktop computer.'),
        signed_in: z.boolean().optional().describe('With a copy of the cookies and storage of the page, which has to be read through Chrome: for a page behind a sign-in.'),
        install: z.boolean().optional().describe('Download Lighthouse from npm when it is not on this computer. Only once the user agreed.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const meta = await pickSession(args.session);
        if (meta.info.platform !== 'web') throw new Error(`${sessionHeader(meta)} is no web page, which is what Lighthouse measures.`);
        const url = args.url === undefined ? meta.info.url : new URL(args.url, meta.info.url).href;
        if (!url) throw new Error('Give the url of the page to measure.');
        const answer = await connection.record<{ install: LighthouseInstall }>(
          meta.info.id,
          { kind: 'lighthouse', url, device: args.device ?? 'mobile', ...(args.signed_in && { signedIn: true }), ...(args.install && { install: true }) },
          LIGHTHOUSE_MS,
        );
        if ('install' in answer) {
          const { version, packages, download, disk, folder } = answer.install;
          return `Lighthouse ${version} is not on this computer. Getting it downloads ${packages} packages from npm, ${formatBytes(download)}, into ${folder} (${formatBytes(disk)}); each is checked against the one Capybara was released with, and runs nothing as it is installed. Ask the user, then pass install: true.`;
        }
        const { recording } = answer;
        return [`Measured for ${sessionHeader(meta)}.`, ...recordingText(recording, redact, `${connection.recordingUrl(recording.id)}/report`)].join('\n');
      }),
  );
}
