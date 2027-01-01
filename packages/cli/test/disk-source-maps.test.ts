import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapDiskPlaces } from '../src/disk-source-maps.js';
import { parseServerFrame } from '../src/stack-frames.js';
import { mapServerStacks } from '../src/server-stacks.js';
import { localServer, needsSymbolication } from '../src/symbolicate.js';

let base: string;
let app: string;

const write = (path: string, text: string) => {
  const file = join(base, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return file;
};
/** Line 2 of the script, from its first column, is line `line` of the source. */
const mapTo = (source: string, line = 1, more: object = {}) => JSON.stringify({ version: 3, sources: [source], names: [], mappings: `;AA${'ACEGIKM'[line - 1]}A`, ...more });
const at = (url: string, line = 2, column = 5) => [{ url, line, column }];
const only = async (url: string, root = app) => (await mapDiskPlaces(at(url), root))[0];

beforeEach(() => {
  // macOS names its temporary folder by a link.
  base = realpathSync(mkdtempSync(join(tmpdir(), 'capybara-disk-')));
  app = join(base, 'shop');
  mkdirSync(app);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('mapDiskPlaces', () => {
  it('maps a bundler’s chunk through the map beside it, in sections as Turbopack writes it', async () => {
    const source = pathToFileURL(join(app, 'app/api/route.ts')).href;
    write('shop/.next/dev/server/chunks/[root]__a b._.js', 'one;\ntwo;\n//# sourceMappingURL=%5Broot%5D__a%20b._.js.map');
    write('shop/.next/dev/server/chunks/[root]__a b._.js.map', JSON.stringify({ version: 3, sources: [], sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(mapTo(source, 3)) }] }));
    expect(await only(join(app, '.next/dev/server/chunks/[root]__a b._.js'))).toEqual({ file: 'app/api/route.ts', line: 3, column: 1, ignored: false });
  });

  it('maps a compiled file to its source, by a file URL, an inline map or an ignore list', async () => {
    write('shop/dist/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map\n');
    write('shop/dist/a.js.map', mapTo('../src/a.ts', 2));
    expect(await only(pathToFileURL(join(app, 'dist/a.js')).href)).toMatchObject({ file: 'src/a.ts', line: 2, ignored: false });
    write('shop/dist/b.mjs', `one;\ntwo;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(mapTo('../src/b.ts', 1, { ignoreList: [0] })).toString('base64')}`);
    expect(await only(join(app, 'dist/b.mjs'))).toMatchObject({ file: 'src/b.ts', line: 1, ignored: true });
  });

  it('a script without a map is the source', async () => {
    write('shop/server.mjs', 'one;\ntwo;\n');
    expect(await only(join(app, 'server.mjs'))).toEqual({ file: 'server.mjs', line: 2, column: 5, ignored: false });
  });

  it('reads a script again once it was written anew', async () => {
    const script = write('shop/dist/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
    write('shop/dist/a.js.map', mapTo('../src/a.ts', 1));
    expect(await only(script)).toMatchObject({ line: 1 });
    write('shop/dist/a.js.map', mapTo('../src/a.ts', 4));
    expect(await only(script)).toMatchObject({ line: 1 });
    utimesSync(script, new Date(), new Date(Date.now() + 5_000));
    expect(await only(script)).toMatchObject({ line: 4 });
  });

  it('knows packages and Node itself by their path, and reads nothing of them', async () => {
    write('shop/node_modules/express/lib/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
    write('shop/node_modules/express/lib/a.js.map', mapTo('x.ts'));
    expect(await only(join(app, 'node_modules/express/lib/a.js'))).toMatchObject({ file: join(app, 'node_modules/express/lib/a.js'), ignored: true });
    expect(await only('node:internal/process/task_queues')).toMatchObject({ package: 'node', ignored: true });
  });

  it('reads no script outside the folder the server runs in, by any road', async () => {
    const outside = write('other/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
    write('other/a.js.map', mapTo('secret.ts', 3));
    // Told where it is, as the stack did, and no more.
    expect(await only(outside)).toEqual({ file: outside, line: 2, column: 5, ignored: false });
    expect(await only(join(app, '../other/a.js'))).toMatchObject({ file: outside, line: 2 });
    symlinkSync(join(base, 'other'), join(app, 'linked'));
    expect(await only(join(app, 'linked/a.js'))).toMatchObject({ file: 'linked/a.js', line: 2 });
    // A sibling whose name only begins the same.
    const sibling = write('shop-old/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
    write('shop-old/a.js.map', mapTo('secret.ts', 3));
    expect(await only(sibling)).toMatchObject({ file: sibling, line: 2 });
  });

  it('reads no map outside it, nor what is no map', async () => {
    write('other/a.js.map', mapTo('secret.ts', 3));
    write('shop/notes.json', mapTo('secret.ts', 3));
    for (const [name, reference] of [['a', '../../other/a.js.map'], ['b', '../notes.json'], ['c', pathToFileURL(join(base, 'other/a.js.map')).href], ['d', 'http://127.0.0.1:1/a.js.map']]) {
      const script = write(`shop/dist/${name}.js`, `one;\ntwo;\n//# sourceMappingURL=${reference}`);
      expect(await only(script)).toMatchObject({ file: `dist/${name}.js`, line: 2 });
    }
  });

  it('leaves a script too large, a folder and a file that is gone', async () => {
    const large = write('shop/dist/large.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map');
    truncateSync(large, 21 * 1024 * 1024);
    expect(await only(large)).toMatchObject({ file: 'dist/large.js' });
    mkdirSync(join(app, 'folder.js'));
    expect(await only(join(app, 'folder.js'))).not.toMatchObject({ line: 1 });
    expect(await only(join(app, 'gone.js'))).toBeUndefined();
  });
});

describe('a server’s stacks', () => {
  it('reads Node’s frames, with brackets and spaces in their paths', () => {
    const read = (text: string) => {
      const frame = parseServerFrame(text, [text], 0);
      return frame && [frame.name, frame.url, frame.line, frame.column];
    };
    expect(read('    at readCart (/a b/.next/chunks/[root]__x._.js:12:3)')).toEqual(['readCart', '/a b/.next/chunks/[root]__x._.js', 12, 3]);
    expect(read('    at async Module.GET (file:///app/(shop)/a.mjs:1:2)')).toEqual(['async Module.GET', 'file:///app/(shop)/a.mjs', 1, 2]);
    expect(read('    at /app/a.js:1:2')).toEqual([undefined, '/app/a.js', 1, 2]);
    expect(read('    at async /app/a.js:1:2')).toEqual(['async', '/app/a.js', 1, 2]);
    expect(read('    at C:\\app\\a.js:1:2')).toEqual([undefined, 'C:\\app\\a.js', 1, 2]);
    expect(read('    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)')).toEqual(['process.processTicksAndRejections', 'node:internal/process/task_queues', 105, 5]);
    expect(read('    at GET (webpack-internal:///(rsc)/./app/api/route.ts:6:11)')).toEqual(['GET', 'webpack-internal:///(rsc)/./app/api/route.ts', 6, 11]);
    expect(read('    at new Promise (<anonymous>)')).toBeUndefined();
  });

  it('points an error at its source, and leaves the frames of packages as they are', async () => {
    write('shop/dist/a.js', 'one;\ntwo;\n//# sourceMappingURL=a.js.map\n');
    write('shop/dist/a.js.map', mapTo('../src/a.ts', 2));
    const packaged = `    at next (${join(app, 'node_modules/express/lib/a.js')}:2:5)`;
    const error = { stack: ['Error: no', `    at read (${join(app, 'dist/a.js')}:2:5)`, packaged, '    at node:internal/main:1:2'].join('\n') };
    await mapServerStacks([error], { root: app }, new AbortController().signal);
    expect(error.stack.split('\n')).toEqual(['Error: no', '    at read (src/a.ts:2:1)', packaged, '    at node:internal/main:1:2']);
  });

  it('is only for a server that connected from this computer, itself', () => {
    const info = { id: 'a', appName: 'Shop', platform: 'node' as const, sdk: { name: 't', version: '0' }, startedAt: 0, root: '/app', serves: ['http://shop.example:3000', 'http://localhost:3000'] };
    expect(localServer(info, true)).toEqual({ root: '/app', origin: 'http://localhost:3000' });
    expect(localServer(info, false)).toBeUndefined();
    expect(localServer({ ...info, root: 'app' }, true)).toBeUndefined();
    expect(localServer({ ...info, platform: 'web' }, true)).toBeUndefined();
    const logged = [{ seq: 1, ts: 0, kind: 'log' as const, payload: { level: 'error' as const, source: 'console' as const, args: [{ $t: 'error' as const, name: 'Error', message: 'no', stack: 'Error: no\n    at read (/app/a.js:1:2)' }] } }];
    expect(needsSymbolication(logged, undefined, localServer(info, true))).toBe(true);
    expect(needsSymbolication(logged, undefined, undefined)).toBe(false);
  });
});
