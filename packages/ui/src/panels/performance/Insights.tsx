import {
  PERF_INSIGHT_METRIC,
  pressedAgain,
  PERF_INSIGHT_NAMES,
  baselineMetric,
  insightRule,
  perfInsights,
  resolvedInsights,
  type PerfInsight,
  type PerfInsightEvidence,
} from '@capybara-devtools/protocol';
import { useMemo, useState } from 'react';
import { perfCommand } from '../../connection';
import { formatMs, formatScore } from '../../perf';
import { showToast } from '../../toast';
import { formatBytes } from '../../format';
import { frameKey } from './Frames';
import { interactionKey } from './Interactions';
import { usePlaces } from '../../source/locate';
import { commitKey } from './Renders';
import { resourceKey } from './Resources';
import { shiftKey } from './Shifts';
import { HighlightButton, type PerfContext, type View } from './shared';
import { PlaceLink } from '../../source/Source';

const GROUP_LABELS: Partial<Record<PerfInsight['group'], string>> = { load: 'Load', press: 'Press', start: 'Start', frames: 'Frames' };

const VIEW_LABELS: Record<PerfInsightEvidence['view'], string> = {
  interactions: 'Interactions',
  frames: 'Frames',
  shifts: 'Layout shifts',
  resources: 'Resources',
  renders: 'Renders',
  recordings: 'Recordings',
};

function stakeText({ metric, ms, score, bytes }: PerfInsight['stake']): string {
  if (score !== undefined) return `${formatScore(score)} of ${metric ?? 'CLS'}`;
  if (ms !== undefined) return `${metric ? `${metric} · ` : ''}up to ${formatMs(ms)}`;
  if (bytes !== undefined) return formatBytes(bytes);
  return '';
}

function keyOf(evidence: PerfInsightEvidence): string {
  switch (evidence.view) {
    case 'interactions':
      return interactionKey(evidence.entry);
    case 'frames':
      return frameKey(evidence.entry);
    case 'shifts':
      return shiftKey(evidence.entry);
    case 'resources':
      return resourceKey(evidence.entry);
    case 'renders':
      return commitKey(evidence.entry);
    case 'recordings':
      return evidence.entry.id;
  }
}

/** Evidence of one kind as one link: three long frames open the Frames tab at the first. */
function evidenceLinks(insight: PerfInsight): Array<{ view: View; key?: string; label: string }> {
  const seen = new Map<PerfInsightEvidence['view'], { view: View; key?: string; label: string; count: number }>();
  for (const evidence of insight.evidence) {
    const known = seen.get(evidence.view);
    if (known) known.count++;
    else seen.set(evidence.view, { view: evidence.view, key: keyOf(evidence), label: evidence.label, count: 1 });
  }
  return [...seen.values()].map(({ view, key, label, count }) => ({ view, key, label: count > 1 ? `${count} in ${VIEW_LABELS[view as PerfInsightEvidence['view']]}` : label }));
}

/**
 * What to fix in what the page measured, the most at stake first, each with why, how, and where: the element, the
 * place in the app's code, and the entries it was worked out from. Fixes found gone since the baseline are listed
 * once the metric they are about was measured again.
 */
/**
 * Reads what the page is made of again (images, fonts, elements), as it did once after it loaded: for a page that
 * changed since, or after a fix. Only where the page sent it once, which tells the SDK can.
 */
