import type { PerfTaskEntry, ThreadView } from '@capybara-devtools/protocol';
import type { SessionState } from './store';

/** What the page itself goes by, beside its workers. */
export const PAGE_THREAD = 'Page';

/** A worker's name as its entries are tagged; what an older server does not tell of is some worker. */
export const threadName = (threads: SessionState['threads'], id: string | undefined): string | undefined => (id === undefined ? undefined : (threads[id]?.name ?? 'worker'));

/** The names of the session's workers, each once: a page that makes one worker after another has one kind. */
export const threadNames = (threads: SessionState['threads']): string[] => [...new Set(Object.values(threads).map((thread) => thread.name))];

export const threadTitle = (thread: ThreadView | undefined): string => (thread ? `In the worker ${thread.name} (${thread.url})${thread.ended ? ', which has ended' : ''}` : 'In a worker');

/** `onSearch`, or what ran it. */
export const taskLabel = (task: Pick<PerfTaskEntry, 'handler' | 'cause'>): string => task.handler ?? `${task.cause} handler`;
