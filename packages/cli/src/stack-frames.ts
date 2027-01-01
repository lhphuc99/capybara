/** One line of a logged error's stack that points into a script at a URL. */
export interface Frame {
  lines: string[];
  index: number;
  /** `at` for Hermes and V8 (`    at fn (url:1:2)`), `@` for JSC, Safari and Firefox (`fn@url:1:2`). */
  style: 'at' | '@';
  indent: string;
  name: string | undefined;
  url: string;
  line: number;
  /** 1-based, as stacks print it. */
  column: number;
  /** V8's frame of an anonymous function resumed after an `await`: `    at async url:1:2`, with no name. */
  bareAsync?: true;
}

// Next.js's webpack dev build evaluates modules under `webpack-internal:///` URLs, which only its dev server maps.
const URL_PART = String.raw`((?:https?|webpack-internal):\/\/\S+?):(\d+):(\d+)`;
const AT_FRAME = new RegExp(String.raw`^(\s*)at (?:(.+?) \(|(async) )?${URL_PART}\)?$`);
const JSC_FRAME = new RegExp(String.raw`^(\s*)(.*?)@${URL_PART}$`);

const PATH_PART = String.raw`((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/]).+?|node:[\w/]+):(\d+):(\d+)`;
const AT_PATH = new RegExp(String.raw`^(\s*)at (?:(.+?) \(|(async) )?${PATH_PART}\)?$`);

/** A frame of a Node server, in a file of its computer: `    at GET (/app/.next/server/chunks/[root]__a._.js:12:3)`. */
export function parseServerFrame(text: string, lines: string[], index: number): Frame | undefined {
  const at = AT_PATH.exec(text);
  return at ? frameOf(at, lines, index) : parseFrame(text, lines, index);
}

export function parseFrame(text: string, lines: string[], index: number): Frame | undefined {
  const at = AT_FRAME.exec(text);
  if (at) return frameOf(at, lines, index);
  const jsc = JSC_FRAME.exec(text);
  if (!jsc) return undefined;
  return { lines, index, style: '@', indent: jsc[1]!, name: jsc[2] || undefined, url: jsc[3]!, line: Number(jsc[4]), column: Number(jsc[5]) };
}

function frameOf(at: RegExpExecArray, lines: string[], index: number): Frame {
  return {
    lines,
    index,
    style: 'at',
    indent: at[1]!,
    name: at[2] || at[3] || undefined,
    url: at[4]!,
    line: Number(at[5]),
    column: Number(at[6]),
    ...(at[3] && { bareAsync: true as const }),
  };
}

/** The frame pointing at `file` instead, in the style it came in. `column` is 1-based. */
export function formatFrame(frame: Frame, file: string, line: number, column: number, name = frame.name): string {
  const location = `${file}:${line}:${column}`;
  if (frame.style === '@') return `${frame.indent}${name ?? ''}@${location}`;
  if (frame.bareAsync && name === frame.name) return `${frame.indent}at async ${location}`;
  return `${frame.indent}at ${name ? `${name} (${location})` : location}`;
}
