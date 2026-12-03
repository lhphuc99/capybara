import {
  callTree,
  devServerOf,
  topFunctions,
  type CodePlace,
  type PerfProfileEntry,
  type ProfileFunction,
  type ProfileNode,
} from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import { formatMs } from '../../perf';
import { usePlaces } from './locate';
import type { PerfContext } from './shared';
import { PlaceLink } from './Source';

export interface FunctionsPhase {
  label: string;
  from: number;
  to: number;
}

const ROWS = 5;

/** The profile with the most samples in a span of page time, of those that overlap it. */
export function profileOf(profiles: readonly PerfProfileEntry[], from: number, to: number): PerfProfileEntry | undefined {
  let best: PerfProfileEntry | undefined;
  let most = 0;
  for (const profile of profiles) {
    if (profile.end < from || profile.start > to) continue;
    const inside = profile.times.filter((time) => profile.start + time >= from && profile.start + time <= to).length;
    if (inside > most) {
      best = profile;
      most = inside;
    }
  }
  return best;
}

const placeOf = (row: Pick<ProfileFunction, 'kind' | 'url' | 'line' | 'column'>): CodePlace | undefined =>
  row.kind === 'app' && row.url && row.line !== undefined ? { url: row.url, line: row.line, column: row.column ?? 1 } : undefined;

/** The function of the app's own code that took the most time in a span, for a line above the details. */
export function slowestFunction(profiles: readonly PerfProfileEntry[], from: number, to: number): ProfileFunction | undefined {
  const profile = profileOf(profiles, from, to);
  return profile ? topFunctions(profile, { from, to }).find((row) => row.kind === 'app' && row.name !== '(anonymous)') : undefined;
}

/** The line in the explanation of a slow interaction: which function of the app took the most of it, and where. */
export function SlowestFunction({ ctx, from, to }: { ctx: PerfContext; from: number; to: number }) {
  const row = useMemo(() => slowestFunction(ctx.slice.profiles, from, to), [ctx.slice.profiles, from, to]);
  const places = useMemo(() => [row ? placeOf(row) : undefined], [row]);
  const place = places[0];
  const placed = usePlaces(ctx.sessionId, places);
  if (!row || row.self < 16) return null;
  return (
    <p className="pf-why-where">
      Slowest function <b>{row.name}</b> · {formatMs(row.self)}
      {place && placed(place) !== null ? (
        <>
          {' · '}
          <PlaceLink ctx={ctx} place={place} position={placed(place)} />
        </>
      ) : null}
    </p>
  );
}

/**
 * Which functions ran during a slow moment, from the page's sampled call stacks: the ones that took the most time of
 * their own, with where they are in the app's code, and what called what. Without samples, what it takes to get them.
 */
export function FunctionsSection({ ctx, from, to, phases = [] }: { ctx: PerfContext; from: number; to: number; phases?: FunctionsPhase[] }) {
  const [phase, setPhase] = useState<string | null>(null);
  const [tree, setTree] = useState(false);
  const profile = useMemo(() => profileOf(ctx.slice.profiles, from, to), [ctx.slice.profiles, from, to]);
  const span = phases.find((one) => one.label === phase) ?? { from, to };
  const rows = useMemo(() => (profile ? topFunctions(profile, { from: span.from, to: span.to }) : []), [profile, span.from, span.to]);
  const places = useMemo(() => rows.slice(0, ROWS).map(placeOf), [rows]);
  const placed = usePlaces(ctx.sessionId, places);

  if (!profile) return <FunctionsMissing ctx={ctx} />;
  const shown = rows.slice(0, ROWS);
  const rest = rows.slice(ROWS);
  const max = Math.max(...shown.map((row) => row.self), 1);
  const whole = Math.max(to - from, 1);
  return (
    <section className="section pf-funcs">
      <h3>
        Functions <span className="pf-h3note">by their own time · sampled every {formatMs(profile.interval)}</span>
      </h3>
      {phases.length > 0 && (
        <div className="pf-fn-phases">
          {[{ label: 'Whole interaction' }, ...phases].map((one) => {
            const pressed = (phase ?? 'Whole interaction') === one.label;
            return (
              <button key={one.label} type="button" aria-pressed={pressed} onClick={() => setPhase(one.label === 'Whole interaction' ? null : one.label)}>
                {one.label}
              </button>
            );
          })}
        </div>
      )}
      {shown.length === 0 ? (
        <p className="note">No JavaScript ran then: the time went to style, layout and paint.</p>
      ) : (
        <div className="pf-fn-table">
          {shown.map((row, index) => {
            const place = places[index];
            return (
              <div key={row.frames.join(',')} className={`pf-fn-row${index === 0 ? ' top' : ''}`}>
                <span className="pf-fn-name">
                  <span>
                    {row.name}
                    {row.kind === 'package' && row.frames.length > 1 ? <span className="pf-tag">{row.frames.length} functions</span> : null}
                    {row.kind === 'browser' ? <span className="pf-tag">browser</span> : null}
                  </span>
                  <span className="pf-fn-sub">{place ? <PlaceLink ctx={ctx} place={place} position={placed(place)} /> : row.kind === 'package' ? (row.package ?? 'a package') : 'the browser’s own'}</span>
                </span>
                <span className="pf-fn-bar">
                  <i className={row.kind === 'app' ? 'pf-c1' : 'pf-cn'} style={{ width: `${(row.self / max) * 100}%` }} />
                </span>
                <span className="pf-fn-ms">{formatMs(row.self)}</span>
                <span className="pf-fn-pct">{Math.round((row.self / whole) * 100)}%</span>
              </div>
            );
          })}
          {rest.length > 0 && (
            <div className="pf-fn-row pf-fn-more">
              <span>
                {rest.length} more: {rest.slice(0, 4).map((row) => row.name).join(', ')}
                {rest.length > 4 ? '…' : ''}
              </span>
              <span />
              <span className="pf-fn-ms">{formatMs(rest.reduce((sum, row) => sum + row.self, 0))}</span>
              <span />
            </div>
          )}
        </div>
      )}
      <div className="pf-fn-foot">
        <button type="button" className="link-button" aria-expanded={tree} onClick={() => setTree(!tree)}>
          {tree ? 'Hide the call tree' : 'Show the call tree'}
        </button>
        <span className="note">Times are estimates from samples.</span>
      </div>
      {tree && <CallTree profile={profile} from={span.from} to={span.to} />}
    </section>
  );
}

