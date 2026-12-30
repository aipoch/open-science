import type { EditorState, Extension } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, lineNumbers } from '@codemirror/view'

export type ComparisonRow = {
  text: string
  ending: string
  kind: 'added' | 'removed' | 'context'
  hunkStart?: boolean
  number?: number
  label?: string
  spans: { from: number; to: number; kind: 'added' | 'removed' }[]
}
export type Comparison = {
  rows: ComparisonRow[]
  notices: { before: number; label: string; kind?: 'newline' }[]
}

class Notice extends WidgetType {
  constructor(
    readonly label: string,
    readonly kind?: 'newline'
  ) {
    super()
  }
  eq(other: Notice): boolean {
    return other.label === this.label && other.kind === this.kind
  }
  toDOM(): HTMLElement {
    const node = document.createElement('div')
    if (this.kind === 'newline') node.dataset.diffNewlineNotice = ''
    else {
      node.dataset.diffKind = 'omitted'
      node.dataset.diffOmitted = ''
    }
    node.className =
      'select-none whitespace-normal border-y border-border px-4 py-2 font-sans text-xs text-muted-foreground'
    node.textContent = this.label
    return node
  }
}

// Labels and omission widgets never enter the editor document. Use the original terminator
// when copying across rows, even when a CRLF maps to one LF in the displayed document.
export function copyComparison(state: EditorState, rows: ComparisonRow[]): string {
  const { from, to } = state.selection.main
  const chunks: string[] = []
  const start = state.doc.lineAt(from).number
  const end = state.doc.lineAt(to).number
  for (let n = start; n <= end; n++) {
    const line = state.doc.line(n)
    const row = rows[n - 1]
    chunks.push(
      row.text.slice(Math.max(0, from - line.from), Math.min(line.length, to - line.from))
    )
    // The last line on either side may have no terminator. A selection
    // spanning both sides still has a visual boundary between those records.
    if (n < end) chunks.push(row.ending || '\n')
    else if (from === 0 && to === state.doc.length) chunks.push(row.ending)
  }
  return chunks.join('')
}

// CodeMirror retains mounted style modules for the lifetime of the document.
const comparisonTheme = EditorView.theme({
  '.cm-diff-added': { boxShadow: 'inset 3px 0 var(--diff-added-foreground)' },
  '.cm-diff-removed': {
    backgroundImage:
      'repeating-linear-gradient(45deg, var(--diff-removed-foreground) 0, var(--diff-removed-foreground) 1.5px, transparent 1.5px, transparent 3px)',
    backgroundSize: '3px 100%',
    backgroundRepeat: 'no-repeat'
  },
  '.cm-scroller': { overscrollBehavior: 'auto' }
})

export function comparisonExtensions({ rows, notices }: Comparison): Extension {
  return [
    comparisonTheme,
    lineNumbers({
      formatNumber: (n) => {
        const row = rows[n - 1]
        if (!row) return ''
        const sign = row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ''
        const ending = row.ending === '\r\n' ? ' CRLF' : row.ending === '\r' ? ' CR' : ''
        return sign + (row.number ?? '') + ending
      }
    }),
    EditorView.decorations.compute(['doc'], (state) => {
      const marks = []
      if (state.doc.lines !== rows.length) return Decoration.none
      for (const [index, row] of rows.entries()) {
        const line = state.doc.line(index + 1)
        const attributes: Record<string, string> = { 'data-diff-kind': row.kind }
        if (row.label) attributes['aria-label'] = row.label + ' ' + row.text
        if (row.number !== undefined) attributes['data-diff-line'] = String(row.number)
        marks.push(
          Decoration.line({
            class:
              row.kind === 'added'
                ? 'bg-diff-added-surface cm-diff-added'
                : row.kind === 'removed'
                  ? 'bg-diff-removed-surface cm-diff-removed'
                  : '',
            attributes
          }).range(line.from)
        )
        for (const { from, to, kind } of row.spans) {
          if (from < to && to <= line.length)
            marks.push(
              Decoration.mark({
                class:
                  kind === 'added'
                    ? 'bg-diff-added-highlight'
                    : 'bg-diff-removed-highlight line-through',
                attributes: { 'data-diff-segment': kind }
              }).range(line.from + from, line.from + to)
            )
        }
      }
      for (const { before, label, kind } of notices) {
        const last = before === rows.length
        marks.push(
          Decoration.widget({
            widget: new Notice(label, kind),
            block: true,
            side: last ? 1 : -1
          }).range(last ? state.doc.length : state.doc.line(before + 1).from)
        )
      }
      return Decoration.set(marks, true)
    }),
    EditorView.domEventHandlers({
      copy(event, view) {
        if (
          !event.clipboardData ||
          view.state.selection.main.empty ||
          view.state.doc.lines !== rows.length
        )
          return false
        event.clipboardData.setData('text/plain', copyComparison(view.state, rows))
        return true
      }
    })
  ]
}
