import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { HeapGrowth, HeapOverview, HeapPath } from '@capybara-devtools/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHeapAnalyzer } from '../src/heap-analysis.js';
import { HeapFile } from '../src/heap-file.js';

// Snapshots V8 itself writes, of a small program before and after it leaks: what reads them is for V8's own format.
const PROGRAM = `
const v8 = require('node:v8');
class CartItem { constructor(i) { this.label = 'item ' + i; this.secret = 'token-' + 'abc' + i; } }
class Quiet {}
globalThis.shop = { cart: { kept: [] }, quiet: [new Quiet(), new Quiet()], held: new WeakMap() };
const key = {};
globalThis.shop.key = key;
globalThis.shop.held.set(key, new (class OnlyByKey {})());
v8.writeHeapSnapshot(process.argv[2]);
for (let i = 0; i < 500; i++) globalThis.shop.cart.kept.push(new CartItem(i));
v8.writeHeapSnapshot(process.argv[3]);
`;
let dir: string;
let before: string;
let after: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'capybara-heap-'));
  const files = [join(dir, 'a.heapsnapshot'), join(dir, 'b.heapsnapshot')];
  writeFileSync(join(dir, 'leak.cjs'), PROGRAM);
  execFileSync(process.execPath, [join(dir, 'leak.cjs'), ...files]);
  for (const file of files) writeFileSync(`${file}.gz`, gzipSync(readFileSync(file), { level: 1 }));
  [before, after] = files.map((file) => `${file}.gz`) as [string, string];
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('HeapFile', () => {
  it('reads what JSON.parse does', async () => {
    const heap = await HeapFile.read(after);
    const parsed = JSON.parse(readFileSync(after.replace('.gz', ''), 'utf8'));
    expect([heap.nodes.length, heap.edges.length, heap.strings.length]).toEqual([parsed.nodes.length, parsed.edges.length, parsed.strings.length]);
    expect(Buffer.from(heap.nodes.buffer).equals(Buffer.from(Uint32Array.from(parsed.nodes).buffer))).toBe(true);
    expect(Buffer.from(heap.edges.buffer).equals(Buffer.from(Uint32Array.from(parsed.edges).buffer))).toBe(true);
    // Long ones are content, and only begin the same: 240 bytes of them, as few as 40 characters where each is escaped.
    expect(heap.strings.every((text, index) => (parsed.strings[index].length < 40 ? text === parsed.strings[index] : parsed.strings[index].startsWith(text.slice(0, 39))))).toBe(true);
    expect(heap.firstEdge.at(-1)).toBe(parsed.snapshot.edge_count);
  }, 30_000);

  it('says when a file is cut short', async () => {
    const cut = join(dir, 'cut.gz');
    writeFileSync(cut, gzipSync(readFileSync(after.replace('.gz', '')).subarray(0, 200_000)));
    await expect(HeapFile.read(cut)).rejects.toThrow('not whole');
  });
});

describe('the analysis of heap snapshots', () => {
  const analyzer = createHeapAnalyzer();

  it('lists objects by class, never a string by its text', async () => {
    const { overview } = (await analyzer.read(after)) as { overview: HeapOverview };
    expect(overview.classes.find((row) => row.name === 'CartItem')).toMatchObject({ count: 500 });
    expect(overview.classes.find((row) => row.name === '(string)')!.count).toBeGreaterThan(1_000);
    expect(JSON.stringify(overview)).not.toContain('token-abc');
    const sizes = overview.classes.map((row) => row.self);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    expect(overview.classes.find((row) => row.name === '(code)')?.engine).toBe(true);
  }, 30_000);

  it('finds the leak between two: what grew by how many new objects, and nothing that stayed', async () => {
    const { growth } = (await analyzer.read(after, { before })) as { growth: HeapGrowth };
    const own = growth.rows.filter((row) => !row.engine);
    expect(own.find((row) => row.name === 'CartItem')).toMatchObject({ added: 500, count: 500, before: { count: 0, self: 0 } });
    expect(own.slice(0, 4).map((row) => row.name)).toContain('CartItem');
    expect(own.some((row) => row.name === 'Quiet')).toBe(false);
    expect(growth.size).toBeGreaterThan(growth.sizeBefore);
  }, 30_000);

  it('names what holds the objects, once for all that are held the same way', async () => {
    const { paths } = (await analyzer.read(after, { before, holders: 'CartItem' })) as { paths: HeapPath[] };
    expect(paths).toHaveLength(1);
    const [path] = paths;
    expect(path!.same).toBe(199);
    expect(path!.steps.map((step) => step.via?.replace(/\d+/, 'n'))).toEqual(expect.arrayContaining(['shop', 'cart', 'kept', '[n]']));
    expect(path!.steps.at(-1)!.name).toBe('CartItem');
    const { paths: known } = (await analyzer.read(after, { before, holders: 'Quiet' })) as { paths: HeapPath[] };
    expect(known).toEqual([]);
  }, 30_000);

  it('has a WeakMap’s value held by its key, not by the map', async () => {
    const { paths } = (await analyzer.read(after, { holders: 'OnlyByKey' })) as { paths: HeapPath[] };
    const steps = paths[0]!.steps.map((step) => step.via);
    expect(steps.slice(-2)).toEqual(['key', 'a WeakMap']);
  }, 30_000);
});