function CallTree({ profile, from, to }: { profile: PerfProfileEntry; from: number; to: number }) {
  const roots = useMemo(() => callTree(profile, { from, to }), [profile, from, to]);
  const max = Math.max(...roots.map((node) => node.total), 1);
  const rows: Array<{ node: ProfileNode; depth: number }> = [];
  const walk = (nodes: ProfileNode[], depth: number) => {
    for (const node of nodes) {
      // Calls that took under 1% of the time say little and make the tree long.
      if (node.total < max * 0.01 || rows.length >= 200) continue;
      rows.push({ node, depth });
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 0);
  return (
    <div className="pf-fn-tree">
      {rows.map(({ node, depth }) => (
        <div key={`${depth}:${node.frame}:${node.total}`} className={`pf-fn-node${node.kind === 'app' && node.self >= max * 0.2 ? ' hot' : ''}`}>
          <span className="pf-fn-node-name" style={{ paddingLeft: depth * 14 }}>
            <b>{node.name}</b>
            {node.merged ? <span className="pf-tag">{node.merged} frames</span> : null}
            {node.kind === 'app' && node.url && node.line !== undefined ? <span className="pf-fn-file">{`${node.url.split(/[?#]/)[0]!.split('/').pop()}:${node.line}`}</span> : null}
          </span>
          <span className="pf-fn-ms">{formatMs(node.total)}</span>
          <span className="pf-fn-ms pf-faint">{node.self >= 1 ? formatMs(node.self) : ''}</span>
        </div>
      ))}
    </div>
  );
}

/** Why there are no samples, when the page says: the header it needs, or a browser without sampling. */
function FunctionsMissing({ ctx }: { ctx: PerfContext }) {
  const state = ctx.env?.profiler?.state;
  if (state === 'unsupported') return <p className="note pf-fn-none">Which functions ran: this browser does not sample JavaScript; Chrome, Edge and Android WebView do.</p>;
  if (state !== 'blocked') return null;
  const server = devServerOf(ctx.slice.resources);
  return (
    <section className="section pf-funcs">
      <h3>Functions</h3>
      <div className="pf-fn-setup">
        <strong>See which functions ran</strong>
        <p>
          Chrome samples the page’s JavaScript when its dev server sends one header, and Capybara puts the samples next to each slow moment: which of your functions took the time, and
          where they are.
        </p>
        {server === 'next' ? (
          <>
            <p>
              <b>next.config.ts</b>
            </p>
            <pre className="code left">{`async headers() {
  return [{ source: '/:path*', headers: [{ key: 'Document-Policy', value: 'js-profiling' }] }];
},`}</pre>
          </>
        ) : (
          <>
            <p>
              <b>vite.config.ts</b>
            </p>
            <pre className="code left">{`server: { headers: { 'Document-Policy': 'js-profiling' } },`}</pre>
          </>
        )}
        <p className="note">Any other server: send the header with the page’s HTML. Only for development; then reload the page.</p>
      </div>
    </section>
  );
}
