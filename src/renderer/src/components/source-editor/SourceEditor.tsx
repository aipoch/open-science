import {
  history,
  historyKeymap,
  isolateHistory,
  redo,
  standardKeymap,
  undo
} from '@codemirror/commands'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Compartment, EditorState, RangeSet, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import './source-editor.css'

export type SourceRange = { from: number; to: number }
export type SourceEditorHandle = {
  focus: () => void
  getSelection: () => SourceRange
  selectRange: (range: SourceRange) => void
  goToLine: (line: number) => void
  replaceRange: (from: number, to: number, text: string) => void
  coordsAtPos: (position: number) => Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null
  undo: () => void
  redo: () => void
}

type Props = {
  ref?: Ref<SourceEditorHandle>
  documentId: string
  value: string
  language?: 'markdown' | 'html' | 'text'
  readOnly?: boolean
  firstLine?: number
  lineNumbers?: boolean
  lineWrapping?: boolean
  warnings?: readonly SourceRange[]
  contentAttributes?: Record<string, string>
  /** Return false to reject the transaction, including its history and selection. */
  onChange: (text: string, selection: SourceRange, previous: SourceRange) => boolean | void
  onSelectionChange?: (selection: SourceRange) => void
  onKeyDown?: (event: KeyboardEvent) => void
  onBlur?: (event: FocusEvent) => void
  onCompositionChange?: (composing: boolean) => void
  onClick?: () => void
}
const highlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [tags.heading, tags.strong], fontWeight: '600' },
    { tag: [tags.heading, tags.tagName, tags.keyword], color: 'var(--syntax-keyword)' },
    { tag: [tags.string, tags.url, tags.monospace], color: 'var(--syntax-string)' },
    { tag: [tags.attributeName, tags.number], color: 'var(--syntax-number)' },
    {
      tag: [tags.comment, tags.meta, tags.processingInstruction],
      color: 'var(--muted-foreground)'
    },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: tags.link, textDecoration: 'underline' }
  ])
)
const warningMark = Decoration.mark({ class: 'cm-source-warning' })
const marker = new (class extends GutterMarker {
  elementClass = 'cm-source-warning-line'
})()

function decorations(state: EditorState, ranges: readonly SourceRange[]): Extension {
  const lines = new Set<number>()
  const marks = ranges.flatMap(({ from, to }) => {
    if (from < 0 || to > state.doc.length || from >= to) return []
    lines.add(state.doc.lineAt(from).from)
    return [warningMark.range(from, to)]
  })
  return [
    EditorView.decorations.of(Decoration.set(marks, true)),
    gutterLineClass.of(
      RangeSet.of(
        [...lines].map((pos) => marker.range(pos)),
        true
      )
    )
  ]
}

function options({
  readOnly,
  firstLine = 1,
  lineNumbers: show = true,
  lineWrapping = true,
  contentAttributes
}: Props): Extension {
  return [
    EditorState.readOnly.of(!!readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ ...contentAttributes, 'aria-readonly': String(!!readOnly) }),
    show
      ? [
          lineNumbers({ formatNumber: (n) => String(n + firstLine - 1) }),
          highlightActiveLineGutter()
        ]
      : [],
    lineWrapping ? EditorView.lineWrapping : []
  ]
}

