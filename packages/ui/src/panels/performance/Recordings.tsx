import {

  formatBytes,
  RECORDING_DEFAULT_SECONDS,
  RECORDING_NAMES,
  WORK_GROUPS,
  type PerfControlName,
  type PerfRecordingEntry,
  type RecordedTask,
  type RecordingKind,
  type RecordingView,
} from '@capybara-devtools/protocol';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { perfAction, recordingUrl } from '../../connection';
import { formatClock } from '../../format';
import { formatMs } from '../../perf';
import { readPref, writePref } from '../../prefs';
import { SourceLink } from '../../source/Source';
import { useStore } from '../../store';
import { showToast } from '../../toast';
import { chromeEnv } from './ChromeControls';
import { CoverageView } from './CoverageView';
import { FlameChart, type TimeWindow } from './FlameChart';
import { ProfileFunctions } from './Functions';
import { HeapView } from './HeapView';
import { LighthouseForm, lighthouseSummary, LighthouseView } from './LighthouseView';
import { Legend, PhaseBar } from './charts';
import { ConditionsTag, type PerfContext } from './shared';
import { WORK_LABELS, workParts } from './work';

const KINDS: Array<{ kind: RecordingKind; control?: PerfControlName; about: string }> = [
  { kind: 'trace', control: 'trace', about: 'All the main thread does: JavaScript, style, layout, paint and garbage collection, with the functions that ran.' },
  { kind: 'cpu', control: 'profile', about: 'Which functions run, looked at every tenth of a millisecond. Lighter than a trace.' },
  { kind: 'coverage', control: 'coverage', about: 'How much of each script and style sheet the page uses, by source file.' },
  { kind: 'heap', control: 'heap', about: 'Every object the page holds. Take one before and one after what you suspect, and compare them to find a leak.' },
  // By a browser of its own, so it takes no control over the page's.
  { kind: 'lighthouse', about: '' },
];
/** What an app's recordings are of, which has no page. */
const APP_ABOUT: Record<NonNullable<PerfContext['app']>, Partial<Record<RecordingKind, string>>> = {
  'react-native': {
    cpu: 'Which functions of the JavaScript thread run, looked at several times a millisecond. Press what is slow meanwhile.',
    heap: 'Every JavaScript object the app holds. Take one before and one after what you suspect, and compare them to find a leak.',
  },
  flutter: { cpu: 'Which Dart functions run on the app’s UI thread, looked at about once a millisecond. Do what is slow meanwhile.' },
};
const SECONDS = [5, 10, 30, 60];
const KIND_KEY = 'capybara:perf:record';

/** Recordings asked for from here, opened once they are done: the one who asked is waiting for them. */
const asked = new Set<string>();

const say = (error: unknown) => showToast(error instanceof Error ? error.message : String(error), 'error');

export function RecordingsView({ ctx, selectedKey, onSelect }: { ctx: PerfContext; selectedKey: string | null; onSelect: (key: string | null) => void }) {
  const { recordings } = ctx.slice;
  const selected = recordings.find((one) => one.id === selectedKey);
  const list = useMemo(() => [...recordings].reverse(), [recordings]);
  const running = list.find((one) => one.state === 'recording' || one.state === 'saving');

  useEffect(() => {
    for (const one of recordings) {
      if (one.state !== 'done' || !asked.delete(one.id)) continue;
      onSelect(one.id);
    }
  }, [recordings, onSelect]);

  if (selected?.state === 'done') return <RecordingDetail key={selected.id} ctx={ctx} recording={selected} onClose={() => onSelect(null)} />;
  return (
    <div className="pf-rec">
      {running ? <Running ctx={ctx} recording={running} /> : <Recorder ctx={ctx} />}
      {list.some((one) => one !== running) ? (
        <div className="pf-rec-list">
          {list
            .filter((one) => one !== running)
            .map((one) => (
              <RecordingRow key={one.id} ctx={ctx} recording={one} onOpen={() => onSelect(one.id)} />
            ))}
        </div>
      ) : (
        !running && <p className="note pf-rec-none">Nothing is recorded of this {ctx.app ? 'app' : 'page'} yet. Recordings stay on this computer until Capybara closes; download one to keep it.</p>
      )}
    </div>
  );
}

