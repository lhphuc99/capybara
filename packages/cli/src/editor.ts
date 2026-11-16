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

  // Next.js says whether it found the file: 204 when it opened, 404 "Not Found" when not. Other dev servers answer
  // its path with a page of their own.
  const next = await get(`${origin}/__nextjs_launch-editor?file=${encodeURIComponent(file)}&line1=${row}&column1=${col}`, signal);
  if (next?.status === 204) return;
  // Vite answers with nothing, whether or not the file exists; a page for the path means some other dev server.
  const vite = await get(`${origin}/__open-in-editor?file=${encodeURIComponent(`${file}:${row}:${col}`)}`, signal);
  if (vite?.status === 200 && vite.text === '') return;
  if (next?.status === 404 && next.text === 'Not Found') throw new Error(`The dev server did not find ${file}`);
  if (next?.status === 500) throw new Error(`The dev server could not open ${file} in an editor`);
  throw new Error('This page has no dev server that opens files in an editor (Vite and Next.js do)');
}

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
