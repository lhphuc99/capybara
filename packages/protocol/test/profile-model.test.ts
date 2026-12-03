import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applySessionEvents,
  callTree,
  emptySessionModel,
  profileSummary,
  topFunctions,
  type CapybaraEvent,
  type PerfProfilePayload,
  type ProfileLocator,
} from '../src/index.js';

// examples/web on Vite dev in Chrome 158: a slow click, then a key press in the filter (plans/…/reports/22-fixtures).
const { profiles } = JSON.parse(readFileSync(new URL('./fixtures/perf/profiles.json', import.meta.url), 'utf8')) as { profiles: PerfProfilePayload[] };
const [click, key] = profiles as [PerfProfilePayload, PerfProfilePayload];
const rounded = <T extends { self: number; total: number }>(row: T) => ({ ...row, self: Math.round(row.self), total: Math.round(row.total) });

describe('sampled call stacks', () => {
  it('names the functions that took the time, a package’s functions as one row', () => {
    const rows = topFunctions(click, { limit: 4 }).map(rounded);
    expect(rows.map(({ name, kind, self, total, line }) => ({ name, kind, self, total, line }))).toEqual([
      { name: 'slowFormat', kind: 'app', self: 460, total: 460, line: 16 },
      { name: 'busy', kind: 'app', self: 307, total: 307, line: 8 },
      { name: 'react', kind: 'package', self: 67, total: 67, line: undefined },
      { name: 'react-dom', kind: 'package', self: 14, total: 851, line: undefined },
    ]);
    expect(rows[0]!.url).toBe('http://127.0.0.1:5260/src/Performance.tsx');
    expect(rows[3]!.frames.length).toBeGreaterThan(20);

    const each = topFunctions(click, { packages: false });
    expect(each.find((row) => row.name === 'beginWork')).toMatchObject({ kind: 'package', package: 'react-dom' });
    expect(each.find((row) => row.name === 'createTask' || row.kind === 'browser')?.url).toBeUndefined();
  });

  it('shows what called what, a package calling itself as one node', () => {
    const [root] = callTree(click).map(rounded);
    expect(root).toMatchObject({ name: 'react-dom', kind: 'package', merged: 45, total: 851 });
    // Capybara's own SDK under one name: nothing the app should change.
    expect(root!.children.map((node) => node.name)).toEqual(['ProductRow', 'onSlowSave', 'ProductList', 'Capybara']);
    const [row, save] = root!.children;
    expect(row).toMatchObject({ kind: 'app', line: 26, self: 0 });
    expect(rounded(row!.children[0]!)).toMatchObject({ name: 'slowFormat', self: 460, total: 460, children: [] });
    expect(rounded(save!.children[0]!)).toMatchObject({ name: 'busy', self: 307, total: 307 });
    // Without folding, react-dom's own frames are nodes of their own.
    const unfolded = callTree(click, { packages: false })[0]!;
    expect(unfolded).toMatchObject({ kind: 'package', package: 'react-dom' });
    expect(unfolded.merged).toBeUndefined();
    expect(unfolded.children).toHaveLength(1);
  });

  it('tells script time from the rest, and keeps to a span of page time', () => {
    const summary = profileSummary(click);
    expect(Math.round(summary.script)).toBe(851);
    expect(Math.round(summary.other)).toBe(225);
    expect(summary.samples).toBe(97);
    expect(summary.script + summary.other).toBeLessThanOrEqual(click.end - click.start + click.interval);

    const early = topFunctions(click, { from: click.start, to: click.start + 300 });
    expect(early.find((row) => row.name === 'busy')).toBeDefined();
    expect(early.find((row) => row.name === 'slowFormat')).toBeUndefined();
    expect(topFunctions(key, { limit: 1 })[0]).toMatchObject({ name: 'slowFormat', kind: 'app' });
  });

  it('keeps profiles in the session, up to the limit, and skips malformed ones', () => {
    let seq = 0;
    const event = (payload: unknown) => ({ seq: ++seq, ts: 1_000 + seq, kind: 'perf.profile', payload }) as CapybaraEvent;
    const { perf } = applySessionEvents(
      emptySessionModel(),
      [event(click), event({ ...key, times: [1, 2] }), event({ start: 1 }), event(key), event({ ...click, skipped: 3 })],
      { profiles: 2 },
    );
    expect(perf.profiles.map((profile) => profile.start)).toEqual([key.start, click.start]);
    expect(perf.skipped.profiles).toBe(3);
  });

  it('names a production bundle’s functions as the server mapped them, and tells a package’s from the app’s', () => {
    // One bundle holds react-dom and the app, under a minifier's names.
    const bundle: PerfProfilePayload = {
      start: 1_000,
      end: 1_100,
      interval: 10,
      resources: ['http://127.0.0.1:4173/assets/index-3f9a.js'],
      frames: [
        { name: 'd', resource: 0, line: 1, column: 500 },
        { name: 'Pa', resource: 0, line: 1, column: 900 },
        { name: '', resource: 0, line: 1, column: 950 },
        { name: 'Na', resource: 0, line: 1, column: 990 },
      ],
      stacks: [{ frame: 0 }, { frame: 1, parent: 0 }, { frame: 2, parent: 0 }, { frame: 3, parent: 0 }],
      times: [0, 10, 20, 30, 40, 50, 60, 70],
      stackOf: [1, 1, 1, 2, 2, 3, 0, 0],
    };
    const mapped: Record<number, ReturnType<ProfileLocator>> = {
      500: { file: 'node_modules/react-dom/cjs/react-dom-client.production.js', line: 3719, column: 12, name: 'beginWork' },
      900: { file: 'src/Performance.tsx', line: 18, column: 10, name: 'slowFormat' },
      950: { file: 'src/Performance.tsx', line: 30, column: 25, name: 'slowFormat', inlined: true },
      // Not answered yet.
      990: undefined,
    };
    const located: ProfileLocator = (place) => mapped[place.column];
    const row = ({ name, kind, self, total, inlined }: ReturnType<typeof topFunctions>[number]) => ({ name, kind, self, total, ...(inlined && { inlined }) });

    expect(topFunctions(bundle).map(row)).toEqual([
      { name: 'Pa', kind: 'app', self: 30, total: 30 },
      { name: 'd', kind: 'app', self: 20, total: 80 },
      { name: '(anonymous)', kind: 'app', self: 20, total: 20 },
      { name: 'Na', kind: 'app', self: 10, total: 10 },
    ]);
    expect(topFunctions(bundle, { located, production: true }).map(row)).toEqual([
      { name: 'slowFormat', kind: 'app', self: 30, total: 30 },
      { name: 'react-dom', kind: 'package', self: 20, total: 80 },
      { name: 'slowFormat', kind: 'app', self: 20, total: 20, inlined: true },
      { name: 'Na', kind: 'app', self: 10, total: 10 },
    ]);
    const [root] = callTree(bundle, { located, production: true });
    expect(root).toMatchObject({ name: 'react-dom', kind: 'package', total: 80 });
    expect(root!.children.map((node) => [node.name, node.inlined ?? false])).toEqual([
      ['slowFormat', false],
      ['slowFormat', true],
      ['Na', false],
    ]);

    // Capybara's own SDK linked in from elsewhere: the server says which package the file is of.
    const linked = topFunctions(bundle, { located: (place) => (place.column === 990 ? { file: '/repo/packages/core/src/plugins/performance/renders.ts', line: 40, column: 3, name: 'walk', package: '@capybara-devtools/core' } : mapped[place.column]) });
    expect(linked.find((one) => one.name === 'Capybara')).toMatchObject({ kind: 'package', package: 'Capybara', self: 10 });
    // In a dev build the browser's names stand: a mapped one only stands in for a minifier's or none, and nothing is
    // inlined, so a name read at a call is not the function's.
    const dev = { ...bundle, frames: bundle.frames.map((frame, index) => (index === 1 ? { ...frame, name: 'formatPrice' } : frame)) };
    expect(topFunctions(dev, { located }).map((one) => [one.name, one.inlined ?? false])).toEqual([
      ['formatPrice', false],
      ['react-dom', false],
      ['(anonymous)', false],
      ['Na', false],
    ]);
  });
});
