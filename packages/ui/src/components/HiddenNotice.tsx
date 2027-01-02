/** Above a list that leaves out the row it was asked to show. `by`: what hides it, e.g. `the filter “tea”`. */
export function HiddenNotice({ children, by, action = 'Show in the list', onShow }: { children: string; by: string[]; action?: string; onShow: () => void }) {
  if (by.length === 0) return null;
  return (
    <div className="hidden-notice" role="status">
      <span>
        {children} {by.join(' and ')}
      </span>
      <button type="button" className="btn small" onClick={onShow}>
        {action}
      </button>
    </div>
  );
}
