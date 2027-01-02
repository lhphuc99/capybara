import { ruleFromRequest, type MockDraft } from '@capybara-devtools/protocol';
import { useEffect, useRef, useState } from 'react';
import { changeMocks, formOf, useMocks, useMocksView } from '../../mocks';
import type { NetworkEntry, SessionState } from '../../store';
import { showToast } from '../../toast';

/** In a request's details: a mock that starts from what it got, or one in a single step. */
export function MockMenu({ entry, session }: { entry: NetworkEntry; session: SessionState }) {
  const mocks = useMocks(session);
  const [, setView] = useMocksView();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const onPointer = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // The menu's, not the details pane's.
        event.stopPropagation();
        setOpen(false);
        ref.current?.querySelector('button')?.focus();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
        const at = items.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        items.at((at + (event.key === 'ArrowDown' ? 1 : -1)) % items.length)?.focus();
      }
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const { draft, partial } = ruleFromRequest(entry, session.meta.info.url);
  const { match } = draft;
  const edit = () => setView({ form: formOf(draft, partial ? { note: 'Capybara does not have all of this answer’s body, so it is left empty here.' } : {}) });
  const quick = (rule: MockDraft, done: string) => void changeMocks(session, { op: 'set', rule: { ...rule, by: 'ui' } }).then(() => showToast(done), () => {});
  const items: Array<{ label: string; run: () => void }> = [
    { label: 'Mock this answer…', run: edit },
    { label: 'Fail the next one', run: () => quick({ match, action: 'fail', times: 1 }, 'The next one fails') },
    { label: 'Delay by 2 s', run: () => quick({ match, action: 'delay', delayMs: 2_000 }, 'Delayed by 2 s from now on') },
    { label: 'Block', run: () => quick({ match, action: 'block' }, 'Blocked from now on') },
  ];
  return (
    <div className="mock-menu" ref={ref}>
      <button
        type="button"
        className="btn small"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!mocks.allowed}
        title={mocks.allowed ? 'Give the app another answer to this request' : 'Only the computer Capybara runs on can mock requests'}
        onClick={() => setOpen(!open)}
      >
        Mock
      </button>
      {open && (
        <div className="appearance-menu" role="menu" aria-label="Mock">
          {items.map(({ label, run }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              className="appearance-option"
              onClick={() => {
                setOpen(false);
                run();
              }}
            >
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
