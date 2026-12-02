// Chromium orders structural edits with typing, formatting, toolbar undo and platform Edit >
// Redo by making one small native edit in a sibling editing host per structural transaction.
export type ManuscriptEdit = { undo(): void; redo(): void }
const recorders = new WeakMap<HTMLElement, (edit: ManuscriptEdit) => boolean>()

export function recordManuscriptEdit(editor: HTMLElement, edit: ManuscriptEdit): boolean {
  return recorders.get(editor)?.(edit) ?? false
}

export function focusBlock(editor: HTMLElement, block: HTMLElement): void {
  editor.focus({ preventScroll: true })
  if (block.parentNode === editor) {
    const range = editor.ownerDocument.createRange()
    range.selectNodeContents(block)
    range.collapse(true)
    const selection = editor.ownerDocument.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
}

export function blockMoveHistory(
  editor: HTMLElement,
  marker: HTMLElement
): {
  move: (block: HTMLElement, to: ChildNode | null) => boolean
  dispose: () => void
} {
  const edits: ManuscriptEdit[] = []
  let depth = 0
  const doc = editor.ownerDocument
  const notify = (inputType: string): void => {
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }))
  }
  function replay(event: Event): void {
    const { inputType } = event as InputEvent
    if (inputType !== 'historyUndo' && inputType !== 'historyRedo') return
    const next = Number(marker.textContent)
    const undo = inputType === 'historyUndo'
    if (next !== depth + (undo ? -1 : 1)) return
    const edit = edits[undo ? next : depth]
    depth = next
    if (!edit) return
    if (undo) edit.undo()
    else edit.redo()
    notify(inputType)
  }
  function record(edit: ManuscriptEdit, notifyInitial = true): boolean {
    const selection = doc.getSelection()
    if (!selection || typeof doc.execCommand !== 'function') return false
    const original = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null
    const active = doc.activeElement
    marker.focus({ preventScroll: true })
    selection.selectAllChildren(marker)
    // insertText can coalesce successive operations. insertHTML creates one distinct undo unit;
    // its only payload is an internally generated decimal depth, never manuscript HTML.
    if (!doc.execCommand('insertHTML', false, String(depth + 1))) {
      if (active instanceof HTMLElement) active.focus({ preventScroll: true })
      selection.removeAllRanges()
      if (original) selection.addRange(original)
      return false
    }
    edits.splice(depth++, Infinity, edit)
    edit.redo()
    if (notifyInitial) notify('insertReplacementText')
    return true
  }
  marker.addEventListener('input', replay)
  recorders.set(editor, record)
  return {
    move(block, to) {
      if (
        block.parentNode !== editor ||
        (to && to.parentNode !== editor) ||
        block === to ||
        block.nextSibling === to
      )
        return false
      const from = block.nextSibling
      function place(sibling: ChildNode | null): void {
        if (block.parentNode !== editor || (sibling && sibling.parentNode !== editor)) return
        editor.insertBefore(block, sibling)
        focusBlock(editor, block)
      }
      return record({ undo: () => place(from), redo: () => place(to) }, false)
    },
    dispose() {
      marker.removeEventListener('input', replay)
      if (recorders.get(editor) === record) recorders.delete(editor)
    }
  }
}
