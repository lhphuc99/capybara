import { foldStack, type JsStackLine, type SiteFrame } from '@capybara-devtools/protocol';
import { createContext, useContext, useState, type KeyboardEvent } from 'react';
import { open } from '../source/Source';
import { shortFile } from '../source/locate';
import { canOpenFiles, useStore } from '../store';

/** The session whose code a stack is of, so its frames can be opened in the editor. */
export const SessionIdContext = createContext<string | undefined>(undefined);

/**
 * The rows of a JS stack inside a tree, at `depth`: the app's own frames as they are, each run of the rest folded into
 * a row that names its packages, as Chrome folds frames its ignore list hides. A frame of the app opens in the editor
 * where the server may open files and mapped it to one.
 */
export function JsStackRows({ lines, depth }: { lines: readonly JsStackLine[]; depth: number }) {
  return (
    <>
      {foldStack(lines).map((item, index) =>
        item.kind === 'fold' ? <Fold key={index} from={item.from} lines={item.lines} depth={depth} /> : <Line key={index} line={item.line} depth={depth} />,
      )}
    </>
  );
}

function Fold({ from, lines, depth }: { from: string; lines: JsStackLine[]; depth: number }) {
  const [open, setOpen] = useState(false);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') setOpen(!open);
    else if (event.key === 'ArrowRight' && !open) setOpen(true);
    else if (event.key === 'ArrowLeft' && open) setOpen(false);
    else return;
    event.preventDefault();
  };
  return (
    <>
      <div
        className="tree-row tree-branch fold"
        style={{ paddingLeft: depth * 14 }}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={open}
        tabIndex={-1}
        onClick={() => setOpen(!open)}
        onKeyDown={onKeyDown}
      >
        <span className={`caret${open ? ' open' : ''}`} />
        <span className="fold-text">
          <b>
            {lines.length} {lines.length === 1 ? 'frame' : 'frames'}
          </b>{' '}
          from {from}
        </span>
      </div>
      {open && lines.map((line, index) => <Line key={index} line={line} depth={depth + 1} dim />)}
    </>
  );
}

function Line({ line, depth, dim = false }: { line: JsStackLine; depth: number; dim?: boolean }) {
  const indent = { paddingLeft: depth * 14 };
  if (line.kind !== 'frame') {
    return (
      <div className={`tree-row ${line.kind === 'native' ? 'frame dim' : 't-muted'}`} style={indent} role="treeitem" aria-level={depth + 1} tabIndex={-1}>
        <span className="caret-space" />
        {line.kind === 'native' ? (
          <span className="f-body">
            {line.name && (
              <>
                <span className="f-name">{line.name}</span>{' '}
              </>
            )}
            <span className="f-loc">the engine’s own code</span>
          </span>
        ) : (
          line.text
        )}
      </div>
    );
  }
  const { frame } = line;
  const kind = frame.app ? ' own' : dim ? ' dim' : '';
  return (
    <div className={`tree-row frame${kind}`} style={indent} role="treeitem" aria-level={depth + 1} tabIndex={-1} title={frameTitle(frame)}>
      <span className="caret-space" />
      <span className="f-body">
        {frame.async && <span className="f-async">async</span>}
        {frame.name && (
          <>
            <span className="f-name">{frame.name}</span>{' '}
          </>
        )}
        <FramePlace frame={frame} />
      </span>
    </div>
  );
}

/** `src/cart/CartPage.tsx:48:7`, a button that opens it in the editor where that may be done. */
function FramePlace({ frame }: { frame: SiteFrame }) {
  const sessionId = useContext(SessionIdContext);
  const allowed = useStore((state) => canOpenFiles(state, sessionId));
  const text = placeText(frame);
  if (!sessionId || !allowed || frame.raw || !frame.app) return <span className="f-loc">{breakable(text)}</span>;
  return (
    <button
      type="button"
      className="f-loc f-open"
      aria-label={`Open ${frame.file} line ${frame.line} in the editor`}
      onClick={(event) => {
        event.stopPropagation();
        void open(sessionId, frame);
      }}
    >
      {breakable(text)}
    </button>
  );
}

function placeText(frame: SiteFrame): string {
  const file = frame.raw ? frame.file.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '') : shortFile(frame.file);
  return `${file}:${frame.line}${frame.column ? `:${frame.column}` : ''}`;
}

function frameTitle(frame: SiteFrame): string {
  const where = `${frame.file}:${frame.line}${frame.column ? `:${frame.column}` : ''}`;
  if (frame.raw) return `${where}: not mapped to a source file`;
  if (!frame.app) return frame.package ? `${where}, in ${frame.package}` : `${where}, not the app’s own`;
  return where;
}

/** Long paths break after a slash on narrow screens, not inside a name. */
function breakable(text: string) {
  return text.split('/').map((part, index) => (
    <span key={index}>
      {index > 0 && (
        <>
          /<wbr />
        </>
      )}
      {part}
    </span>
  ));
}
