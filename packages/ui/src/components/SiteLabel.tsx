import type { SiteFrame, SiteLabel } from '@capybara-devtools/protocol';

/**
 * Where a log was written, as Chrome's console shows it: `CartPage.tsx:48`, which opens the file in the editor when
 * `onOpen` is given. Faint when it is no place in the app's own code (`via axios`) or not known yet. No hooks: a
 * list mounts one for each row it scrolls past.
 */
export function SiteLabelView({ label, tabbable, onOpen }: { label: SiteLabel; tabbable: boolean; onOpen?: (frame: SiteFrame) => void }) {
  const target = label.open;
  if (!onOpen || !target || target.raw) {
    return (
      <span className={`log-site${label.faint ? ' faint' : ''}`} title={label.title}>
        {label.text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="log-site open"
      title={label.title}
      aria-label={`Open ${target.file} line ${target.line} in the editor`}
      tabIndex={tabbable ? 0 : -1}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(target);
      }}
    >
      {label.text}
    </button>
  );
}
