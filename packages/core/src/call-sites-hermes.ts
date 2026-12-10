import type { StackKeyer } from './call-sites.js';

/** What Error.prepareStackTrace is given, in V8 and Hermes. */
interface CallSiteLike {
  getFileName(): string | null | undefined;
  getLineNumber(): number | null | undefined;
  getColumnNumber(): number | null | undefined;
  getFunctionName(): string | null | undefined;
}

/**
 * Hermes reads no Error.stackTraceLimit, but calls Error.prepareStackTrace with the frames before it formats them: the
 * first frames give a key at a fraction of the cost of the whole stack (about 25 µs a log against 75 on an emulator),
 * and the text is made from the same frames, so two calls that share a key are also the same place to the server.
 */
export const hermesKeyer: StackKeyer = (skip, count) => {
  const E = Error as { prepareStackTrace?: unknown };
  const saved = E.prepareStackTrace;
  let frames: CallSiteLike[] | undefined;
  E.prepareStackTrace = (_error: unknown, sites: CallSiteLike[]) => {
    frames = sites;
    return '';
  };
  try {
    void new Error().stack;
  } finally {
    E.prepareStackTrace = saved;
  }
  // This function's own frame, then its caller's.
  const picked = Array.isArray(frames) ? frames.slice(skip + 1, skip + 1 + count) : [];
  if (picked.length === 0) return undefined;
  let key = '';
  let file: string | null | undefined;
  for (const frame of picked) {
    const name = frame.getFileName();
    key += `${name === file ? '' : name}:${frame.getLineNumber()}:${frame.getColumnNumber()};`;
    file = name;
  }
  return { key, text: () => picked.map(hermesLine).join('\n') };
};

/** A frame as Hermes itself writes it in a stack. */
function hermesLine(frame: CallSiteLike): string {
  const name = frame.getFunctionName() || 'anonymous';
  const file = frame.getFileName();
  if (!file) return `    at ${name} (native)`;
  const line = frame.getLineNumber();
  const column = frame.getColumnNumber();
  return `    at ${name} (${file}${typeof line === 'number' ? `:${line}${typeof column === 'number' ? `:${column}` : ''}` : ''})`;
}
