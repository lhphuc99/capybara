import {
  callTree,
  devServerOf,
  looksMinified,
  overlapping,
  PERF_MAX_LOCATE,
  profileFor,
  topFunctions,
  type CodePlace,
  type PerfProfilePayload,
  type ProfileFunction,
  type ProfileLocator,
  type ProfileNode,
  type ProfileOptions,
} from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import { formatMs } from '../../perf';
import { useMapped } from '../../source/locate';
import { FlameChart } from './FlameChart';
import type { PerfContext } from './shared';
import { PlaceLink } from '../../source/Source';

export interface FunctionsPhase {
  label: string;
  from: number;
  to: number;
}

const ROWS = 5;
/** Moments shorter than this get no samples: under 10 samples say too little. As the SDK's `PROFILE_FROM_MS`. */
const SAMPLED_FROM_MS = 100;

type ScriptPlace = Extract<CodePlace, { url: string }>;

const placeOf = (row: Pick<ProfileFunction, 'kind' | 'url' | 'line' | 'column'>): ScriptPlace | undefined =>
  row.kind === 'app' && row.url && row.line !== undefined ? { url: row.url, line: row.line, column: row.column ?? 1 } : undefined;

/**
 * How to read the functions of a span: with where the server mapped the app's ones, which in a production bundle is
 * also what names them and tells a package's apart. Asked for once for the span, whichever phase is shown.
 */
function useLocated(ctx: PerfContext, profile: PerfProfilePayload | undefined, from: number, to: number): ProfileOptions & { located: ProfileLocator } {
  const places = useMemo(() => {
    const found = new Map<string, ScriptPlace>();
    for (const row of profile ? topFunctions(profile, { from, to, packages: false }) : []) {
      const place = placeOf(row);
      if (place) found.set(`${place.url} ${place.line}:${place.column}`, place);
      if (found.size >= PERF_MAX_LOCATE) break;
    }
    return [...found.values()];
  }, [profile, from, to]);
  const mapped = useMapped(ctx.sessionId, places);
  return { located: mapped, production: ctx.env?.build === 'production' };
}