/** What to record, for how long, and from a reload or not. */
function Recorder({ ctx }: { ctx: PerfContext }) {
  const local = useStore((state) => state.server?.record === true || state.server?.chrome !== undefined);
  const what = ctx.app ? 'app' : 'page';
  const can = (ctx.app ? Object.values(ctx.slice.env) : [chromeEnv(ctx.session)]).flatMap((env) => env?.controls ?? []);
  const lighthouse = useStore((state) => state.server?.lighthouse === true) && !ctx.app;
  const kinds = KINDS.filter(({ control }) => (control ? can.includes(control) : lighthouse));
  const saved = readPref(KIND_KEY);
  const [chosen, setChosen] = useState<RecordingKind>(KINDS.some(({ kind }) => kind === saved) ? (saved as RecordingKind) : 'trace');
  const [seconds, setSeconds] = useState(RECORDING_DEFAULT_SECONDS);
  const [reload, setReload] = useState(false);
  const [shots, setShots] = useState(true);
  const [busy, setBusy] = useState(false);
  const picked = kinds.find(({ kind }) => kind === chosen) ?? kinds[0];
  if (!picked) return ctx.app ? <NoDebugger app={ctx.app} /> : <NoChrome ctx={ctx} />;

  const timed = picked.kind !== 'heap' && picked.kind !== 'lighthouse';
  const start = async (confirm = false) => {
    setBusy(true);
    try {
      const answer = await perfAction<{ id?: string; heap?: number }>(ctx.sessionId, {
        kind: 'record',
        what: picked.kind,
        ...(picked.kind !== 'heap' && { seconds, ...(!ctx.app && { reload }) }),
        ...(picked.kind === 'trace' && { shots }),
        ...(confirm && { confirm }),
      });
      if (answer?.heap !== undefined) {
        if (window.confirm(`The ${what} holds ${formatBytes(answer.heap)}. It stands still while a snapshot of that is written, and the file is about three times as large. Take it?`)) await start(true);
      } else if (answer?.id) asked.add(answer.id);
    } catch (error) {
      say(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="pf-rec-new" aria-label={`Record the ${what}`}>
      <div className="pf-rec-row">
        <fieldset className="pf-seg" aria-label="What to record">
          {kinds.map(({ kind }) => (
            <button
              key={kind}
              type="button"
              aria-pressed={kind === picked.kind}
              onClick={() => {
                setChosen(kind);
                writePref(KIND_KEY, kind);
              }}
            >
              {RECORDING_NAMES[kind]}
            </button>
          ))}
        </fieldset>
        {timed && (
          <select className="pf-select" aria-label="For how long" value={seconds} onChange={(event) => setSeconds(Number(event.target.value))}>
            {SECONDS.map((one) => (
              <option key={one} value={one}>
                up to {one} s
              </option>
            ))}
          </select>
        )}
        {timed && !ctx.app && (
          <label className="pf-check">
            <input type="checkbox" checked={reload} onChange={(event) => setReload(event.target.checked)} />
            Reload the page first
          </label>
        )}
        {picked.kind === 'trace' && (
          <label className="pf-check">
            <input type="checkbox" checked={shots} onChange={(event) => setShots(event.target.checked)} />
            Pictures of the page
          </label>
        )}
        {picked.kind !== 'lighthouse' && (
          <button type="button" className="btn primary" disabled={busy || !local || !ctx.connected} onClick={() => void start()}>
            {picked.kind === 'heap' ? 'Take a snapshot' : 'Record'}
          </button>
        )}
      </div>
      {picked.kind === 'lighthouse' ? (
        <>
          <LighthouseForm ctx={ctx} onStarted={(id) => asked.add(id)} onError={say} />
          {kinds.length === 1 && <NoChrome ctx={ctx} />}
        </>
      ) : (
        <p className="note">{local ? ((ctx.app && APP_ABOUT[ctx.app][picked.kind]) ?? picked.about) : `Only the computer Capybara runs on can record the ${what}.`}</p>
      )}
    </section>
  );
}

/** An app is recorded through what runs it in development. */
function NoDebugger({ app }: { app: NonNullable<PerfContext['app']> }) {
  return (
    <div className="callout">
      {app === 'flutter'
        ? 'Recording an app takes its Dart VM service: run it with flutter run on this computer, and keep that running.'
        : 'Recording an app takes Metro’s debugger: run Metro on this computer and open a development build from it. A release build cannot be recorded, nor Expo Go on Android.'}
    </div>
  );
}

/** Recording is the browser's to do: a page read by the SDK alone says how to open it through Chrome. */
function NoChrome({ ctx }: { ctx: PerfContext }) {
  return (
    <div className="callout">
      A trace, a CPU profile, coverage and heap snapshots take Capybara's connection to Chrome. Open the page there, with its SDK or without:{' '}
      <code>npx capybara-devtools --chrome {ctx.pageUrl ?? 'http://localhost:5173'}</code>, or <strong>Open in Chrome…</strong> in the app menu.
    </div>
  );
}

function Running({ ctx, recording }: { ctx: PerfContext; recording: PerfRecordingEntry }) {
  const [now, setNow] = useState(Date.now);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const limit = recording.duration ?? 0;
  const lighthouse = recording.kind === 'lighthouse';
  const gone = Math.min(Math.max(0, now - recording.startedAt), limit || Number.POSITIVE_INFINITY);
  const recordingNow = recording.state === 'recording' && recording.kind !== 'heap' && !lighthouse;
  const share = recordingNow ? gone / Math.max(limit, 1) : recording.progress;
  const name = RECORDING_NAMES[recording.kind].toLowerCase().replace('cpu', 'CPU');
  return (
    <output className="pf-rec-new pf-rec-running">
      <span className="pf-rec-dot" aria-hidden />
      <span>{lighthouse ? (recording.progress === undefined ? 'Lighthouse is loading and measuring the page, in a browser of its own' : 'Getting Lighthouse from npm…') : recordingNow ? `Recording a ${name} · ${Math.floor(gone / 1_000)} s of ${Math.round(limit / 1_000)} s` : recording.kind === 'heap' ? `Taking a heap snapshot: the ${ctx.app ? 'app' : 'page'} stands still meanwhile` : `Saving the ${name}…`}</span>
      <span className="pf-rec-bar">
        <i style={{ width: `${Math.round((share ?? 1) * 100)}%` }} className={share === undefined ? 'waiting' : undefined} />
      </span>
      {(recordingNow || (lighthouse && recording.state === 'recording')) && (
        <button
          type="button"
          className="btn"
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            perfAction(ctx.sessionId, { kind: 'stop', id: recording.id }).catch(say);
          }}
        >
          Stop
        </button>
      )}
    </output>
  );
}

