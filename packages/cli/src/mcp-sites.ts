import { foldStack, frameText, siteLabel, siteLines, type SiteFrame, type SiteInfo } from '@capybara-devtools/protocol';
import type { Redactor } from './mcp-redact.js';

/** After a log or request line: ` (src/cart/CartPage.tsx:48)`, ` (via axios)`, ` (location skipped)`; else nothing. */
export function siteSuffix(site: SiteInfo | undefined, skipped: boolean | undefined, redact: Redactor): string {
  const label = siteLabel(site, skipped);
  if (!label || label.pending) return '';
  if (label.open) return ` (${label.where})`;
  return label.where ? ` (${redact.url(label.where)}, unmapped)` : ` (${label.text})`;
}

/**
 * Where a log or request was made, for an entry read in full: the frame picked, then the frames down from the call,
 * the packages' runs folded into one line each, at most `max` lines.
 */
export function calledFromLines(site: SiteInfo | undefined, redact: Redactor, max = 8): string[] {
  if (!site) return [];
  const label = siteLabel(site);
  const head = label?.open
    ? `Called from ${frameText(label.open)}`
    : label?.pending
      ? 'Called from: not mapped to source files yet.'
      : site.mapped?.via
        ? `Called from inside ${site.mapped.via}: no frame of the app's own code, as when a library sends from a .then or a timer of its own.`
        : 'Called from (not mapped to source files):';
  const lines = foldStack(siteLines(site)).map((item) => {
    if (item.kind === 'fold') return `  … ${item.lines.length} ${item.lines.length === 1 ? 'frame' : 'frames'} of ${item.from}`;
    const { line } = item;
    return line.kind === 'frame' ? `  at ${frameText(shown(line.frame, redact))}` : `  ${line.text}`;
  });
  return [head, ...lines.slice(0, max), ...(lines.length > max ? [`  … ${lines.length - max} more`] : [])];
}

/** A frame not mapped to a file is a script URL, which can carry what the redactor hides. */
function shown(frame: SiteFrame, redact: Redactor): SiteFrame {
  return frame.raw ? { ...frame, file: redact.url(frame.file) } : frame;
}