const empty: SourceRange[] = []
export function SourceEditor(props: Props): React.JSX.Element {
  const { ref, documentId, value, language = 'text', warnings = empty } = props
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const latest = useRef(props)
  const reset = useRef<(doc: string) => void>(null)
  const [{ settings, syntax, marks }] = useState(() => ({
    settings: new Compartment(),
    syntax: new Compartment(),
    marks: new Compartment()
  }))
  useLayoutEffect(() => {
    latest.current = props
  })

  useLayoutEffect(() => {
    const extensions = [
      history(),
      highlighting,
      highlightActiveLine(),
      settings.of(options(latest.current)),
      syntax.of([]),
      marks.of([]),
      EditorView.domEventHandlers({
        keydown(event) {
          if (event.isComposing || event.keyCode === 229) return event.key === 'Enter'
          latest.current.onKeyDown?.(event)
          return event.defaultPrevented
        },
        blur(event) {
          latest.current.onBlur?.(event)
        },
        click() {
          latest.current.onClick?.()
        },
        compositionstart() {
          latest.current.onCompositionChange?.(true)
        },
        compositionend() {
          latest.current.onCompositionChange?.(false)
        }
      }),
      keymap.of([...historyKeymap, ...standardKeymap])
    ]
    const editor = new EditorView({
      parent: host.current!,
      doc: latest.current.value,
      extensions,
      dispatchTransactions(transactions, current) {
        const last = transactions.at(-1)
        if (!last) return
        const previous = current.state.selection.main
        const next = last.state.selection.main
        if (transactions.some((tr) => tr.docChanged)) {
          if (
            current.state.readOnly ||
            latest.current.onChange(last.state.doc.toString(), next, previous) === false
          ) {
            // The browser may have already changed contenteditable during input.
            current.update([])
            return
          }
        } else if (!next.eq(previous)) latest.current.onSelectionChange?.(next)
        current.update(transactions)
      }
    })
    view.current = editor
    reset.current = (doc: string) => {
      const languageExtension = syntax.get(editor.state) ?? []
      editor.setState(EditorState.create({ doc, extensions }))
      editor.dispatch({
        effects: [
          settings.reconfigure(options(latest.current)),
          syntax.reconfigure(languageExtension)
        ]
      })
    }
    return () => {
      editor.destroy()
      view.current = null
    }
  }, [documentId, settings, syntax, marks])

  useLayoutEffect(() => {
    const editor = view.current!
    // External replacements (including an asynchronous initial read) start a fresh history.
    if (editor.state.doc.toString() !== value.replace(/\r\n?/g, '\n')) {
      reset.current!(value)
    }
  }, [value, documentId])

  const attributes = JSON.stringify(props.contentAttributes)
  useLayoutEffect(() => {
    view.current!.dispatch({ effects: settings.reconfigure(options(latest.current)) })
  }, [
    settings,
    documentId,
    props.readOnly,
    props.firstLine,
    props.lineNumbers,
    props.lineWrapping,
    attributes
  ])
  useLayoutEffect(() => {
    const editor = view.current!
    editor.dispatch({ effects: marks.reconfigure(decorations(editor.state, warnings)) })
  }, [marks, documentId, warnings, value])
  useLayoutEffect(() => {
    const editor = view.current!
    let active = true
    editor.dispatch({ effects: syntax.reconfigure([]) })
    const load =
      language === 'markdown'
        ? import('@codemirror/lang-markdown').then((m) => m.markdownLanguage)
        : language === 'html'
          ? import('@codemirror/lang-html').then((m) => m.htmlLanguage)
          : undefined
    // A language chunk failure must leave plain text editing available.
    void load
      ?.then((extension) => {
        if (active) editor.dispatch({ effects: syntax.reconfigure(extension) })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [syntax, documentId, language])

  useImperativeHandle(ref, () => {
    const editor = view.current!
    const selectRange = ({ from, to }: SourceRange): void => {
      editor.dispatch({
        selection: { anchor: from, head: to },
        effects: EditorView.scrollIntoView(from, { y: 'center' })
      })
      editor.focus()
    }
    return {
      focus: () => editor.focus(),
      getSelection: () => editor.state.selection.main,
      selectRange,
      goToLine(line) {
        const number = Math.max(
          1,
          Math.min(editor.state.doc.lines, line - (latest.current.firstLine ?? 1) + 1)
        )
        const { from } = editor.state.doc.line(number)
        selectRange({ from, to: from })
      },
      replaceRange(from, to, insert) {
        if (editor.state.readOnly) return
        const text = editor.state.toText(insert)
        editor.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          annotations: isolateHistory.of('full'),
          scrollIntoView: true
        })
      },
      coordsAtPos: (pos) => editor.coordsAtPos(pos),
      undo: () => {
        undo(editor)
      },
      redo: () => {
        redo(editor)
      }
    }
  })
  return (
    <div
      className="source-editor size-full min-h-0 overflow-hidden rounded-lg bg-muted/30"
      ref={host}
    />
  )
}