function RecordingRow({ ctx, recording, onOpen }: { ctx: PerfContext; recording: PerfRecordingEntry; onOpen: () => void }) {
  const failed = recording.state === 'failed';
  return (
    <div className={`pf-rec-item${failed ? ' failed' : ''}`}>
      <button type="button" className="pf-rec-open" disabled={failed || recording.gone} onClick={onOpen}>
        <b>{RECORDING_NAMES[recording.kind]}</b>
        <span className="note">
          {formatClock(recording.startedAt)}
          {recording.duration && recording.kind !== 'heap' ? ` · ${formatMs(recording.duration)}` : ''}
          {recording.reload ? ' · from a reload' : ''}
        </span>
        <span className="pf-rec-sum">{failed ? recording.error : recording.gone ? 'Deleted to make room for newer recordings' : recordingSummary(recording)}</span>
        {recording.conditions && <ConditionsTag label={recording.conditions} />}
      </button>
      <Files ctx={ctx} recording={recording} />
    </div>
  );
}

/** What a recording comes to, in a line. */
export function recordingSummary(recording: PerfRecordingEntry): string {
  const { trace, cpu, heap, coverage, lighthouse } = recording;
  if (lighthouse) return lighthouseSummary(lighthouse);
  if (trace) {
    const most = WORK_GROUPS.filter((group) => group !== 'other' && (trace.work[group] ?? 0) >= 1).slice(0, 3);
    return [`${trace.longTasks === 0 ? 'no long task' : trace.longTasks === 1 ? '1 long task' : `${trace.longTasks} long tasks`}`, ...most.map((group) => `${WORK_LABELS[group].label} ${formatMs(trace.work[group])}`)].join(' · ');
  }
  if (cpu) {
    const top = cpu.functions.find((one) => one.kind === 'app') ?? cpu.functions[0];
    return [`JavaScript ${formatMs(cpu.script)}`, top && `most in ${top.name}, ${formatMs(top.self)}`].filter(Boolean).join(' · ');
  }
  if (heap) return `${formatBytes(heap.used)} of objects · ${heap.nodes.toLocaleString('en-US')} of them`;
  if (coverage) return [`${shareText(coverage.js)} of ${formatBytes(coverage.js.total)} JavaScript used`, coverage.css.total > 0 && `${shareText(coverage.css)} of ${formatBytes(coverage.css.total)} CSS`].filter(Boolean).join(' · ');
  return '';
}

