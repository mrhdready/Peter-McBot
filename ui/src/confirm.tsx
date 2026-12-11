/** Modal question before an action that is hard to undo (see "Rückfragen" in docs/UI_KONZEPT.md). */
export function Confirm ({ question, action, onConfirm, onCancel }: { question: string, action: string, onConfirm: () => void, onCancel: () => void }) {
  return (
    <div class="modal modal-open" role="dialog" aria-modal="true" aria-label={question}>
      <div class="modal-box">
        <p>{question}</p>
        <div class="modal-action">
          <button type="button" class="btn" onClick={onCancel}>Abbrechen</button>
          <button type="button" class="btn btn-error" onClick={onConfirm}>{action}</button>
        </div>
      </div>
      <div class="modal-backdrop" onClick={onCancel} />
    </div>
  )
}
