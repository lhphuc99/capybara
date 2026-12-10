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
import { useState } from 'react';
import { appCommand, perfAction } from '../../connection';
import { formatClock } from '../../format';
import { useStore, type SessionState } from '../../store';
import { showToast } from '../../toast';
import { GaugeIcon } from './shared';

const OVERLAYS: Array<{ id: PerfOverlay; label: string; title: string }> = [
  { id: 'paint', label: 'Paint flashing', title: 'Chrome flashes the areas it paints again' },
  { id: 'layout-shifts', label: 'Layout shift regions', title: 'Chrome marks the areas that shifted' },
  { id: 'fps', label: 'FPS meter', title: 'Chrome shows its frame rate over the page' },
];

/** What Capybara reads of a session's page through Chrome, when it can slow it down. */
export function chromeEnv(session: SessionState): PerfEnvPayload | undefined {
  const env = session.perf.env.chrome;
  return env?.controls ? env : undefined;
}

/** What slows the page down now, as people read it: '' at full speed. */
export function slowdownOf(session: SessionState): string {
  return session.meta.connected ? conditionsLabel(chromeEnv(session)?.conditions) : '';
}

/** Shown while Capybara slows the selected page down, so that nobody forgets it is slowed. */
export function ConditionsChip({ session, open, onToggle }: { session: SessionState; open?: boolean; onToggle?: () => void }) {
  const label = slowdownOf(session);
  if (!label) return null;
  return (
    <button
      type="button"
      className="pf-cchip"
      aria-expanded={onToggle ? open === true : undefined}
      title={`Capybara slows this page down: ${label}. Chrome keeps it through reloads until it is turned off.`}
      onClick={onToggle}
    >
      <GaugeIcon size={13} />
      {label}
    </button>
  );
}

/** CPU, network and cache conditions and overlays for a page read through Chrome; only this computer may change them. */
export function ChromeControls({ session }: { session: SessionState }) {
  const env = chromeEnv(session);
  const local = useStore((state) => state.server?.chrome !== undefined);
  const [busy, setBusy] = useState(false);
  if (!env) return null;
  const sessionId = session.meta.info.id;
  const controls = new Set<PerfControlName>(env.controls);
  const current: PerfConditions = env.conditions ?? { since: 0 };
  const disabled = busy || !local || !session.meta.connected;
  const network: PerfNetworkPreset | 'off' = isPerfNetworkPreset(current.network) ? current.network : 'off';
  const overlays = current.overlays ?? [];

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
  const reload = () => void appCommand(sessionId, 'reload', undefined).catch((reason: unknown) => showToast(reason instanceof Error ? reason.message : String(reason), 'error'));
  const slowed = conditionsLabel(current) !== '' || overlays.length > 0;

  return (
    <section className="pf-chrome" aria-label="Slow the page down">
      <div className="pf-ctl">
        {controls.has('cpu') && (
          <>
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
          </>
        )}
        {(controls.has('network') || controls.has('cache')) && (
          <>
            <span className="pf-ctl-label">Network</span>
            <span className="pf-ctl-row">
              {controls.has('network') && (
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
              )}
              {controls.has('cache') && (
                <label className="pf-check">
                  <input type="checkbox" checked={current.cacheDisabled === true} disabled={disabled} onChange={(event) => act({ kind: 'conditions', cacheDisabled: event.target.checked })} />
                  Disable cache
                </label>
              )}
            </span>
          </>
        )}
        {controls.has('overlays') && (
          <>
            <span className="pf-ctl-label">Overlays</span>
            <span className="pf-checks">
              {OVERLAYS.map((overlay) => (
                <label key={overlay.id} className="pf-check" title={overlay.title}>
                  <input
                    type="checkbox"
                    checked={overlays.includes(overlay.id)}
                    disabled={disabled}
                    onChange={(event) =>
                      act({ kind: 'conditions', overlays: event.target.checked ? [...overlays, overlay.id] : overlays.filter((one) => one !== overlay.id) })
                    }
                  />
                  {overlay.label}
                </label>
              ))}
            </span>
          </>
        )}
      </div>
      {current.cacheDisabled && <p className="pf-ctl-note">{PERF_CACHE_NOTE}</p>}
      {env.notes?.map((note) => (
        <p key={note} className="pf-ctl-note">
          {note}
        </p>
      ))}
      <div className="pf-ctl-foot">
        <span className="pf-cond-note">
          {!local
            ? 'Only the computer Capybara runs on can change these.'
            : slowed
              ? `Set by Capybara at ${formatClock(current.since)}; Chrome keeps it through reloads until it is turned off.`
              : 'At full speed.'}
        </span>
        <span className="spacer" />
        {session.meta.info.plugins?.includes('app') && (
          <button type="button" className="btn small" disabled={!session.meta.connected} title="Reload the page, keeping these" onClick={reload}>
            Reload page
          </button>
        )}
        {slowed && (
          <button type="button" className="btn small" disabled={disabled} onClick={() => act({ kind: 'reset' })}>
            Reset all
          </button>
        )}
      </div>
    </section>
  );
}
