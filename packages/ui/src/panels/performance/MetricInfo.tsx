import type { PerfMetricName } from '@capybara-devtools/protocol';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { METRIC_MEANING, METRIC_NAMES, metricRatingText } from '../../perf';

const NOTE_WIDTH = 280;
/** The room kept between the note and the window's edge. */
const EDGE = 8;

/**
 * The (i) beside a Web Vital's name: what it measures and how it is rated. The note shows while the pointer is on the
 * button and stays once the button is pressed, until Escape, a press elsewhere or another press of the button.
 */
export function MetricInfo({ name }: { name: PerfMetricName }) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [place, setPlace] = useState({ left: 0, width: NOTE_WIDTH });
  const ref = useRef<HTMLSpanElement>(null);
  const id = useId();
  const open = pinned || hovered;

  // Before it paints: near the window's right edge the note moves left as far as it must, to stay in view.
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const box = ref.current.getBoundingClientRect();
    const width = Math.min(NOTE_WIDTH, window.innerWidth - 2 * EDGE);
    const over = box.left + width - (window.innerWidth - EDGE);
    setPlace({ left: over > 0 ? -Math.min(over, Math.max(0, box.left - EDGE)) : 0, width });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setPinned(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Only the note closes: the panel's own Escape, which closes what is selected, waits for the next press.
      event.stopPropagation();
      setPinned(false);
      setHovered(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <span
      className="pf-info"
      ref={ref}
      // A touch has no hover: there the press alone opens the note.
      onPointerEnter={(event) => event.pointerType === 'mouse' && setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="pf-info-button"
        aria-label={`What ${name} measures`}
        aria-expanded={open}
        aria-controls={id}
        onClick={(event) => {
          // Beside a name that is itself pressed for the details, as in a card.
          event.stopPropagation();
          setPinned(!pinned);
        }}
      >
        <InfoIcon />
      </button>
      {/* A status, so that a screen reader says the note when it opens. */}
      <span id={id} role="status">
        {open && (
          // Starts right under the button, with no gap the pointer would fall through on its way to the text.
          <span className="pf-info-note" style={place}>
            <span className="pf-info-text">
              <strong>{METRIC_NAMES[name]}</strong>
              <span>{METRIC_MEANING[name]}</span>
              <span className="pf-info-rating">{metricRatingText(name)}, by Google’s thresholds.</span>
            </span>
          </span>
        )}
      </span>
    </span>
  );
}

function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="4.9" r="0.95" fill="currentColor" />
      <path d="M8 7.3v4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
