type Props = {
  conversationId: string;
  invokedFor: string | undefined;
  open: boolean;
  hasHistory: boolean;
  working: boolean;
  panelId: string;
  onOpen: () => void;
};

/** The band above the conversation once `/btw` was used here. While the pane is
 *  open it is empty — the pane's own header closes it. */
export function SideQuestionToggle({ conversationId, invokedFor, open, hasHistory, working, panelId, onOpen }: Props) {
  if (invokedFor !== conversationId) return null;
  return (
    <div className="klide-btw-bar">
      {!open && (
        <button type="button" className="klide-btw-toggle" title={hasHistory ? "Reopen side question" : "Open side question"}
          aria-expanded={false} aria-controls={panelId} onClick={onOpen}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m14 7-5 5 5 5" />
          </svg>
          <span>Side question</span>
          {working && <span className="klide-btw-toggle-status">answering…</span>}
        </button>
      )}
    </div>
  );
}
