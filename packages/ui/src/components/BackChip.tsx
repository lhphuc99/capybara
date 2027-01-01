import type { PanelTab } from '@capybara-devtools/protocol';
import { useBack } from '../reveal';

const LABELS: Record<PanelTab, string> = { logs: 'Logs', network: 'Network', storage: 'Storage', state: 'State', performance: 'Performance' };

/** Back to the row a jump to this tab came from, until the user goes elsewhere on their own. */
export function BackChip({ tab }: { tab: PanelTab }) {
  const last = useBack(tab);
  if (!last) return null;
  const { tab: from } = last.from.ref;
  return (
    <button type="button" className="btn back-chip" title="Back to where you were (Alt+←)" aria-keyshortcuts="Alt+ArrowLeft" onClick={last.back}>
      <span aria-hidden>←</span>
      {from === tab ? 'Back' : <span className="back-label">Back to {LABELS[from]}</span>}
    </button>
  );
}
