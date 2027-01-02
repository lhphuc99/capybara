import { placeText, type CodePlace, type SourcePosition } from '@capybara-devtools/protocol';
import { editSource } from '../connection';
import { canOpenFiles, useStore } from '../store';
import { showToast } from '../toast';
import { shortFile } from './locate';

/** `src/App.tsx:42:7`, or the file alone; where the server may have files opened, a button that opens it in the editor. */
export function SourceLink({ sessionId, position, fileOnly = false }: { sessionId: string; position: SourcePosition; fileOnly?: boolean }) {
  const allowed = useStore((state) => canOpenFiles(state, sessionId));
  const text = fileOnly ? shortFile(position.file) : placeText({ ...position, file: shortFile(position.file) });
  if (!allowed) {
    return (
      <span className="pf-loc" title={position.file}>
        {text}
      </span>
    );
  }
  return (
    <button type="button" className="pf-loc pf-loc-open" title={`Open ${position.file} in your editor`} onClick={() => void open(sessionId, position)}>
      {text}
    </button>
  );
}

/** A place of the page's code once the server has mapped it; while it has not, that it is being looked for. */
export function PlaceLink({ sessionId, place, position }: { sessionId: string; place: CodePlace; position: SourcePosition | null | undefined }) {
  if (position) return <SourceLink sessionId={sessionId} position={position} />;
  if (position === undefined) return <span className="pf-faint">finding the source…</span>;
  // Not mapped to a file of the app: the script as served still tells where.
  return <span className="pf-faint">{'url' in place ? `${place.url.split(/[?#]/)[0]!.split('/').pop()}:${place.line}` : 'not in the app’s own files'}</span>;
}

/** For a details pane's head: opens the place in the editor, once it is known and where that may be done. */
export function OpenSourceButton({ sessionId, position }: { sessionId: string; position: SourcePosition | null | undefined }) {
  const allowed = useStore((state) => canOpenFiles(state, sessionId));
  if (!allowed || !position) return null;
  return (
    <button type="button" className="btn small" title={`Open ${position.file}${position.line > 0 ? `:${position.line}` : ''} in your editor`} onClick={() => void open(sessionId, position)}>
      Open in editor
    </button>
  );
}

export async function open(sessionId: string, position: SourcePosition) {
  try {
    await editSource(sessionId, position);
    showToast(`Opened ${shortFile(position.file)} in your editor`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error), 'error');
  }
}
