import {
  looksMinified,
  topFunctions,
  type CpuSummary,
  type PerfProfilePayload,
  type ProfileFunction,
  type ProfileLocator,
  type RecordedFunction,
  type RecordedTask,
  type ScriptPosition,
  type SourcePosition,
} from '@capybara-devtools/protocol';

export type Locate = (positions: ScriptPosition[]) => Promise<Array<SourcePosition | null>>;

const MAX_FUNCTIONS = 10;
/** Of the app's functions, those whose place is asked for: past these none takes long enough to matter. */
const MAX_LOCATED = 60;

/**
 * A profile's functions as people look for them: by the time of their own, with their place in the source files while
 * the page's dev server still serves the scripts they ran from. Also names the one behind each long task.
 */
export async function recordedFunctions(profile: PerfProfilePayload, locate: Locate, tasks: RecordedTask[] = []): Promise<{ summary: CpuSummary; tasks: RecordedTask[] }> {
  const places = new Map<string, { url: string; line: number; column: number }>();
  const ask = (rows: ProfileFunction[]) => {
    for (const row of rows) if (row.kind === 'app' && row.url && row.line !== undefined && places.size < MAX_LOCATED) places.set(keyOf(row), { url: row.url, line: row.line, column: row.column ?? 1 });
  };
  const first = topFunctions(profile, { limit: MAX_LOCATED, packages: false });
  for (const task of tasks) ask(topFunctions(profile, { from: task.start, to: task.start + task.duration, limit: 3, packages: false }));
  ask(first);
  const found = await locate([...places.values()]).catch(() => []);
  const located = new Map([...places.keys()].map((key, index) => [key, found[index] ?? null]));
  const locator: ProfileLocator = (place) => located.get(keyOf(place));
  // Whether a minifier named them, which the page itself would know.
  const named = first.filter((row) => row.kind === 'app' && row.name !== '(anonymous)');
  const production = named.length > 0 && named.filter((row) => looksMinified(row.name)).length * 2 > named.length;
  const options = { located: locator, production };
  const view = (row: ProfileFunction): RecordedFunction => {
    const at = row.kind === 'app' && row.line !== undefined ? locator({ url: row.url!, line: row.line, column: row.column ?? 1 }) : undefined;
    return {
      name: row.name,
      kind: row.kind,
      ...(row.package && { package: row.package }),
      ...(row.url && { url: row.url }),
      ...(row.line !== undefined && { line: row.line, column: row.column ?? 1 }),
      ...(at && { at }),
      self: round(row.self),
      total: round(row.total),
    };
  };
  const all = topFunctions(profile, { ...options });
  return {
    summary: {
      script: round(all.reduce((sum, row) => sum + row.self, 0)),
      samples: profile.times.length,
      interval: profile.interval,
      functions: all.slice(0, MAX_FUNCTIONS).map(view),
    },
    tasks: tasks.map((task) => {
      const [top] = topFunctions(profile, { ...options, from: task.start, to: task.start + task.duration, limit: 1 });
      return top ? { ...task, top: view(top) } : task;
    }),
  };
}

const keyOf = ({ url, line, column }: { url?: string; line?: number; column?: number }) => `${url} ${line}:${column ?? 1}`;
const round = (ms: number) => Math.round(ms * 10) / 10;
