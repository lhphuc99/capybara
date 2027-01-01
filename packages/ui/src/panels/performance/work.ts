import { WORK_GROUPS, type WorkGroup, type WorkTimes } from '@capybara-devtools/protocol';
import type { ChartColor, Part } from '../../perf';

/** What the main thread did, by the colours the rest of the tab has for it. */
export const WORK_LABELS: Record<WorkGroup, { label: string; color: ChartColor; variable: string }> = {
  script: { label: 'JavaScript', color: 1, variable: '--chart-1' },
  style: { label: 'Style', color: 5, variable: '--chart-5' },
  layout: { label: 'Layout', color: 2, variable: '--chart-2' },
  paint: { label: 'Paint', color: 3, variable: '--chart-3' },
  gc: { label: 'Garbage collection', color: 6, variable: '--chart-6' },
  other: { label: 'Other', color: 'n', variable: '--text-muted' },
};

export const workParts = (work: WorkTimes): Part[] => WORK_GROUPS.filter((group) => (work[group] ?? 0) > 0).map((group) => ({ label: WORK_LABELS[group].label, value: work[group]!, color: WORK_LABELS[group].color }));
