import { EditorView } from '@codemirror/view'

// jsdom has no text geometry. Call explicitly (or via helpers below) so tests do not rely on a
// bare side-effect import.
export function installRangeGeometryPolyfill(): void {
  if (typeof Range === 'undefined') return
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
}

installRangeGeometryPolyfill()

export type SourceEditorView = EditorView

export const noteView = (el: HTMLElement | null): SourceEditorView => {
  if (!el) throw new Error('Expected a CodeMirror element, received null')
  const view = EditorView.findFromDOM(el)
  if (!view) {
    throw new Error(
      `No CodeMirror EditorView mounted on <${el.tagName.toLowerCase()} class="${el.className}">`
    )
  }
  return view
}

export const noteText = (el: HTMLElement | null): string => noteView(el).state.doc.toString()

export function changeNote(
  el: HTMLElement | null,
  value: string,
  anchor = value.replace(/\r\n?/g, '\n').length
): void {
  const view = noteView(el)
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: value },
    selection: { anchor }
  })
}
