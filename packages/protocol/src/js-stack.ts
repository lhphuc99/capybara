import type { CodeSiteMappedPayload, SiteFrame } from './index.js';
import type { SiteInfo } from './session-model.js';

// Reading JS stack traces, for the UI and the MCP server: V8 and Hermes (`    at fn (where:1:2)`), JavaScriptCore and
// Firefox (`fn@where:1:2`), as the engine wrote them (script URLs) or as the server mapped them (source paths).

/**
 * A line of a JS stack. `native` is a frame of the engine's own, without a place in a script (`at next (native)`,
 * Hermes's `address at InternalBytecode.js:1:4`, `at new Promise (<anonymous>)`). `other` is not a frame: the
 * error's own first line, or a note.
 */
export type JsStackLine =
  | { kind: 'frame'; frame: SiteFrame; text: string }
  | { kind: 'native'; name?: string; text: string }
  | { kind: 'other'; text: string };

/** What the UI shows of a stack: the app's frames as they are, the rest folded by where they come from. */
export type JsStackItem = { kind: 'line'; line: JsStackLine } | { kind: 'fold'; from: string; lines: JsStackLine[] };

const AT_LINE = /^at (?:(.+?) \((.+)\)|(.+))$/;
const JSC_LINE = /^(.*?)@(.+)$/;
const PLACE = /^(.+?):(\d+):(\d+)$/;
const LINE_ONLY = /^(.+?):(\d+)$/;
/** Where a frame runs in no script of the app's: the engine's own code. */
const NATIVE = /^(?:native|<anonymous>|\[native code\]|address at .*|unknown location)$/;

/** The lines of a JS stack; undefined when none is a frame, so the text is better shown as it is. */
export function parseJsStack(text: string): JsStackLine[] | undefined {
  const lines: JsStackLine[] = [];
  let frames = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parseLine(line);
    if (parsed.kind === 'frame') frames++;
    lines.push(parsed);
  }
  return frames > 0 ? lines : undefined;
}

function parseLine(text: string): JsStackLine {
  const at = AT_LINE.exec(text);
  if (at) {
    const named = at[1] !== undefined;
    return lineOf(text, named ? at[1] : undefined, named ? at[2]! : at[3]!);
  }
  const jsc = JSC_LINE.exec(text);
  // JavaScriptCore writes the error's first line, and notes, without an @.
  if (jsc && (PLACE.test(jsc[2]!) || NATIVE.test(jsc[2]!))) return lineOf(text, jsc[1] || undefined, jsc[2]!);
  return { kind: 'other', text };
}

function lineOf(text: string, rawName: string | undefined, where: string): JsStackLine {
  // V8 writes `at async fn (…)` for a frame resumed after an await, and `at async …` for an anonymous one.
  const resumed = rawName?.startsWith('async ') || (rawName === undefined && where.startsWith('async '));
  const name = rawName?.replace(/^async /, '') || undefined;
  const place = rawName === undefined ? where.replace(/^async /, '') : where;
  if (NATIVE.test(place)) return { kind: 'native', ...(name && { name }), text };
  const full = PLACE.exec(place) ?? LINE_ONLY.exec(place);
  if (!full) return { kind: 'other', text };
  const file = full[1]!;
  const pkg = packageOf(file);
  const frame: SiteFrame = {
    ...(name && { name }),
    file,
    line: Number(full[2]),
    column: full[3] === undefined ? 0 : Number(full[3]),
    app: !pkg,
    ...(resumed && { async: true as const }),
    ...(pkg && { package: pkg }),
    ...(/^[a-z][\w+.-]*:/i.test(file) && !/^[A-Za-z]:[\\/]/.test(file) && { raw: true as const }),
  };
  return { kind: 'frame', frame, text };
}

/**
 * The npm package a file is of, from the last `node_modules` in its path: `@apollo/client`, `axios`. Vite serves the
 * packages it bundled for the dev server from `node_modules/.vite/deps/`, one script each, named after the package.
 */
export function packageOf(file: string): string | undefined {
  // Node's own modules: `node:internal/process/task_queues`.
  if (file.startsWith('node:')) return 'node';
  const path = file.replace(/[?#].*$/, '');
  const deps = /[\\/]node_modules[\\/]\.vite[\\/]deps[\\/]([^\\/]+?)\.[cm]?js$/.exec(path)?.[1];
  if (deps) return deps.startsWith('@') ? deps.replace('_', '/').replace(/_.*$/, '') : deps.replace(/_.*$/, '');
  let last: string | undefined;
  for (const found of path.matchAll(/(?:^|[\\/])node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/@.][^\\/]*)/g)) last = found[1];
  return last?.replace('\\', '/');
}

/** Runs of lines that are not the app's own become one fold each, named after the packages in them. */
export function foldStack(lines: readonly JsStackLine[]): JsStackItem[] {
  const items: JsStackItem[] = [];
  let run: JsStackLine[] = [];
  const close = () => {
    if (run.length === 0) return;
    items.push({ kind: 'fold', from: foldedFrom(run), lines: run });
    run = [];
  };
  for (const line of lines) {
    if (line.kind === 'native' || (line.kind === 'frame' && !line.frame.app)) {
      run.push(line);
      continue;
    }
    close();
    items.push({ kind: 'line', line });
  }
  close();
  return items;
}