/** The line in the explanation of a slow interaction: which function of the app took the most of it, and where. */
export function SlowestFunction({ ctx, from, to }: { ctx: PerfContext; from: number; to: number }) {
  const profile = useMemo(() => profileFor(ctx.slice.profiles, from, to), [ctx.slice.profiles, from, to]);
  const options = useLocated(ctx, profile, from, to);
  // A minifier's name says nothing; until it is mapped, or when it cannot be, there is no line.
  const row = profile
    ? topFunctions(profile, { from, to, ...options }).find((one) => one.kind === 'app' && one.name !== '(anonymous)' && !(options.production && looksMinified(one.name)))
    : undefined;
  if (!row || row.self < 16) return null;
  const place = placeOf(row);
  const position = place && options.located(place);
  return (
    <p className="pf-why-where">
      Slowest function <b>{row.name}</b>
      {row.inlined ? ' (inlined)' : ''} · {formatMs(row.self)}
      {place && position !== null ? (
        <>
          {' · '}
          <PlaceLink sessionId={ctx.sessionId} place={place} position={position} />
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
  const profile = useMemo(() => profileFor(ctx.slice.profiles, from, to), [ctx.slice.profiles, from, to]);
  return profile ? <ProfileFunctions ctx={ctx} profile={profile} from={from} to={to} phases={phases} /> : <FunctionsMissing ctx={ctx} from={from} to={to} />;
}

/** The same of any profile, as a recording's; `rows` are shown at first. */
export function ProfileFunctions({ ctx, profile, from, to, phases = [], rows: limit = ROWS }: { ctx: PerfContext; profile: PerfProfilePayload; from: number; to: number; phases?: FunctionsPhase[]; rows?: number }) {
  const [phase, setPhase] = useState<string | null>(null);
  const [tree, setTree] = useState(false);
  const [chart, setChart] = useState<{ from: number; to: number } | null>(null);
  const span = phases.find((one) => one.label === phase) ?? { from, to };
  const options = useLocated(ctx, profile, from, to);

  const rows = topFunctions(profile, { from: span.from, to: span.to, ...options });
  const foreign = foreignScripts(ctx, span.from, span.to);
  const shown = rows.slice(0, limit);
  const rest = rows.slice(limit);
  const places = shown.map(placeOf);
  // A production bundle without source maps: the names are a minifier's, and the app's code and packages are one.
  const unmapped = options.production && shown.some((row, index) => row.kind === 'app' && places[index] && options.located(places[index]) === null);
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
                    {row.kind === 'browser' && row.line === undefined ? <span className="pf-tag">{ctx.app ? 'native' : 'browser'}</span> : null}
                    {row.inlined ? (
                      <span className="pf-tag" title="The production build put this function into the code that calls it: the place is that call.">
                        inlined
                      </span>
                    ) : null}
                  </span>
                  <span className="pf-fn-sub">
                    {place ? <PlaceLink sessionId={ctx.sessionId} place={place} position={options.located(place)} /> : row.kind === 'package' ? (row.package ?? 'a package') : row.line === undefined ? (ctx.app ? 'native code' : 'the browser’s own') : 'code without a file, as what Capybara’s Chrome puts in the page'}
                  </span>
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
        {/* A recording has the chart above. */}
        {limit === ROWS && (
          <button
            type="button"
            className="link-button"
            aria-expanded={chart !== null}
            onClick={() => setChart(chart ? null : { from: Math.max(0, from - profile.start), to: Math.min(profile.end, to) - profile.start })}
          >
            {chart ? 'Hide the calls over time' : 'Show the calls over time'}
          </button>
        )}
        <span className="note">Times are estimates from samples.</span>
      </div>
      {foreign && (
        <p className="note">
          Scripts of {foreign.hosts.join(', ')} ran {formatMs(foreign.ms)} here. The browser leaves the functions of another site’s scripts out of the samples
          unless the script is loaded with <code>crossorigin</code> and served with CORS.
        </p>
      )}
      {unmapped && (
        <p className="note">
          Names are as the production build shortened them. Serve source maps with the build (<code>vite build --sourcemap</code>) to see the original names and
          lines.
        </p>
      )}
      {chart && <FlameChart ctx={ctx} view={{ profile }} window={chart} length={Math.max(profile.end - profile.start, 1)} onWindow={setChart} />}
      {tree && <CallTree profile={profile} options={{ from: span.from, to: span.to, ...options }} />}
    </section>
  );
}

function CallTree({ profile, options }: { profile: PerfProfilePayload; options: ProfileOptions }) {
  const roots = callTree(profile, options);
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
            {node.inlined ? <span className="pf-tag">inlined</span> : null}
            {node.kind === 'app' && node.url && node.line !== undefined ? <span className="pf-fn-file">{`${node.url.split(/[?#]/)[0]!.split('/').pop()}:${node.line}`}</span> : null}
          </span>
          <span className="pf-fn-ms">{formatMs(node.total)}</span>
          <span className="pf-fn-ms pf-faint">{node.self >= 1 ? formatMs(node.self) : ''}</span>
        </div>
      ))}
    </div>
  );
}

/** Scripts of other sites that ran in a span, by the long frames there. */
function foreignScripts(ctx: PerfContext, from: number, to: number): { hosts: string[]; ms: number } | undefined {
  const hosts = new Set<string>();
  let ms = 0;
  for (const frame of overlapping(ctx.slice, from, to).frames) {
    if (frame.type !== 'loaf') continue;
    for (const script of frame.scripts) {
      const host = hostOf(script.url);
      if (!host || !ctx.pageHost || host === ctx.pageHost) continue;
      hosts.add(host);
      ms += script.duration;
    }
  }
  return ms >= 16 ? { hosts: [...hosts], ms } : undefined;
}

function hostOf(url: string | undefined): string | undefined {
  try {
    return url && /^https?:/.test(url) ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
}

/** Why a slow moment has no samples: the header the page needs, a browser without sampling, or this moment's own reason. */
function FunctionsMissing({ ctx, from, to }: { ctx: PerfContext; from: number; to: number }) {
  const state = ctx.env?.profiler?.state;
  if (state === 'unsupported') return <p className="note pf-fn-none">Which functions ran: this browser does not sample JavaScript; Chrome, Edge and Android WebView do.</p>;
  if (state === 'on' || state === 'paused') {
    if (to - from < SAMPLED_FROM_MS) return <p className="note pf-fn-none">Which functions ran: sampled for moments of {SAMPLED_FROM_MS} ms or more.</p>;
    return (
      <p className="note pf-fn-none">
        Which functions ran: no samples for this one.{' '}
        {(ctx.slice.skipped.profiles ?? 0) > 0
          ? 'The page sends at most 3 a second and 30 a minute, the longest first, and left some out.'
          : 'The page was out of view, or not connected to Capybara, while it ran.'}{' '}
        Do it again to see them.
      </p>
    );
  }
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