const shareText = ({ used, total }: { used: number; total: number }) => `${total > 0 ? Math.round((used / total) * 100) : 0}%`;

function Files({ ctx, recording }: { ctx: PerfContext; recording: PerfRecordingEntry }) {
  const local = useStore((state) => state.server?.edit === true);
  if (!local) return null;
  const remove = () => void perfAction(ctx.sessionId, { kind: 'forget', id: recording.id }).catch(say);
  return (
    <span className="pf-rec-files">
      {recording.state === 'done' && !recording.gone && (
        <a className="btn small" href={recordingUrl(recording.id)} download={recording.file} title={recording.file}>
          Download{recording.size ? ` · ${formatBytes(recording.size)}` : ''}
        </a>
      )}
      <button type="button" className="btn small" onClick={remove}>
        Delete
      </button>
    </span>
  );
}

/** The last ones opened: going back and forth between two needs no reading again. */
const views = new Map<string, Promise<RecordingView>>();
function viewOf(id: string): Promise<RecordingView> {
  const known = views.get(id);
  if (known) return known;
  const loading = fetch(recordingUrl(id, '/view')).then((response) => {
    if (!response.ok) throw new Error(response.status === 404 ? 'The file of this recording is gone.' : `Capybara answered with ${response.status}.`);
    return response.json() as Promise<RecordingView>;
  });
  views.set(id, loading);
  loading.catch(() => views.delete(id));
  while (views.size > 3) views.delete(views.keys().next().value!);
  return loading;
}

