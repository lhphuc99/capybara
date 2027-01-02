import { mapDiskPlaces } from './disk-source-maps.js';
import { nextPlaces } from './next-frames.js';
import { formatFrame, parseServerFrame, type Frame } from './stack-frames.js';

/** Where a server of this computer runs, and where it answers, when that is known. */
export interface ServerPlace {
  root: string;
  origin?: string;
}

/** Rewrites the stacks of a server's errors, in place, to point at its source files. */
export async function mapServerStacks(stacks: Array<{ stack: string }>, server: ServerPlace, signal: AbortSignal): Promise<void> {
  await Promise.all(
    stacks.map(async (error) => {
      const lines = error.stack.split('\n');
      const frames = lines.map((text, index) => parseServerFrame(text, lines, index)).filter((frame): frame is Frame => frame !== undefined);
      const evaluated = frames.filter((frame) => frame.url.startsWith('webpack-internal:'));
      const files = frames.filter((frame) => !evaluated.includes(frame));
      const [fromNext, fromDisk] = await Promise.all([
        evaluated.length > 0 && server.origin ? nextPlaces(evaluated, server.origin, signal, true).catch(() => []) : [],
        mapDiskPlaces(files, server.root),
      ]);
      for (const [found, places] of [
        [evaluated, fromNext],
        [files, fromDisk],
      ] as const) {
        found.forEach((frame, i) => {
          const place = places[i];
          // A package's frames stay as they are: their path says which it is.
          if (place && !place.package) frame.lines[frame.index] = formatFrame(frame, place.file, place.line, place.column);
        });
      }
      error.stack = lines.join('\n');
    }),
  );
}
