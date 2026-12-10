import { isAbsolute } from 'node:path';
import { reachable } from './source-maps.js';

/**
 * Has a page's dev server open a source file in the editor. The dev server knows the project folder and which
 * editor is running; Capybara knows neither. A file is as the dev server's source maps name it: relative to the
 * project (`src/App.tsx`), or a path on this computer.
 */
export async function openInEditor(page: string, file: unknown, line: unknown, column: unknown, signal: AbortSignal): Promise<void> {
  if (typeof file !== 'string' || file.length === 0 || file.length > 1024 || /[\0\r\n]/.test(file)) throw new Error('No file given');
  // A page in an Android emulator has an origin this computer cannot ask.
  const origin = reachable(page);
  const at = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1);
  const row = at(line);
  const col = at(column);

  const next = await openWithNext(origin, file, row, col, signal);
  if (next?.status === 204) return;
  // Vite answers with nothing, whether or not the file exists; a page for the path means some other dev server.
  const vite = await get(`${origin}/__open-in-editor?file=${encodeURIComponent(`${file}:${row}:${col}`)}`, signal);
  if (vite?.status === 200 && vite.text === '') return;
  if (notFound(next)) throw new Error(`The dev server did not find ${file}`);
  if (next?.status === 500) throw new Error(`The dev server could not open ${file} in an editor`);
  throw new Error('This page has no dev server that opens files in an editor (Vite and Next.js do)');
}

/** How many folders above its app's folder Next.js on an origin found the last file, to try that first. */
const nextDepths = new Map<string, number>();
const MAX_FOLDERS_UP = 6;

/**
 * Next.js says whether it found the file: 204 when it opened, 404 "Not Found" when not; other dev servers answer its
 * path with a page of their own. It opens a relative path from the app's folder, but Turbopack names files from the
 * workspace's root (`[project]`), above the app in a monorepo: such a path is tried from each folder up. Only the
 * workspace's root holds the whole path, so no other file is opened.
 */
async function openWithNext(origin: string, file: string, line: number, column: number, signal: AbortSignal) {
  const ask = (up: number) => get(`${origin}/__nextjs_launch-editor?file=${encodeURIComponent(`${'../'.repeat(up)}${file}`)}&line1=${line}&column1=${column}`, signal);
  const known = nextDepths.get(origin) ?? 0;
  const first = await ask(known);
  if (!notFound(first) || isAbsolute(file)) return first;
  for (let up = 0; up <= MAX_FOLDERS_UP; up++) {
    if (up === known) continue;
    const answer = await ask(up);
    if (notFound(answer)) continue;
    if (answer?.status === 204) nextDepths.set(origin, up);
    return answer;
  }
  return first;
}

const notFound = (answer: { status: number; text: string } | undefined) => answer?.status === 404 && answer.text === 'Not Found';

async function get(url: string, signal: AbortSignal): Promise<{ status: number; text: string } | undefined> {
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    // Enough to tell an empty answer from a page.
    const text = (await response.text()).slice(0, 64);
    return { status: response.status, text };
  } catch {
    return undefined;
  }
}