function RecordingDetail({ ctx, recording, onClose }: { ctx: PerfContext; recording: PerfRecordingEntry; onClose: () => void }) {
  const [view, setView] = useState<RecordingView | string | undefined>();
  const drawn = recording.kind !== 'heap' && recording.kind !== 'lighthouse';
  useEffect(() => {
    if (!drawn) return;
    let current = true;
    viewOf(recording.id).then(
      (loaded) => current && setView(loaded),
      (error: unknown) => current && setView(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      current = false;
    };
  }, [recording.id, drawn]);
  let body: ReactNode;
  if (recording.kind === 'lighthouse') body = <LighthouseView ctx={ctx} recording={recording} />;
  else if (recording.kind === 'heap') body = <HeapView ctx={ctx} recording={recording} />;
  else if (typeof view === 'string') body = <p className="callout">{view}</p>;
  else if (!view) body = <p className="note">Reading the recording…</p>;
  else if (recording.kind === 'coverage') body = <CoverageView ctx={ctx} recording={recording} files={view.coverage ?? []} />;
  else body = <Timed ctx={ctx} recording={recording} view={view} />;
  return (
    <div className={`pf-rec${recording.kind === 'heap' ? ' fixed' : ''}`}>
      <div className="pf-rec-head">
        <button type="button" className="link-button" onClick={onClose}>
          ← All recordings
        </button>
        <strong>{RECORDING_NAMES[recording.kind]}</strong>
        <span className="note">
          {formatClock(recording.startedAt)}
          {recording.duration && recording.kind !== 'heap' ? ` · ${formatMs(recording.duration)}` : ''}
          {recording.reload ? ' · from a reload' : ''}
        </span>
        {recording.conditions && <ConditionsTag label={recording.conditions} />}
        <span className="spacer" />
        <Files ctx={ctx} recording={recording} />
      </div>
      {recording.truncated && <p className="callout inline">It stopped early, as it reached the largest size kept: record for a shorter time, or less at once.</p>}
      {recording.notes?.map((note) => (
        <p key={note} className="note pf-rec-note">
          {note}
        </p>
      ))}
      {body}
    </div>
  );
}

/** A trace or a CPU profile: what took the time over all, the calls over time, and the functions of what is in view. */
function Timed({ ctx, recording, view }: { ctx: PerfContext; recording: PerfRecordingEntry; view: RecordingView }) {
  const { trace } = recording;
  const start = view.profile?.start ?? recording.start ?? 0;
  const length = Math.max(recording.duration ?? 0, view.profile ? view.profile.end - view.profile.start : 0, 1);
  const [shown, setShown] = useState<TimeWindow>({ from: 0, to: length });
  const parts = trace ? workParts(trace.work) : [];
  return (
    <>
      {parts.length > 0 && (
        <div className="pf-rec-work">
          <PhaseBar parts={parts} max={parts.reduce((sum, part) => sum + part.value, 0)} />
          <Legend parts={parts} values />
        </div>
      )}
      {trace && trace.tasks.length > 0 && <Tasks ctx={ctx} trace={trace} onZoom={(task) => setShown(around(task, start, length))} />}
      {trace?.shots && <Shots id={recording.id} shots={trace.shots} start={start} shown={shown} />}
      <FlameChart ctx={ctx} view={view} window={shown} length={length} onWindow={setShown} />
      {view.profile ? (
        <ProfileFunctions ctx={ctx} profile={view.profile} from={start + shown.from} to={start + shown.to} rows={10} />
      ) : (
        <p className="note">No JavaScript ran while it was recorded.</p>
      )}
    </>
  );
}

/** A task with some room to both sides of it. */
function around(task: Pick<RecordedTask, 'start' | 'duration'>, start: number, length: number): TimeWindow {
  const room = task.duration * 0.1;
  return { from: Math.max(0, task.start - start - room), to: Math.min(length, task.start - start + task.duration + room) };
}

function Tasks({ ctx, trace, onZoom }: { ctx: PerfContext; trace: NonNullable<PerfRecordingEntry['trace']>; onZoom: (task: RecordedTask) => void }) {
  const max = Math.max(...trace.tasks.map((task) => task.duration));
  const more = trace.longTasks - trace.tasks.length;
  return (
    <section className="section">
      <h3>
        Long tasks <span className="pf-h3note">50 ms or more on the main thread, when the page answers nothing{more > 0 ? ` · the ${trace.tasks.length} longest of ${trace.longTasks}` : ''}</span>
      </h3>
      <div className="pf-rec-tasks">
        {trace.tasks.map((task) => (
          <div key={task.start} className="pf-rec-task">
            <button type="button" className="link-button" title="Show it below" onClick={() => onZoom(task)}>
              {formatMs(task.start)}
            </button>
            <PhaseBar parts={workParts(task.work)} max={max} />
            <span className="num">{formatMs(task.duration)}</span>
            <span className="pf-rec-top">
              {task.top && (
                <>
                  <b>{task.top.name}</b> {formatMs(task.top.self)}
                  {task.top.at ? (
                    <>
                      {' · '}
                      <SourceLink sessionId={ctx.sessionId} position={task.top.at} />
                    </>
                  ) : task.top.package ? (
                    ` · ${task.top.package}`
                  ) : null}
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** What the page looked like, on the time axis of the chart below; `start` is the page time `shown` counts from. */
export function Shots({ id, shots, start, shown }: { id: string; shots: number[]; start: number; shown: TimeWindow }) {
  const local = useStore((state) => state.server?.edit === true);
  const span = Math.max(shown.to - shown.from, 1e-6);
  // As many as fit side by side: one every fourteenth of the width.
  let last = Number.NEGATIVE_INFINITY;
  const placed = shots.flatMap((at, index) => {
    const share = (at - start - shown.from) / span;
    if (!local || share < 0 || share > 1 || share - last < 1 / 14) return [];
    last = share;
    return [{ index, at: at - start, share }];
  });
  if (placed.length === 0) return null;
  return (
    <div className="pf-rec-shots">
      {placed.map(({ index, at, share }) => (
        <img
          key={index}
          src={recordingUrl(id, `/shots/${index}`)}
          alt={`The page ${formatMs(at)} into the recording`}
          title={formatMs(at)}
          loading="lazy"
          style={{ left: `${Math.min(share * 100, 93)}%` }}
        />
      ))}
    </div>
  );
}

