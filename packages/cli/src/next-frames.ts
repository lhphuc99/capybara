import { reachable, type MappedPlace } from './source-maps.js';
import type { Frame } from './stack-frames.js';

const NEXT_FRAMES = '/__nextjs_original-stack-frames';

/**
 * Next.js's webpack dev build runs modules evaluated under `webpack-internal:///` URLs, which only its dev server maps.
 * Next 16 reads 1-based `line1` and `column1`; earlier versions `lineNumber` and `column`.
 */
export async function nextPlaces(frames: Frame[], origin: string, signal: AbortSignal, isServer = false): Promise<Array<MappedPlace | null>> {
  const response = await fetch(`${reachable(origin)}${NEXT_FRAMES}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      frames: frames.map((frame) => ({
        file: frame.url,
        methodName: frame.name ?? '<unknown>',
        arguments: [],
        line1: frame.line,
        column1: frame.column,
        lineNumber: frame.line,
        column: frame.column,
      })),
      isServer,
      isEdgeServer: false,
      isAppDirectory: true,
    }),
    signal,
    redirect: 'error',
  });
  if (!response.ok) return [];
  const results = (await response.json()) as unknown;
  if (!Array.isArray(results)) return [];
  return frames.map((_, index) => {
    const result = results[index] as { status?: unknown; value?: { originalStackFrame?: Record<string, unknown> } } | undefined;
    const found = result?.status === 'fulfilled' ? result.value?.originalStackFrame : undefined;
    const file = found?.file;
    const line = found?.line1 ?? found?.lineNumber;
    const column = found?.column1 ?? found?.column;
    if (typeof file !== 'string' || file.startsWith('webpack-internal:') || typeof line !== 'number' || typeof column !== 'number') return null;
    return {
      file: file.replace(/^(?:\.\/|\[project\]\/)/, ''),
      line,
      column,
      ...(typeof found?.methodName === 'string' && found.methodName && { name: found.methodName }),
      ignored: found?.ignored === true,
    };
  });
}
