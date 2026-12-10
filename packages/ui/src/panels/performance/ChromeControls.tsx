import {
  PERF_CACHE_NOTE,
  PERF_CPU_RATES,
  PERF_NETWORK_PRESETS,
  conditionsLabel,
  isPerfNetworkPreset,
  type PerfAction,
  type PerfConditions,
  type PerfControlName,
  type PerfEnvPayload,
  type PerfNetworkPreset,
  type PerfOverlay,
} from '@capybara-devtools/protocol';
import { useState, useSyncExternalStore } from 'react';
import { perfAction } from '../../connection';
import { formatClock } from '../../format';
import { readPref, writePref } from '../../prefs';
import { useStore, type SessionState } from '../../store';
import { showToast } from '../../toast';
import { GaugeIcon } from './shared';

const OVERLAYS: Array<{ id: PerfOverlay; label: string; title: string }> = [
  { id: 'paint', label: 'Paint', title: 'Paint flashing: Chrome flashes the areas it paints again' },
  { id: 'layout-shifts', label: 'Layout shifts', title: 'Chrome marks the areas that shifted' },
  { id: 'fps', label: 'FPS', title: 'Chrome shows its frame rate over the page' },
];

// Most people never slow a page down, so the bar stays out of the way until asked for, as they last left it.
const BAR_KEY = 'capybara:perf:conditions';
let barShown = readPref(BAR_KEY) === 'shown';
const barListeners = new Set<() => void>();

export function setConditionsBar(shown: boolean): void {
  if (barShown === shown) return;
  barShown = shown;
  writePref(BAR_KEY, shown ? 'shown' : null);
  for (const listener of barListeners) listener();
}

function useConditionsBar(): boolean {
  return useSyncExternalStore(
    (listener) => {
      barListeners.add(listener);
      return () => barListeners.delete(listener);
    },
    () => barShown,
  );
}

/** What Capybara reads of a session's page through Chrome, when it can slow it down. */
export function chromeEnv(session: SessionState): PerfEnvPayload | undefined {
  const env = session.perf.env.chrome;
  return env?.controls ? env : undefined;
}

/** What slows the page down now, as people read it: '' at full speed. */
export function slowdownOf(session: SessionState): string {
  return session.meta.connected ? conditionsLabel(chromeEnv(session)?.conditions) : '';
}

/** Shown in the top bar while Capybara slows the selected page down, so that nobody forgets it is slowed. */
export function ConditionsChip({ session, onOpen }: { session: SessionState; onOpen?: () => void }) {
  const label = slowdownOf(session);
  if (!label) return null;
  return (
    <button
      type="button"
      className="pf-cchip"
      title={`Capybara slows this page down: ${label}. Chrome keeps it through reloads until it is turned off.`}
      onClick={onOpen}
    >
      <GaugeIcon size={13} />
      {label}
    </button>
  );
}

/** Shows and hides the conditions bar; says what slows the page down while the bar is hidden. */
export function ConditionsToggle({ session }: { session: SessionState }) {
  const shown = useConditionsBar();
  if (!chromeEnv(session)) return null;
  const label = slowdownOf(session);
  return (
    <button
      type="button"
      className={`btn pf-ctoggle${label ? ' on' : ''}`}
      aria-pressed={shown}
      title={shown ? 'Hide the CPU, network and cache conditions' : 'Slow the page down as a slower phone or connection would run it'}
      onClick={() => setConditionsBar(!shown)}
    >
      <GaugeIcon size={13} />
      {label || 'Slow down'}
    </button>
  );
}

/**
 * CPU, network and cache conditions and Chrome's overlays for a page read through Chrome, in one line under the
 * toolbar; only this computer may change them.
 */
