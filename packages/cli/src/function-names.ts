// A production bundle's source map often has no names, and its function names are a minifier's. The source it maps
// to still has them: the code at the place a function starts says what it is called.

const NAME = /^[A-Za-z_$][\w$]*/;
/** Words that start a statement or an expression, not a function's name. */
const KEYWORDS = new Set([
  'async', 'await', 'case', 'catch', 'class', 'const', 'delete', 'do', 'else', 'export', 'for', 'function', 'if', 'import', 'in', 'let',
  'new', 'of', 'return', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'yield',
]);
/** What may come before a method's name on its line. */
const MODIFIERS = String.raw`^\s*(?:(?:async|static|get|set|public|private|protected|override|readonly)\s+)*\*?\s*`;
const METHOD_BEFORE = new RegExp(`${MODIFIERS}$`);
const METHOD_ENDS_BEFORE = new RegExp(`${MODIFIERS}([A-Za-z_$][\\w$]*)\\s*(?:<[^>]*>)?\\s*$`);
const ASSIGNED = [
  // `const run: Handler = (…) =>`: the variable, not its type.
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?$/,
  // `run = (…) =>`, and a JSX prop `onClick={(…) =>`.
  /([A-Za-z_$][\w$]*)\s*=\s*\{?\s*(?:async\s*)?$/,
  /([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?$/,
];

/**
 * The name of the function that starts at a place in source code (1-based line, 0-based column, as source maps
 * give it), read from the code: `function slowFormat(`, `slowFormat = (…) =>`, a method. A name where it is called
 * (`? slowFormat(price) :`) is a function a minifier put into its caller: `inlined`.
 */
export function functionNameAt(source: string, line: number, column: number): { name: string; inlined?: true } | undefined {
  const text = lineOf(source, line);
  if (text === undefined || column < 0 || column > text.length) return undefined;
  const before = text.slice(0, column);
  const after = text.slice(column);
  const name = NAME.exec(after)?.[0];
  if (name && !KEYWORDS.has(name)) {
    const rest = after.slice(name.length);
    if (/(?:^|[^\w$])function\s*\*?\s*$/.test(before)) return { name };
    if (/^\s*(?::[^=]*)?[:=]\s*(?:async\b\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(rest)) return { name };
    if (!/^\s*(?:<[^>]*>)?\s*\(/.test(rest)) return undefined;
    // A method starts its line; a call ends with its arguments, or is part of an expression.
    if (METHOD_BEFORE.test(before) && !/\)\s*[;,]?\s*$/.test(rest)) return { name };
    // `items.map(` is the place of the callback passed to it: a minifier puts functions into their callers, not methods.
    if (/\.\s*$/.test(before)) return undefined;
    return { name, inlined: true };
  }
  // An arrow function or a function expression starts at its parameters or at `function`.
  const declared = /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(after) ?? /(?:^|[^\w$])function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*$/.exec(before);
  if (declared) return { name: declared[1]! };
  const method = METHOD_ENDS_BEFORE.exec(before);
  if (method && !KEYWORDS.has(method[1]!) && after.startsWith('(')) return { name: method[1]! };
  const expression = before.replace(/(?:async\s+)?function\s*\*?\s*$/, '');
  for (const pattern of ASSIGNED) {
    const found = pattern.exec(expression)?.[1];
    if (found && !KEYWORDS.has(found)) return { name: found };
  }
  return undefined;
}

/** A 1-based line of some source code, without its line break. */
export function lineOf(source: string, line: number): string | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  let start = 0;
  for (let at = 1; at < line; at++) {
    const next = source.indexOf('\n', start);
    if (next === -1) return undefined;
    start = next + 1;
  }
  const end = source.indexOf('\n', start);
  return source.slice(start, end === -1 ? undefined : end).replace(/\r$/, '');
}