/** `react-dom`, `axios and @tanstack/query-core`, `3 packages`, `the engine`. */
function foldedFrom(lines: readonly JsStackLine[]): string {
  const names: string[] = [];
  for (const line of lines) {
    const name = line.kind === 'frame' ? (line.frame.package ?? (line.frame.raw ? 'other scripts' : 'the app’s skipped files')) : 'the engine';
    if (!names.includes(name)) names.push(name);
  }
  if (names.length <= 2) return names.join(' and ');
  return `${names.length} packages`;
}

/** The lines of a site: its mapped frames once the server has mapped it, else the stack the SDK sent. */
export function siteLines(site: SiteInfo): JsStackLine[] {
  if (site.mapped) return site.mapped.frames.map((frame) => ({ kind: 'frame', frame, text: frameText(frame) }));
  return parseJsStack(site.stack) ?? [];
}

// Sites do not change once mapped, so their search text is built once each.
const searchTexts = new WeakMap<SiteInfo, string>();

/**
 * What a filter also looks at besides an entry's own text: the first frames of the app's own code where it was made,
 * by file, line and function, so `CartPage.tsx` or `addToCart` finds what was logged or requested from there.
 */
export function siteSearchText(site: SiteInfo | undefined): string {
  if (!site?.mapped) return '';
  let text = searchTexts.get(site);
  if (text === undefined) {
    text = site.mapped.frames
      .filter((frame) => frame.app)
      .slice(0, 3)
      .map((frame) => `${frame.file}:${frame.line} ${frame.name ?? ''}`)
      .join('\n');
    searchTexts.set(site, text);
  }
  return text;
}

/** `addToCart (src/cart/CartPage.tsx:48:7)`, as an engine would write it. */
export function frameText(frame: SiteFrame): string {
  const place = `${frame.file}:${frame.line}${frame.column ? `:${frame.column}` : ''}`;
  const name = `${frame.async ? 'async ' : ''}${frame.name ?? ''}`.trim();
  return name ? `${name} (${place})` : place;
}

/** What a log or request shows of where in the code it was made. */
export interface SiteLabel {
  /** Short: the file's name and line (`CartPage.tsx:48`), `via axios`, or a word on why there is none. */
  text: string;
  /** All of it: the function and the file's whole path, or why there is no place. */
  title: string;
  /** `src/cart/CartPage.tsx:48`, for text that has room. */
  where?: string;
  /** The frame to open in the editor: one the server mapped to a file of the app's own. */
  open?: SiteFrame;
  /** Not a place in the app's own code, or not known yet: shown faint. */
  faint?: true;
  /** The server is still mapping it. */
  pending?: true;
}

const SKIPPED: SiteLabel = {
  text: 'location skipped',
  title: 'The app logged more than 1,000 lines in a second; where the others were logged was not looked for',
  faint: true,
};
const PENDING: SiteLabel = { text: '…', title: 'Finding where in the code this was called…', faint: true, pending: true };
// A list draws the label of each row it shows, again as it scrolls; the server's mapping of a site never changes.
const labels = new WeakMap<CodeSiteMappedPayload, SiteLabel | null>();

/** The label of an entry's call site; undefined when the entry has none. `skipped`: the SDK did not look, too busy. */
export function siteLabel(site: SiteInfo | undefined, skipped?: boolean): SiteLabel | undefined {
  if (skipped) return SKIPPED;
  if (!site) return undefined;
  const mapped = site.mapped;
  if (!mapped) return PENDING;
  let label = labels.get(mapped);
  if (label === undefined) {
    label = mappedLabel(mapped) ?? null;
    labels.set(mapped, label);
  }
  return label ?? undefined;
}

function mappedLabel(mapped: CodeSiteMappedPayload): SiteLabel | undefined {
  if (mapped.at) {
    const at = mapped.at;
    const where = `${at.file}:${at.line}`;
    return { text: `${baseName(at.file)}:${at.line}`, title: `${at.name ? `${at.name} · ` : ''}${where}:${at.column}`, where, open: at };
  }
  if (mapped.via) {
    return { text: `via ${mapped.via}`, title: `No frame of the app’s own code: the call came from inside ${mapped.via}`, faint: true };
  }
  const top = mapped.frames[0];
  if (!top) return undefined;
  const where = `${shortUrl(top.file)}:${top.line}`;
  return { text: `${baseName(top.file)}:${top.line}`, title: `${where}, not mapped to a source file`, where, faint: true };
}

/** The last part of a path or URL, without its query: `CartPage.tsx`. */
export function baseName(file: string): string {
  return file.replace(/[?#].*$/, '').split(/[\\/]/).filter(Boolean).pop() ?? file;
}

/** A script URL without its origin and query, as a path of the page: `/src/App.tsx`. */
function shortUrl(file: string): string {
  return /^https?:\/\//.test(file) ? file.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '') || '/' : file;
}
