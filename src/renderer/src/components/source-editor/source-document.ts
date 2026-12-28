import type { ComparisonRow } from './comparison'
import { createContext } from 'react'
import type { EditorView } from '@codemirror/view'
import type { TextAnnotationAnchor } from '../../../../shared/annotation-contract'

// Keep CodeMirror out of the annotation/search startup graph. Text positions use LF and UTF-16,
// never byte offsets. Only the DOM ranges used for geometry are viewport-dependent.
export const StaticSourceContext = createContext(false)
export const SourceSearchQuery = createContext('')
const documents = new WeakMap<HTMLElement, SourceDocument>()
export function sourceDocument(root: HTMLElement): SourceDocument | undefined {
  const element = root.querySelector<HTMLElement>('[data-source-document]')
  return element && !element.closest('[hidden]') ? documents.get(element) : undefined
}

export class SourceDocument {
  constructor(
    private view: EditorView,
    private firstLine: number,
    private scroll: (position: number) => void,
    private comparisonRows?: readonly ComparisonRow[]
  ) {}
  mount(): void {
    this.view.contentDOM.dataset.sourceDocument = ''
    documents.set(this.view.contentDOM, this)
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
  // Legacy tool annotations counted the signs, CRs and blank placeholders in DOM text.
  // Match that original anchor exactly before mapping both endpoints to the LF document.
  legacyDiffRange(
    quote: string,
    anchor: TextAnnotationAnchor
  ): { start: number; end: number } | undefined {
    if (!this.comparisonRows) return
    const { start, end } = anchor.position
    let text = ''
    let from: number | undefined
    let to: number | undefined
    let offset = 0
    let previous: ComparisonRow | undefined
    for (const row of this.comparisonRows) {
      // The old DOM split only at LF. A standalone CR stayed inside the same text node.
      const continuation = previous?.ending === '\r' && previous.kind === row.kind
      if (!continuation) text += row.kind === 'added' ? '+' : '−'
      const base = text.length
      if (start >= base && start < base + row.text.length) from = offset + start - base
      if (end > base && end <= base + row.text.length) to = offset + end - base
      text += row.text + (row.ending.startsWith('\r') ? '\r' : '') || (continuation ? '' : ' ')
      previous = row
      offset += row.text.length + 1
    }
    if (
      from === undefined ||
      to === undefined ||
      text.slice(start, end) !== quote ||
      (!anchor.prefix && !anchor.suffix) ||
      (anchor.prefix && !text.slice(0, start).endsWith(anchor.prefix)) ||
      (anchor.suffix && !text.slice(end).startsWith(anchor.suffix))
    )
      return
    return { start: from, end: to }
  }
  // Previous readers indexed line number text and used a nonbreaking space for blank rows.
  // Only recover an old coordinate when the original context identifies one source row.
  legacyPosition(quote: string, anchor: TextAnnotationAnchor): number | undefined {
    if (this.comparisonRows) return
    const doc = this.view.state.doc
    const rows = []
    let text = ''
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n)
      text += String(this.firstLine + n - 1)
      rows.push({ offset: text.length, line })
      text += line.text || '\u00a0'
    }
    const result: number[] = []
    for (const { offset, line } of rows) {
      for (
        let pos = line.text.indexOf(quote);
        pos >= 0;
        pos = line.text.indexOf(quote, pos + quote.length)
      ) {
        const start = offset + pos
        const end = start + quote.length
        if (anchor.prefix && !text.slice(0, start).endsWith(anchor.prefix)) continue
        if (anchor.suffix && !text.slice(end).startsWith(anchor.suffix)) continue
        if (!anchor.prefix && !anchor.suffix) continue
        result.push(line.from + pos)
      }
    }
    return result.length === 1 ? result[0] : undefined
  }
}
