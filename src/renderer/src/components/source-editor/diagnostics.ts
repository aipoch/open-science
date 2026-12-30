import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import { linter, setDiagnosticsEffect, nextDiagnostic, type Diagnostic } from '@codemirror/lint'
import { EditorState, StateEffect, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'

const compositionEnded = StateEffect.define<null>()
export function inlineDiagnostics(message: string): Extension {
  return [
    // Don't leave diagnostics from the last accepted revision under newly inserted text.
    EditorState.transactionExtender.of((tr) =>
      tr.docChanged ? { effects: setDiagnosticsEffect.of([]) } : null
    ),
    EditorView.domEventHandlers({
      compositionend(_event, view) {
        view.dispatch({ effects: compositionEnded.of(null) })
      }
    }),
    keymap.of([{ key: 'F8', run: nextDiagnostic }]),
    linter(
      (view) => {
        const { state } = view
        const diagnostics: Diagnostic[] = []
        if (view.composing || state.readOnly || !syntaxTreeAvailable(state, state.doc.length))
          return diagnostics
        syntaxTree(state).iterate({
          enter(node) {
            if (node.type.isError && node.from >= 0 && node.to <= state.doc.length) {
              diagnostics.push({ from: node.from, to: node.to, severity: 'error', message })
            }
          }
        })
        return diagnostics
      },
      {
        delay: 750,
        needsRefresh: (update) =>
          syntaxTree(update.startState) !== syntaxTree(update.state) ||
          update.transactions.some((tr) => tr.effects.some((effect) => effect.is(compositionEnded)))
      }
    )
  ]
}
