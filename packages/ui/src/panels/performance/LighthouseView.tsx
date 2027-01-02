import { formatBytes, scoreRating, type LighthouseFinding, type LighthouseInstall, type LighthouseSummary, type PerfRecordingEntry } from '@capybara-devtools/protocol';
import { useState } from 'react';
import { perfAction, recordingUrl } from '../../connection';
import { formatClock } from '../../format';
import { formatMs, RATING_TONE } from '../../perf';
import { readPref, writePref } from '../../prefs';
import { useStore } from '../../store';
import { chromeEnv } from './ChromeControls';
import type { PerfContext } from './shared';

const DEVICE_KEY = 'capybara:perf:lighthouse-device';

/** What to run Lighthouse on, and as whom. `onStarted` is told the recording its report becomes. */
export function LighthouseForm({ ctx, onStarted, onError }: { ctx: PerfContext; onStarted: (id: string) => void; onError: (error: unknown) => void }) {
  const throughChrome = chromeEnv(ctx.session) !== undefined && ctx.connected;
  const [url, setUrl] = useState(ctx.slice.navigations.at(-1)?.url || ctx.pageUrl || '');
  const [device, setDevice] = useState<LighthouseSummary['device']>(readPref(DEVICE_KEY) === 'desktop' ? 'desktop' : 'mobile');
  const [signedIn, setSignedIn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [install, setInstall] = useState<LighthouseInstall | undefined>();

  const run = async (agreed = false) => {
    setBusy(true);
    try {
      const answer = await perfAction<{ id?: string; install?: LighthouseInstall }>(ctx.sessionId, {
        kind: 'lighthouse',
        url: url.trim(),
        device,
        ...(throughChrome && signedIn && { signedIn }),
        ...(agreed && { install: true as const }),
      });
      setInstall(answer.install);
      if (answer.id) onStarted(answer.id);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="lh-form"
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <div className="pf-rec-row">
        <input className="vm-input" aria-label="Address" value={url} spellCheck={false} placeholder="http://localhost:5173/" onChange={(event) => setUrl(event.target.value)} />
        <select
          className="pf-select"
          aria-label="As on"
          value={device}
          onChange={(event) => {
            const next = event.target.value as LighthouseSummary['device'];
            setDevice(next);
            writePref(DEVICE_KEY, next);
          }}
        >
          <option value="mobile">A mid-range phone on slow 4G</option>
          <option value="desktop">A desktop computer</option>
        </select>
        {throughChrome && (
          <label className="pf-check" title="With a copy of the page’s cookies and storage, which are deleted after">
            <input type="checkbox" checked={signedIn} onChange={(event) => setSignedIn(event.target.checked)} />
            Signed in as here
          </label>
        )}
        <button type="submit" className="btn primary" disabled={busy || url.trim() === '' || install !== undefined}>
          Run Lighthouse
        </button>
      </div>
      <p className="note">
        Scores the page’s performance, accessibility, best practices and SEO, and lists what to fix. It loads the page in a browser of its own, out of sight, and
        takes about ten seconds.{!throughChrome && ' The page is measured as a first visit: open it through Chrome to measure it signed in.'}
      </p>
      {install && (
        <div className="callout" role="status">
          <p>
            Lighthouse {install.version} is not on this computer yet. Capybara can get it from npm: {install.packages} packages, {formatBytes(install.download)} to
            download and {formatBytes(install.disk)} on disk. Each is checked against the one this Capybara was released with, and nothing of them runs while
            they are installed.
          </p>
          <p>
            It goes to <code>{install.folder}</code>: delete that folder to be rid of it.
          </p>
          <div className="pane-actions">
            <button type="button" className="btn small primary" disabled={busy} onClick={() => void run(true)}>
              Download and run
            </button>
            <button type="button" className="btn small" onClick={() => setInstall(undefined)}>
              Not now
            </button>
          </div>
        </div>
      )}
    </form>
  );
}

export const lighthouseSummary = ({ device, scores }: LighthouseSummary) => `${device} · ${scores.map(({ title, score }) => `${title} ${score ?? '–'}`).join(' · ')}`;

/** The report, summed up: the scores, the metrics behind the first, and what to fix. */
export function LighthouseView({ ctx, recording }: { ctx: PerfContext; recording: PerfRecordingEntry }) {
  const summary = recording.lighthouse!;
  const local = useStore((state) => state.server?.edit === true);
  const { scores, metrics, findings } = summary;
  return (
    <div className="lh">
      <p className="note lh-what">
        <span className="lh-url">{summary.url}</span> as on {summary.device === 'mobile' ? 'a mid-range phone on slow 4G' : 'a desktop computer'}
        {summary.signedIn ? ', signed in' : ', on a first visit'}
        {summary.beforeAt !== undefined && ` · compared with ${formatClock(summary.beforeAt)}`}
      </p>
      {ctx.env?.build === 'development' && <p className="callout inline">This is a dev server, which sends far more code than a build, unminified: run it on a production build for the performance score that counts.</p>}
      <div className="lh-scores">
        {scores.map(({ id, title, score, before }) => (
          <figure key={id} className="lh-score">
            <Gauge score={score} />
            <figcaption>
              {title}
              <Change now={score} before={before} better="up" text={(by) => String(Math.abs(by))} />
            </figcaption>
          </figure>
        ))}
        <span className="spacer" />
        {local && !recording.gone && (
          <a className="btn" href={recordingUrl(recording.id, '/report')} target="_blank" rel="noreferrer">
            Open the full report
          </a>
        )}
      </div>
      <dl className="lh-metrics">
        {metrics.map(({ id, title, text, value, score, before }) => (
          <div key={id}>
            <dt title={title}>{title}</dt>
            <dd className={score === null ? undefined : `tone-${RATING_TONE[scoreRating(score)]}`}>
              {text}
              <Change now={value} before={before} better="down" least={id === 'CLS' ? 0.01 : 50} text={(by) => (id === 'CLS' ? Math.abs(by).toFixed(2) : formatMs(Math.abs(by)))} />
            </dd>
          </div>
        ))}
      </dl>
      {scores.map(({ id, title }) => {
        const own = findings.filter((one) => one.category === id);
        return (
          own.length > 0 && (
            <section key={id} className="section">
              <h3>
                {title} <span className="pf-h3note">{own.length === 1 ? '1 thing to fix' : `${own.length} things to fix`}</span>
              </h3>
              <div className="lh-findings">
                {own.map((finding) => (
                  <Finding key={finding.id} finding={finding} />
                ))}
              </div>
            </section>
          )
        );
      })}
      <p className="note">
        {summary.passed} checks passed. Lighthouse {summary.version} loads the page once, under conditions it makes up, so the numbers differ from those real visits give, and a little
        from run to run.
      </p>
    </div>
  );
}

function Finding({ finding }: { finding: LighthouseFinding }) {
  const { title, display, description, items, count, savedMs, savedBytes } = finding;
  const saved = [savedMs && formatMs(savedMs), savedBytes && formatBytes(savedBytes)].filter(Boolean).join(' · ');
  return (
    <details className="lh-finding">
      <summary>
        <span className="lh-title">{title}</span>
        {saved ? <span className="lh-saved">saves {saved}</span> : display && <span className="note">{display}</span>}
      </summary>
      {description && <p className="note">{description}</p>}
      {items.length > 0 && (
        <ul>
          {items.map((item, index) => (
            <li key={index}>
              <span>{item.text}</span>
              {item.detail && <code>{item.detail}</code>}
              {(item.wastedMs || item.wastedBytes) && <span className="lh-saved">{[item.wastedMs && formatMs(item.wastedMs), item.wastedBytes && formatBytes(item.wastedBytes)].filter(Boolean).join(' · ')}</span>}
            </li>
          ))}
          {count !== undefined && <li className="note">and {count - items.length} more, in the full report</li>}
        </ul>
      )}
    </details>
  );
}

const RADIUS = 20;
const ROUND = 2 * Math.PI * RADIUS;

function Gauge({ score }: { score: number | null }) {
  return (
    <svg viewBox="0 0 48 48" width="48" height="48" role="img" aria-label={score === null ? 'no score' : `${score} of 100`} className={`lh-gauge${score === null ? '' : ` tone-${RATING_TONE[scoreRating(score)]}`}`}>
      <circle cx="24" cy="24" r={RADIUS} />
      {score !== null && <circle cx="24" cy="24" r={RADIUS} className="of" strokeDasharray={`${(score / 100) * ROUND} ${ROUND}`} transform="rotate(-90 24 24)" />}
      <text x="24" y="24" dy="0.36em" textAnchor="middle">
        {score ?? '–'}
      </text>
    </svg>
  );
}

/** What changed since the page was measured before; nothing within `least`, which two runs differ by anyway. */
function Change({ now, before, better, least = 1, text }: { now: number | null; before: number | undefined; better: 'up' | 'down'; least?: number; text: (by: number) => string }) {
  if (now === null || before === undefined || Math.abs(now - before) < least) return null;
  const by = now - before;
  const good = by > 0 === (better === 'up');
  return (
    <span className={`lh-change tone-${good ? 'ok' : 'error'}`} title={good ? 'Better than before' : 'Worse than before'}>
      {by > 0 ? '▲' : '▼'} {text(by)}
    </span>
  );
}
