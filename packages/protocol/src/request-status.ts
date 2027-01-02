import { operationErrors } from './operation.js';
import type { NetworkEntry } from './session-model.js';

/** `warn`: a GraphQL or JSON-RPC answer that holds errors under a 2xx status. */
export function statusTone(entry: NetworkEntry): 'ok' | 'redirect' | 'warn' | 'error' | 'pending' {
  if (entry.oneWay) return entry.queued === false ? 'error' : 'ok';
  if (entry.initiator === 'eventsource' && entry.state !== 'failed') return entry.state === 'pending' ? 'pending' : 'ok';
  if (entry.state === 'pending' && !entry.streaming) return 'pending';
  if (entry.state === 'failed' || (entry.status ?? 0) >= 400 || entry.cut?.reason === 'failed') return 'error';
  if ((entry.status ?? 0) >= 300) return 'redirect';
  if (responseErrors(entry).length > 0) return 'warn';
  return 'ok';
}

// Entries are immutable, so each response is read once.
const errorsOf = new WeakMap<NetworkEntry, string[]>();
/** The errors a GraphQL or JSON-RPC API answered the request with. */
export function responseErrors(entry: NetworkEntry): string[] {
  if (!entry.operation || entry.state !== 'done') return [];
  let errors = errorsOf.get(entry);
  if (!errors) {
    errors = operationErrors(entry.operation, entry.responseBody);
    errorsOf.set(entry, errors);
  }
  return errors;
}
