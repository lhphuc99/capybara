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
});