function CheckAgain({ ctx }: { ctx: PerfContext }) {
  const [busy, setBusy] = useState(false);
  if (!ctx.connected || !ctx.slice.navigations.some((navigation) => navigation.page)) return null;
  const check = async () => {
    setBusy(true);
    try {
      const { sent } = await perfCommand(ctx.sessionId, 'inspect', undefined);
      showToast(sent ? 'Checked the page again' : 'The page was checked a moment ago; try again in a few seconds');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="link-button" disabled={busy} title="Read the page’s images, fonts and elements again" onClick={() => void check()}>
      Check the page again
    </button>
  );
}

export function InsightsPanel({ ctx }: { ctx: PerfContext }) {
  const { slice, navigation, env, pageUrl, baseline, sessionId, app } = ctx;
  const production = env?.build === 'production';
  const { insights, skipped } = useMemo(() => perfInsights({ slice, navigation, production, pageUrl, ...(app && { app }) }), [slice, navigation, production, pageUrl, app]);
  const [open, setOpen] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const places = useMemo(() => insights.map((insight) => insight.source), [insights]);
  const placed = usePlaces(sessionId, places);

  const fixed = resolvedInsights(baseline?.insights, insights).filter((id) => {
    const rule = insightRule(id);
    if (!rule || !baseline || !ctx.wholePage) return false;
    const metric = PERF_INSIGHT_METRIC[rule];
    if (app || !metric) return pressedAgain(slice, id);
    const now = baselineMetric(slice, baseline, { id: sessionId, url: pageUrl }, metric);
    return now !== undefined && 'value' in now;
  });
  if (insights.length === 0 && fixed.length === 0) {
    if (slice.navigations.length === 0 && !app) return null;
    return (
      <section className="pf-panel pf-fix">
        <div className="pf-panel-head">
          <h4>What to fix</h4>
          <span className="note">Nothing found in what was measured so far</span>
          <CheckAgain ctx={ctx} />
        </div>
      </section>
    );
  }

  const shown = open ?? insights[0]?.id ?? null;
  return (
    <section className="pf-panel pf-fix">
      <div className="pf-panel-head">
        <h4>What to fix</h4>
        <span className="note">{insights.length > 0 ? `${insights.length} found · most at stake first` : 'nothing left from the baseline'}</span>
        <CheckAgain ctx={ctx} />
        {insights.length > 0 && (
          <button type="button" className="link-button" onClick={() => setCollapsed(!collapsed)}>
            {collapsed ? 'Show' : 'Hide'}
          </button>
        )}
      </div>
      {!collapsed &&
        insights.map((insight) => {
          const expanded = insight.id === shown;
          const rating = insight.stake.metric ? navigation?.metrics[insight.stake.metric]?.rating : undefined;
          const tone = rating === 'poor' ? 'error' : rating === 'needs-improvement' ? 'warn' : '';
          const links = evidenceLinks(insight);
          return (
            <div key={insight.id} className={`pf-fix-row${expanded ? ' open' : ''}`}>
              <button type="button" className="pf-fix-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? '' : insight.id)}>
                <span className={`pf-tag pf-fix-metric ${tone}`}>{GROUP_LABELS[insight.group] ?? insight.group}</span>
                <span className="pf-fix-title">{insight.title}</span>
                <span className="pf-fix-stake">{stakeText(insight.stake)}</span>
              </button>
              {expanded && (
                <div className="pf-fix-body">
                  <p className="pf-fix-why">{insight.why}</p>
                  <ol className="pf-fix-steps">
                    {insight.fix.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  {insight.caveat && <p className="note">{insight.caveat}</p>}
                  <div className="pf-fix-links">
                    {insight.source && <PlaceLink sessionId={ctx.sessionId} place={insight.source} position={placed(insight.source)} />}
                    {insight.target && <HighlightButton ctx={ctx} selector={insight.target} />}
                    {links.map((link) => (
                      <button key={`${link.view}${link.key ?? ''}`} type="button" className="link-button" onClick={() => ctx.open(link.view, link.key)}>
                        {link.label} →
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      {!collapsed && skipped.length > 0 && (
        <p className="note pf-fix-note">Not checked on a development build, where they would only describe {app ? 'that build' : 'the dev server'}: {skipped.map((rule) => PERF_INSIGHT_NAMES[rule]).join(', ')}.</p>
      )}
      {fixed.length > 0 && (
        <p className="pf-fix-note pf-fix-fixed">
          Fixed since the baseline:{' '}
          {fixed
            .map((id) => {
              const rule = insightRule(id)!;
              const subject = id.slice(rule.length + 1);
              return `${PERF_INSIGHT_NAMES[rule]}${subject ? ` (${subject})` : ''}`;
            })
            .join(', ')}
        </p>
      )}
    </section>
  );
}
