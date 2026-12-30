import type { ComparisonRow } from './comparison'
import { createContext } from 'react'
import type { EditorView } from '@codemirror/view'

// Keep CodeMirror out of the annotation/search startup graph. Text positions use LF and UTF-16,
// never byte offsets. Only the DOM ranges used for geometry are viewport-dependent.
export const StaticSourceContext = createContext<boolean | null>(null)
export const SourceSearchQuery = createContext('')
const documents = new WeakMap<HTMLElement, SourceDocument>()
export function sourceDocument(root: HTMLElement): SourceDocument | undefined {
  for (const element of root.querySelectorAll<HTMLElement>('[data-source-document]')) {
    if (!element.closest('[hidden]')) {
      const doc = documents.get(element)
      if (doc) return doc
    }
  }
  return undefined
}

export class SourceDocument {
  constructor(
    private view: EditorView,
    readonly firstLine: number,
    private scroll: (position: number) => void,
    readonly comparisonRows?: readonly ComparisonRow[],
    private byteStart?: number
  ) {}
  mount(): void {
    this.view.contentDOM.dataset.sourceDocument = ''
    documents.set(this.view.contentDOM, this)
  }
  unmount(): void {
    if (documents.get(this.view.contentDOM) === this) {
      documents.delete(this.view.contentDOM)
      delete this.view.contentDOM.dataset.sourceDocument
    }
  }
  get sourcePage(): { firstLine: number; byteStart: number } | undefined {
    return this.byteStart === undefined
      ? undefined
      : { firstLine: this.firstLine, byteStart: this.byteStart }
  }
  get text(): string {
    return this.view.state.doc.toString()
  }
  offsets(range: Range): { from: number; to: number } | undefined {
    if (!this.view.contentDOM.contains(range.commonAncestorContainer)) return
    const from = this.view.posAtDOM(range.startContainer, range.startOffset)
    const to = this.view.posAtDOM(range.endContainer, range.endOffset)
    return { from, to }
  }
  range(from: number, to: number): Range | undefined {
    if (
      !this.view.visibleRanges.some((r) => from >= r.from && from <= r.to) ||
      !this.view.visibleRanges.some((r) => to >= r.from && to <= r.to)
    )
      return
    const start = this.view.domAtPos(from),
      end = this.view.domAtPos(to)
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    return range
  }
  reveal(position: number): void {
    this.scroll(position)
  }
}
