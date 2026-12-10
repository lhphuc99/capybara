import {
  formatBytes,
  preview,
  valueText,
  type StorageAdapterInfo,
  type StorageEntries,
  type StorageEntry,
} from '@capybara-devtools/protocol';
import { HIDDEN, isUnset, SECRET_NAME, type Redactor } from './mcp-redact.js';
import { parseJson, searchMatcher, truncate } from './mcp-text.js';

export function adapterLine(adapter: StorageAdapterInfo, keys: number | undefined): string {
  const notes = [
    keys === undefined ? undefined : `${keys} ${keys === 1 ? 'key' : 'keys'}`,
    adapter.readOnly ? (adapter.removable ? `read-only, but remove_storage ${adapter.removeAction ? `${adapter.removeAction.label.toLowerCase()}s` : 'removes'} one` : 'read-only') : undefined,
    adapter.canAdd === false && !adapter.readOnly ? 'values can be set, no key added' : undefined,
    adapter.secret ? 'secret values' : undefined,
    adapter.note,
  ].filter(Boolean);
  return `- ${adapter.id}: ${adapter.group ? `${adapter.group} › ` : ''}${adapter.label}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`;
}

/** `secret` is the store's own flag, as for a keychain: every value is hidden, whatever its key. */
export function storageValueText(entry: StorageEntry, redact: Redactor, pretty: boolean, secret = false): string {
  const { value } = entry;
  if (value === null) return 'null';
  if (redact.enabled && (secret || entry.secret || SECRET_NAME.test(entry.keyLabel ?? entry.key)) && !isUnset(value)) return HIDDEN;
  const parsed = parseJson(value);
  if (!parsed.ok) return redact.text(value);
  // What JSON could not hold (a Date, a Map, binary data), written as a logged value is.
  if (entry.serialized) {
    const shown = redact.value(parsed.value as Parameters<Redactor['value']>[0]);
    return pretty ? valueText(shown) : preview(shown);
  }
  return JSON.stringify(redact.json(parsed.value), null, pretty ? 2 : undefined);
}

/** `1 · key n:1` where the key is typed (IndexedDB), so a later call can name it; else the key. */
function keyText(entry: StorageEntry): string {
  return entry.keyLabel !== undefined && entry.keyLabel !== entry.key ? `${entry.keyLabel} · key ${entry.key}` : entry.key;
}

function metaText(entry: StorageEntry): string {
  const meta = Object.entries(entry.meta ?? {}).filter(([, value]) => value !== '');
  return meta.length > 0 ? ` [${meta.map(([name, value]) => `${name} ${value}`).join(', ')}]` : '';
}

export function storageEntryLines(
  listing: StorageEntries,
  redact: Redactor,
  search: string | undefined,
  secret = false,
): { lines: string[]; matched: number } {
  const matcher = searchMatcher(search);
  const lines: string[] = [];
  let matched = 0;
  for (const entry of listing.entries) {
    const text = storageValueText(entry, redact, false, secret);
    if (matcher && !matcher.test(`${entry.keyLabel ?? entry.key}\n${text}`)) continue;
    matched++;
    lines.push(`- ${keyText(entry)} (${formatBytes(entry.size)})${metaText(entry)}: ${truncate(text, 300)}`);
  }
  return { lines, matched };
}

export function storageEntryText(entry: StorageEntry, redact: Redactor, secret = false): string {
  const notes = [
    entry.truncated ? '(only the beginning of this value was read)' : undefined,
    entry.serialized ? '(it holds what JSON would change, so set_storage cannot write it back)' : undefined,
  ].filter(Boolean);
  return `${keyText(entry)} (${formatBytes(entry.size)})${metaText(entry)}:\n${storageValueText(entry, redact, true, secret)}${notes.map((note) => `\n${note}`).join('')}`;
}