export function ConditionsBar({ session }: { session: SessionState }) {
  const shown = useConditionsBar();
  const env = chromeEnv(session);
  const local = useStore((state) => state.server?.chrome !== undefined);
  const [busy, setBusy] = useState(false);
  if (!shown || !env) return null;
  const sessionId = session.meta.info.id;
  const controls = new Set<PerfControlName>(env.controls);
  const current: PerfConditions = env.conditions ?? { since: 0 };
  const disabled = busy || !local || !session.meta.connected;
  const network: PerfNetworkPreset | 'off' = isPerfNetworkPreset(current.network) ? current.network : 'off';
  const overlays = current.overlays ?? [];
  const slowed = conditionsLabel(current) !== '' || overlays.length > 0;

  const act = (action: PerfAction) => {
    setBusy(true);
    perfAction(sessionId, action).then(
      () => setBusy(false),
      (reason: unknown) => {
        setBusy(false);
        showToast(reason instanceof Error ? reason.message : String(reason), 'error');
      },
    );
  };
  const notes = [
    ...(!local ? ['Only the computer Capybara runs on can change these.'] : []),
    ...(current.cacheDisabled ? [PERF_CACHE_NOTE] : []),
    ...(env.notes ?? []),
  ];

  return (
    <section className="pf-cbar" aria-label="Slow the page down">
      <div className="pf-cbar-row">
        {controls.has('cpu') && (
          <span className="pf-cgroup">
            <span className="pf-ctl-label">CPU</span>
            <fieldset className="pf-seg" aria-label="CPU slowdown">
              {PERF_CPU_RATES.map((rate) => (
                <button
                  key={rate}
                  type="button"
                  aria-pressed={(current.cpu ?? 1) === rate}
                  disabled={disabled}
                  title={rate === 1 ? 'Full speed' : `The page's CPU runs ${rate} times slower`}
                  onClick={() => act({ kind: 'conditions', cpu: rate })}
                >
                  {rate}×
                </button>
              ))}
            </fieldset>
          </span>
        )}
        {controls.has('network') && (
          <span className="pf-cgroup">
            <span className="pf-ctl-label">Network</span>
            <select
              className="pf-select"
              aria-label="Network"
              value={network}
              disabled={disabled}
              onChange={(event) => act({ kind: 'conditions', network: event.target.value as PerfNetworkPreset | 'off' })}
            >
              <option value="off">No throttling</option>
              {(Object.keys(PERF_NETWORK_PRESETS) as PerfNetworkPreset[]).map((id) => (
                <option key={id} value={id}>
                  {PERF_NETWORK_PRESETS[id].label}
                </option>
              ))}
            </select>
          </span>
        )}
        {controls.has('cache') && (
          <label className="pf-check">
            <input type="checkbox" checked={current.cacheDisabled === true} disabled={disabled} onChange={(event) => act({ kind: 'conditions', cacheDisabled: event.target.checked })} />
            Disable cache
          </label>
        )}
        {controls.has('overlays') && (
          <span className="pf-cgroup">
            <span className="pf-ctl-label">Overlays</span>
            {OVERLAYS.map((overlay) => {
              const on = overlays.includes(overlay.id);
              return (
                <button
                  key={overlay.id}
                  type="button"
                  className="chip"
                  aria-pressed={on}
                  disabled={disabled}
                  title={overlay.title}
                  onClick={() => act({ kind: 'conditions', overlays: on ? overlays.filter((one) => one !== overlay.id) : [...overlays, overlay.id] })}
                >
                  {overlay.label}
                </button>
              );
            })}
          </span>
        )}
        <span className="spacer" />
        {slowed && (
          <>
            <span className="pf-cond-note" title="Chrome keeps it through reloads until it is turned off">
              since {formatClock(current.since)}
            </span>
            <button type="button" className="btn small" disabled={disabled} onClick={() => act({ kind: 'reset' })}>
              Reset
            </button>
          </>
        )}
        <button type="button" className="btn small icon" aria-label="Hide" title="Hide; Slow down in the toolbar shows it again" onClick={() => setConditionsBar(false)}>
          ✕
        </button>
      </div>
      {notes.map((note) => (
        <p key={note} className="pf-ctl-note">
          {note}
        </p>
      ))}
    </section>
  );
}
