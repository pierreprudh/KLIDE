const QUESTIONS = ["What is it doing right now?", "Why this approach?", "Sum up what happened so far"];

/** What a side question is, and three to ask in one click. The questions are
 *  about the conversation beside it, so they wait until it has one. */
export function SideQuestionEmpty({ hasConversation, onAsk }: { hasConversation: boolean; onAsk: (question: string) => void }) {
  return (
    <div className="klide-btw-empty">
      <h2>Ask without interrupting</h2>
      <p>{hasConversation ? "Kit can read this conversation and your files. It won't change anything." : "Kit can read your files. It won't change anything."}</p>
      {hasConversation && (
        <ul>
          {QUESTIONS.map((question) => (
            <li key={question}><button type="button" onClick={() => onAsk(question)}>{question}</button></li>
          ))}
        </ul>
      )}
    </div>
  );
}
