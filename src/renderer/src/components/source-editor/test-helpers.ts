import { EditorView } from '@codemirror/view'
// jsdom has no text geometry. Picker positioning is exercised in Electron.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList
Range.prototype.getBoundingClientRect ??= () => new DOMRect()
export const noteView = (el: HTMLElement): EditorView => EditorView.findFromDOM(el)!
export const noteText = (el: HTMLElement): string => noteView(el).state.doc.toString()
export function changeNote(
  el: HTMLElement,
  value: string,
  anchor = value.replace(/\r\n?/g, '\n').length
): void {
  const view = noteView(el)
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: value },
    selection: { anchor }
  })
}
