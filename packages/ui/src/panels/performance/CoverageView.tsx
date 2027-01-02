import { formatBytes, type CoverageFile, type PerfRecordingEntry } from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import type { PerfContext } from './shared';

const ROWS = 200;

/** How much of each file the page used, the most unused first. */
export function CoverageView({ ctx, recording, files }: { ctx: PerfContext; recording: PerfRecordingEntry; files: CoverageFile[] }) {
  const [packages, setPackages] = useState(true);
  const any = files.some((file) => file.package);
  const shown = useMemo(
    () => files.filter((file) => (packages || !file.package) && (!ctx.matcher || ctx.matcher.test(`${file.file} ${file.package ?? ''}`))),
    [files, packages, ctx.matcher],
  );
  const { coverage } = recording;
  const most = Math.max(...shown.map((file) => file.total), 1);
  const unused = (one: { used: number; total: number }) => one.total - one.used;
  return (
    <section className="section">
      <p className="pf-cov-sum">
        {coverage &&
          (['js', 'css'] as const)
            .filter((kind) => coverage[kind].total > 0)
            .map((kind) => (
              <span key={kind}>
                <b>{formatBytes(unused(coverage[kind]))}</b> of {formatBytes(coverage[kind].total)} {kind === 'js' ? 'JavaScript' : 'CSS'} did nothing ({Math.round((unused(coverage[kind]) / coverage[kind].total) * 100)}%)
              </span>
            ))}
        {any && (
          <label className="pf-check">
            <input type="checkbox" checked={packages} onChange={(event) => setPackages(event.target.checked)} />
            Packages
          </label>
        )}
      </p>
      {shown.length === 0 ? (
        <p className="note">{files.length === 0 ? 'The page ran no script and used no style sheet of its own.' : 'No file matches the filter.'}</p>
      ) : (
        <div className="pf-cov">
          <div className="pf-cov-row pf-chead">
            <span>File</span>
            <span>Used</span>
            <span className="num">Unused</span>
            <span className="num">Size</span>
          </div>
          {shown.slice(0, ROWS).map((file) => (
            <div key={`${file.kind} ${file.file}`} className="pf-cov-row">
              <span className="pf-cov-file" title={file.file}>
                <bdi>{file.file}</bdi>
                {file.package && <span className="pf-tag">{file.package}</span>}
                {file.kind === 'css' && <span className="pf-tag">CSS</span>}
              </span>
              <span className="pf-cov-bar" title={`${Math.round((file.used / file.total) * 100)}% used`}>
                <i className="pf-cn" style={{ width: `${(file.total / most) * 100}%` }} />
                <i className="pf-c1" style={{ width: `${(file.used / most) * 100}%` }} />
              </span>
              <span className="num">{formatBytes(unused(file))}</span>
              <span className="num pf-muted">{formatBytes(file.total)}</span>
            </div>
          ))}
        </div>
      )}
      {shown.length > ROWS && <p className="note">{(shown.length - ROWS).toLocaleString('en-US')} smaller ones left out.</p>}
      <p className="note">
        Sizes are of the code as served, without its source map and not compressed. What a later click would need counts as unused: try the page out while it
        records. Load code the first screen does not use with a dynamic <code>import()</code>.
      </p>
    </section>
  );
}
