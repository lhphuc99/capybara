import { formatBytes, type HeapAnswer, type HeapClass, type HeapGrowth, type HeapGrowthRow, type HeapOverview, type HeapPath, type PerfRecordingEntry } from '@capybara-devtools/protocol';
import { useEffect, useMemo, useState } from 'react';
import { readHeap } from '../../connection';
import { formatClock } from '../../format';
import { DetailHead, Split, type PerfContext } from './shared';

type Loaded = { overview: HeapOverview } | { growth: HeapGrowth };

/** Objects of a snapshot by class; beside an earlier one, what there is more of; and what holds the objects of one. */
export function HeapView({ ctx, recording }: { ctx: PerfContext; recording: PerfRecordingEntry }) {
  const earlier = ctx.slice.recordings.filter((one) => one.kind === 'heap' && one.state === 'done' && !one.gone && one.startedAt < recording.startedAt);
  const [before, setBefore] = useState<string>('');
  const [engine, setEngine] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded | string | undefined>();
  const since = earlier.some((one) => one.id === before) ? before : '';

  useEffect(() => {
    let current = true;
    setLoaded(undefined);
    setChosen(null);
    readHeap<HeapAnswer>(ctx.sessionId, { id: recording.id, ...(since && { before: since }) }).then(
      (answer) => current && setLoaded(answer as Loaded),
      (error: unknown) => current && setLoaded(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      current = false;
    };
  }, [ctx.sessionId, recording.id, since]);

  const growth = loaded && typeof loaded === 'object' && 'growth' in loaded ? loaded.growth : undefined;
  const overview = loaded && typeof loaded === 'object' && 'overview' in loaded ? loaded.overview : undefined;
  const rows = useMemo(() => {
    const all: HeapClass[] = growth?.rows ?? overview?.classes ?? [];
    return all.filter((row) => (engine || !row.engine) && (!ctx.matcher || ctx.matcher.test(row.name)));
  }, [growth, overview, engine, ctx.matcher]);

  const list = (
    <div className="pf-heap">
      <div className="pf-heap-bar">
        {earlier.length > 0 ? (
          <label>
            Compare with{' '}
            <select className="pf-select" value={since} onChange={(event) => setBefore(event.target.value)}>
              <option value="">nothing</option>
              {[...earlier].reverse().map((one) => (
                <option key={one.id} value={one.id}>
                  the snapshot of {formatClock(one.startedAt)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span className="note">To find a leak, do what you suspect a few times, take another snapshot, and compare it with this one.</span>
        )}
        <label className="pf-check">
          <input type="checkbox" checked={engine} onChange={(event) => setEngine(event.target.checked)} />
          Engine’s own objects
        </label>
        <span className="spacer" />
        {growth && (
          <span className="note">
            {formatBytes(growth.sizeBefore)} → {formatBytes(growth.size)}
          </span>
        )}
        {overview && (
          <span className="note">
            {formatBytes(overview.size)} in all{overview.detached > 0 ? ` · ${overview.detached.toLocaleString('en-US')} elements kept that are in no page` : ''}
          </span>
        )}
      </div>
      {loaded === undefined ? (
        <p className="note pf-heap-wait">Reading the snapshot…</p>
      ) : typeof loaded === 'string' ? (
        <p className="callout">{loaded}</p>
      ) : rows.length === 0 ? (
        <p className="note pf-heap-wait">{growth ? `Nothing of the ${ctx.app ? 'app' : 'page'}’s own grew between the two.` : 'No class matches the filter.'}</p>
      ) : (
        <div className="pf-heap-table">
          <div className={`pf-heap-row pf-chead${growth ? ' grown' : ''}`}>
            <span>Class</span>
            {growth && <span className="num">New objects</span>}
            {growth && <span className="num">Grew by</span>}
            <span className="num">Objects</span>
            <span className="num">Size</span>
          </div>
          {rows.map((row) => (
            <ClassRow key={row.name} row={row} selected={row.name === chosen} onSelect={() => setChosen(row.name === chosen ? null : row.name)} />
          ))}
        </div>
      )}
      <p className="note pf-heap-note">
        Sizes are of the objects themselves, without what they hold. Pages this tab showed before, kept to go back to, count too: reload before the first
        snapshot.
      </p>
    </div>
  );
  return <Split list={list} detail={chosen && <Holders key={`${chosen} ${since}`} ctx={ctx} recording={recording} name={chosen} before={since} onClose={() => setChosen(null)} />} />;
}

function ClassRow({ row, selected, onSelect }: { row: HeapClass | HeapGrowthRow; selected: boolean; onSelect: () => void }) {
  const grown = 'before' in row ? row : undefined;
  return (
    <button type="button" className={`pf-heap-row${grown ? ' grown' : ''}`} aria-pressed={selected} title="What holds its objects" onClick={onSelect}>
      <span className="pf-heap-name">
        {row.name}
        {row.detached ? <span className="pf-tag warn">{row.detached.toLocaleString('en-US')} in no page</span> : null}
      </span>
      {grown && <span className="num">{grown.added > 0 ? `+${grown.added.toLocaleString('en-US')}` : ''}</span>}
      {grown && <span className="num">{signed(grown.self - grown.before.self)}</span>}
      <span className="num">{row.count.toLocaleString('en-US')}</span>
      <span className="num pf-muted">{formatBytes(row.self)}</span>
    </button>
  );
}

const signed = (bytes: number) => (bytes > 0 ? `+${formatBytes(bytes)}` : bytes < 0 ? `−${formatBytes(-bytes)}` : '');

function Holders({ ctx, recording, name, before, onClose }: { ctx: PerfContext; recording: PerfRecordingEntry; name: string; before: string; onClose: () => void }) {
  const [paths, setPaths] = useState<HeapPath[] | string | undefined>();
  useEffect(() => {
    let current = true;
    readHeap<{ paths: HeapPath[] }>(ctx.sessionId, { id: recording.id, holders: name, ...(before && { before }) }).then(
      (answer) => current && setPaths(answer.paths),
      (error: unknown) => current && setPaths(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      current = false;
    };
  }, [ctx.sessionId, recording.id, name, before]);
  return (
    <>
      <DetailHead title={name} note={before ? 'the newest, which the snapshot before did not have' : 'the newest'} onClose={onClose} />
      <div className="detail-body">
        <p className="note">The shortest way from {ctx.app ? 'what the engine keeps' : 'the page’s window'} to each: cut it anywhere, and the object can go.</p>
        {paths === undefined ? (
          <p className="note">Looking for what holds them…</p>
        ) : typeof paths === 'string' ? (
          <p className="callout">{paths}</p>
        ) : paths.length === 0 ? (
          <p className="note">{before ? 'All of them were there before.' : 'There is none.'}</p>
        ) : (
          paths.map((path, index) => (
            <div key={index} className="pf-heap-way">
            <ol className="pf-heap-path">
              {path.steps.map((step, at) => (
                <li key={at} className={at === path.steps.length - 1 ? 'end' : undefined}>
                  {step.via !== undefined && <code>{/^\[|^a WeakMap$/.test(step.via) ? step.via : `.${step.via}`}</code>} <span>{step.name}</span>
                </li>
              ))}
            </ol>
            {path.same ? <p className="note">and {path.same.toLocaleString('en-US')} more of the newest the same way</p> : null}
            </div>
          ))
        )}
      </div>
    </>
  );
}
