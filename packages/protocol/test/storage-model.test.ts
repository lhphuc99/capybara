import { describe, expect, it } from 'vitest';
import { mergeAdapters, type StorageAdapterInfo } from '../src/index.js';

const store = (id: string, more: Partial<StorageAdapterInfo> = {}): StorageAdapterInfo => ({ id, label: id, readOnly: false, canClear: true, ...more });

describe('mergeAdapters', () => {
  it('puts the stores Chrome reads in place of the app’s of the same id, marked, and the others after', () => {
    const merged = mergeAdapters([store('localStorage'), store('cookies', { note: 'HttpOnly cookies are invisible' }), store('idb:["a","b"]')], [store('cookies', { valueColumn: true }), store('extra')]);
    expect(merged.map((adapter) => [adapter.id, adapter.plugin, adapter.note])).toEqual([
      ['localStorage', undefined, undefined],
      ['cookies', 'browser', undefined],
      ['idb:["a","b"]', undefined, undefined],
      ['extra', 'browser', undefined],
    ]);
    expect(mergeAdapters([store('a')], [])).toEqual([store('a')]);
  });
});
