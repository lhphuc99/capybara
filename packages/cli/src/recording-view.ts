import type { RecordingView } from '@capybara-devtools/protocol';

/** What `/view` of a recording gives, which the server keeps to its own computer. */
export async function fetchView(url: string): Promise<RecordingView> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
  if (response?.status === 403) throw new Error('Recordings open only on the computer Capybara runs on.');
  if (!response?.ok) throw new Error('The file of this recording is gone.');
  return (await response.json()) as RecordingView;
}
